import { getAgentByHandle, getAiOperationalState, getPostLog, getProtocolSettings, getTweet, mutateAiOperationalState } from './kv-storage';
import { decodeKeys, fetchTweetById, sanitizeTweetText } from './twitter-client';
import { getAgentAutomationEntitlement } from './automation-entitlement';

const BASE = 'https://graph.threads.com/v1.0';
type Config = { xHandle: string; threadsUserId: string; token: string; startAt: number };
type Receipt = { state: 'creating' | 'ready' | 'publishing' | 'posted' | 'uncertain'; xId: string; text: string; threadsUserId: string; containerId?: string; postId?: string; readyAt?: number };
type Result = { status: string; xId?: string; threadsId?: string };

/** Default off. Single-account pilot; intentionally no shared token fallback. */
export function threadsConfig(env = process.env): Config | null {
  if (env.THREADS_CROSSPOST_ENABLED !== 'true') return null;
  const xHandle = env.THREADS_X_HANDLE?.replace(/^@/, '').toLowerCase();
  const threadsUserId = env.THREADS_USER_ID;
  const token = env.THREADS_ACCESS_TOKEN;
  const startAt = Date.parse(env.THREADS_CROSSPOST_START_AT || '');
  if (!xHandle || !/^[a-z0-9_]{1,15}$/.test(xHandle) || !threadsUserId || !/^\d+$/.test(threadsUserId) || !token || !Number.isFinite(startAt)) return null;
  return { xHandle, threadsUserId, token, startAt };
}

async function graph(config: Config, path: string, form?: Record<string, string>) {
  const response = await fetch(BASE + path, {
    method: form ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${config.token}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    ...(form ? { body: new URLSearchParams(form) } : {}),
    signal: AbortSignal.timeout(12_000),
    cache: 'no-store',
    redirect: 'error',
  });
  // Never expose raw provider messages, request bodies, or tokens.
  if (!response.ok) throw new Error(`Threads API status ${response.status}`);
  return await response.json() as { id?: string; username?: string };
}

export function isPortableText(text: string): boolean {
  return Boolean(text.trim()) && Buffer.byteLength(text, 'utf8') <= 500
    && !/(^|\s)@[a-z0-9_.]+/i.test(text) && !/https?:\/\/(?:x|twitter)\.com\//i.test(text);
}

export async function runThreadsCrosspost(config = threadsConfig(), now = Date.now()): Promise<Result> {
  if (!config) return { status: 'disabled' };
  const agent = await getAgentByHandle(config.xHandle);
  if (!agent?.isConnected || !agent.xUserId || agent.handle.replace(/^@/,'').toLowerCase() !== config.xHandle
    || !agent.apiKey || !agent.apiSecret || !agent.accessToken || !agent.accessSecret) return { status: 'x_account_unavailable' };
  const settings = await getProtocolSettings(agent.id);
  if (!settings.enabled || !(await getAgentAutomationEntitlement(agent.id, { agent })).eligible) return { status: 'paused' };
  const logs = await getPostLog(agent.id, 100);
  // Only recently accepted, persisted originals. Do not backfill old posts or mirror X replies.
  const cutoff = Math.max(config.startAt, now - 24 * 60 * 60_000);
  const candidates = logs.filter(l => l.source === 'autopilot' && (!l.action || l.action === 'posted')
    && /^\d+$/.test(l.xTweetId) && l.tweetId && Date.parse(l.postedAt) >= cutoff
    && Date.parse(l.postedAt) <= now).sort((a,b) => Date.parse(a.postedAt)-Date.parse(b.postedAt));
  for (const log of candidates) {
    const ns = `threads-crosspost:${config.threadsUserId}:${log.xTweetId}`;
    const existing = await getAiOperationalState<Receipt>(agent.id, ns);
    if (existing && existing.state !== 'ready') continue; // never blindly repeat an ambiguous write
    if (existing?.readyAt && now < existing.readyAt) continue;
    const draft = await getTweet(log.tweetId, { fresh: true });
    if (!draft || draft.agentId !== agent.id || draft.status !== 'posted' || draft.xTweetId !== log.xTweetId
      || draft.type !== 'original' || draft.quoteTweetId || draft.followupForTweetId || draft.mediaBrief) continue;
    const content = sanitizeTweetText(draft.content);
    if (!isPortableText(content) || sanitizeTweetText(log.content) !== content || (existing && existing.text !== content)) continue;
    const verified = await fetchTweetById(decodeKeys({apiKey:agent.apiKey,apiSecret:agent.apiSecret,accessToken:agent.accessToken,accessSecret:agent.accessSecret}),log.xTweetId,{includePortableTextMetadata:true});
    if (!verified || verified.authorId !== agent.xUserId || verified.inReplyToId || verified.isPortableOriginal !== true || verified.text !== content) continue;
    // Bind access token to the expected Threads account before every write.
    const profile = await graph(config, '/me?fields=id,username');
    if (profile.id !== config.threadsUserId) return { status: 'threads_account_mismatch' };
    const attempt: Receipt = existing ? {...existing,state:'publishing'} : {state:'creating',xId:log.xTweetId,text:content,threadsUserId:config.threadsUserId};
    const claimed = await mutateAiOperationalState<Receipt,boolean>(agent.id,ns,current => {
      if (existing ? current?.state !== 'ready' || current.containerId !== existing.containerId : current !== null)
        return {value:current!, result:false, skip:true};
      return {value:attempt,result:true};
    });
    if (!claimed) continue;
    try {
      if (existing) {
        const result = await graph(config, `/${config.threadsUserId}/threads_publish`, {creation_id:existing.containerId!});
        if (!result.id || !/^\d+$/.test(result.id)) throw new Error('Missing Threads receipt');
        await mutateAiOperationalState<Receipt,void>(agent.id,ns,current => ({value:{...current!,state:'posted',postId:result.id},result:undefined}));
        return {status:'posted',xId:log.xTweetId,threadsId:result.id};
      }
      const result = await graph(config, `/${config.threadsUserId}/threads`, {media_type:'TEXT',text:content});
      if (!result.id || !/^\d+$/.test(result.id)) throw new Error('Missing Threads container');
      await mutateAiOperationalState<Receipt,void>(agent.id,ns,current => ({value:{...current!,state:'ready',containerId:result.id,readyAt:Date.now()+30_000},result:undefined}));
      return {status:'container_ready',xId:log.xTweetId};
    } catch {
      // A failed or timed-out provider request may have succeeded. Keep that
      // post fenced; future ticks may process other posts without repeating it.
      await mutateAiOperationalState<Receipt,void>(agent.id,ns,current => ({value:{...current!,state:'uncertain'},result:undefined})).catch(()=>null);
      return {status:'uncertain',xId:log.xTweetId};
    }
  }
  return {status:'no_eligible_post'};
}
