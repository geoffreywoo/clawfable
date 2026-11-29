import { beforeEach, expect, it, vi } from 'vitest';
const m=vi.hoisted(()=>({states:new Map<string,any>(),fetch:vi.fn(),x:vi.fn(),getTweet:vi.fn(),getPostLog:vi.fn(),getSettings:vi.fn(),getEntitlement:vi.fn()}));
vi.mock('@/lib/kv-storage',()=>({
  getAgentByHandle:async()=>({id:'13',handle:'geoffwoo',xUserId:'99',isConnected:1,apiKey:'a',apiSecret:'b',accessToken:'c',accessSecret:'d'}),
  getProtocolSettings:m.getSettings,getPostLog:m.getPostLog,getTweet:m.getTweet,
  getAiOperationalState:async(_a:string,n:string)=>structuredClone(m.states.get(n)??null),
  mutateAiOperationalState:async(_a:string,n:string,fn:any)=>{const r=fn(structuredClone(m.states.get(n)??null));if(!r.skip)m.states.set(n,structuredClone(r.value));return r.result;}
}));
vi.mock('@/lib/twitter-client',()=>({decodeKeys:()=>({}),fetchTweetById:m.x,sanitizeTweetText:(s:string)=>s.trim()}));
vi.mock('@/lib/automation-entitlement',()=>({getAgentAutomationEntitlement:m.getEntitlement}));
import { isPortableText,runThreadsCrosspost,threadsConfig } from '@/lib/threads-crosspost';
const text='An observation worth sharing.';
const config={xHandle:'geoffwoo',threadsUserId:'123',token:'secret',startAt:Date.now()-3600_000};
const ns='threads-crosspost:123:456';
const log={source:'autopilot',action:'posted',xTweetId:'456',tweetId:'t',content:text,postedAt:new Date().toISOString()};
const draft={id:'t',agentId:'13',status:'posted',xTweetId:'456',type:'original',content:text};
beforeEach(()=>{
 vi.resetAllMocks();m.states.clear();vi.stubGlobal('fetch',m.fetch);
 m.getSettings.mockResolvedValue({enabled:true});m.getEntitlement.mockResolvedValue({eligible:true});m.getPostLog.mockResolvedValue([log]);m.getTweet.mockResolvedValue(draft);
 m.x.mockResolvedValue({authorId:'99',text,inReplyToId:null,isPortableOriginal:true});
 m.fetch.mockImplementation(async(url:string)=>new Response(JSON.stringify({id:url.includes('/me?')?'123':url.endsWith('/threads_publish')?'789':'567'}),{status:200}));
});
it('requires explicit configuration and a timestamp, no activation or old backfill by default',async()=>{
 expect(threadsConfig({} as any)).toBeNull();
 expect(await runThreadsCrosspost(null)).toEqual({status:'disabled'});
 expect(await runThreadsCrosspost({...config,startAt:Date.now()+1000})).toEqual({status:'no_eligible_post'});
 expect(m.fetch).not.toHaveBeenCalled();
});
it('creates one container and later publishes one receipt, never duplicates',async()=>{
 expect(await runThreadsCrosspost(config)).toEqual({status:'container_ready',xId:'456'});
 expect(await runThreadsCrosspost(config)).toEqual({status:'no_eligible_post'});
 expect(await runThreadsCrosspost(config,Date.now()+31_000)).toEqual({status:'posted',xId:'456',threadsId:'789'});
 expect(await runThreadsCrosspost(config,Date.now()+40_000)).toEqual({status:'no_eligible_post'});
 expect(m.fetch.mock.calls.filter(c=>c[1].method==='POST')).toHaveLength(2);
 expect(m.states.get(ns).postId).toBe('789');
});
it('blocks wrong destination account',async()=>{
 m.fetch.mockResolvedValue(new Response(JSON.stringify({id:'999'}),{status:200}));
 expect(await runThreadsCrosspost(config)).toEqual({status:'threads_account_mismatch'});
 expect(m.fetch).toHaveBeenCalledTimes(1);
});
it('fences an ambiguous publication without repeating it',async()=>{
 await runThreadsCrosspost(config);
 m.fetch.mockImplementation(async(url:string)=>{if(url.endsWith('/threads_publish'))throw new Error('timeout');return new Response(JSON.stringify({id:'123'}),{status:200});});
 expect(await runThreadsCrosspost(config,Date.now()+31_000)).toEqual({status:'uncertain',xId:'456'});
 expect(await runThreadsCrosspost(config,Date.now()+60_000)).toEqual({status:'no_eligible_post'});
 expect(m.fetch.mock.calls.filter(c=>String(c[0]).endsWith('/threads_publish'))).toHaveLength(1);
});
it('does not mirror replies, deleted posts, nonportable mentions, media briefs or mismatched source',async()=>{
 for(const change of [{type:'reply'},{status:'deleted_from_x'},{mediaBrief:'image'},{content:'hello @someone'}]){
   m.getTweet.mockResolvedValue({...draft,...change});
   expect(await runThreadsCrosspost(config)).toEqual({status:'no_eligible_post'});
 }
 m.getTweet.mockResolvedValue(draft);m.x.mockResolvedValue({authorId:'other',text});
 expect(await runThreadsCrosspost(config)).toEqual({status:'no_eligible_post'});
 expect(m.fetch).not.toHaveBeenCalled();
 expect(isPortableText('💡'.repeat(126))).toBe(false);
});
it('pauses with X autopilot',async()=>{m.getSettings.mockResolvedValue({enabled:false});expect(await runThreadsCrosspost(config)).toEqual({status:'paused'});expect(m.fetch).not.toHaveBeenCalled()});
it('serializes overlapping container attempts',async()=>{
 await Promise.all([runThreadsCrosspost(config),runThreadsCrosspost(config)]);
 expect(m.fetch.mock.calls.filter(c=>c[1].method==='POST')).toHaveLength(1);
});
