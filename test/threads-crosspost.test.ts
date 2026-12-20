import { beforeEach, expect, it, vi } from 'vitest';
const m=vi.hoisted(()=>({states:new Map<string,any>(),fetch:vi.fn(),timeline:vi.fn()}));
vi.mock('@/lib/kv-storage',()=>({
  getAgentByHandle:async()=>({id:'13',handle:'geoffwoo',xUserId:'99',isConnected:1,apiKey:'a',apiSecret:'b',accessToken:'c',accessSecret:'d'}),
  getAiOperationalState:async(_a:string,n:string)=>structuredClone(m.states.get(n)??null),
  mutateAiOperationalState:async(_a:string,n:string,fn:any)=>{const r=fn(structuredClone(m.states.get(n)??null));if(!r.skip)m.states.set(n,structuredClone(r.value));return r.result;}
}));
vi.mock('@/lib/twitter-client',()=>({decodeKeys:()=>({}),getUserTimeline:m.timeline}));
import { isPortableText,runThreadsCrosspost,threadsConfig } from '@/lib/threads-crosspost';
const text='My handwritten observation.\n\nNo rewriting @someone.';
const config={xHandle:'geoffwoo',threadsUserId:'123',token:'secret',startAt:Date.now()-3600_000};
const ns='threads-crosspost:123:456';
const post={id:'456',text,createdAt:new Date().toISOString(),referenceType:null,referencedTweetId:null,hasMedia:false,isTextComplete:true};
beforeEach(()=>{
 vi.resetAllMocks();m.states.clear();vi.stubGlobal('fetch',m.fetch);
 m.timeline.mockResolvedValue([post]);
 m.fetch.mockImplementation(async(url:string)=>new Response(JSON.stringify(url.includes('/me?')?{id:'123',username:'geoffwoo'}:{id:url.endsWith('/threads_publish')?'789':'567'}),{status:200}));
});
it('requires explicit configuration and a timestamp, no activation or old backfill by default',async()=>{
 expect(threadsConfig({} as any)).toBeNull();
 expect(await runThreadsCrosspost(null)).toEqual({status:'disabled'});
 expect(await runThreadsCrosspost({...config,startAt:Date.now()+1000})).toEqual({status:'no_eligible_post'});
 expect(m.fetch).not.toHaveBeenCalled();
});
it('copies a handwritten original exactly, creates one container and later publishes one receipt',async()=>{
 expect(await runThreadsCrosspost(config)).toEqual({status:'container_ready',xId:'456'});
 const create=m.fetch.mock.calls.find(c=>String(c[0]).endsWith('/threads'));
 expect(create?.[1].body.get('text')).toBe(text);
 expect(m.timeline).toHaveBeenCalledWith({},'99',10);
 expect(await runThreadsCrosspost(config)).toEqual({status:'no_eligible_post'});
 expect(await runThreadsCrosspost(config,Date.now()+31_000)).toEqual({status:'posted',xId:'456',threadsId:'789'});
 expect(await runThreadsCrosspost(config,Date.now()+40_000)).toEqual({status:'no_eligible_post'});
 expect(m.fetch.mock.calls.filter(c=>c[1].method==='POST')).toHaveLength(2);
 expect(m.states.get(ns).postId).toBe('789');
});
it('blocks wrong destination account or username even when ID matches',async()=>{
 for(const profile of [{id:'999',username:'geoffwoo'},{id:'123',username:'other'}]){
  m.fetch.mockClear();m.fetch.mockResolvedValue(new Response(JSON.stringify(profile),{status:200}));
  expect(await runThreadsCrosspost(config)).toEqual({status:'threads_account_mismatch'});
  expect(m.fetch).toHaveBeenCalledTimes(1);
 }
});
it('fences an ambiguous publication without repeating it',async()=>{
 await runThreadsCrosspost(config);
 m.fetch.mockImplementation(async(url:string)=>{if(url.endsWith('/threads_publish'))throw new Error('timeout');return new Response(JSON.stringify({id:'123',username:'geoffwoo'}),{status:200});});
 expect(await runThreadsCrosspost(config,Date.now()+31_000)).toEqual({status:'uncertain',xId:'456'});
 expect(await runThreadsCrosspost(config,Date.now()+60_000)).toEqual({status:'no_eligible_post'});
 expect(m.fetch.mock.calls.filter(c=>String(c[0]).endsWith('/threads_publish'))).toHaveLength(1);
});
it('does not mirror replies, quotes, retweets, media or incomplete or oversized text',async()=>{
 for(const change of [{referenceType:'replied_to'},{referenceType:'quoted'},{referenceType:'retweeted'},{hasMedia:true},{isTextComplete:false},{text:'X'.repeat(501)}]){
   m.timeline.mockResolvedValue([{...post,...change}]);
   expect(await runThreadsCrosspost(config)).toEqual({status:'no_eligible_post'});
 }
 expect(m.fetch).not.toHaveBeenCalled();
 expect(isPortableText('💡'.repeat(126))).toBe(false);
});
it('will not publish a staged post deleted or edited on X before Threads publication',async()=>{
 await runThreadsCrosspost(config);
 m.timeline.mockResolvedValue([]);
 expect(await runThreadsCrosspost(config,Date.now()+31_000)).toEqual({status:'no_eligible_post'});
 m.timeline.mockResolvedValue([{...post,text:'changed'}]);
 expect(await runThreadsCrosspost(config,Date.now()+31_000)).toEqual({status:'no_eligible_post'});
 expect(m.fetch.mock.calls.filter(c=>String(c[0]).endsWith('/threads_publish'))).toHaveLength(0);
});
it('serializes overlapping container attempts',async()=>{
 await Promise.all([runThreadsCrosspost(config),runThreadsCrosspost(config)]);
 expect(m.fetch.mock.calls.filter(c=>c[1].method==='POST')).toHaveLength(1);
});
