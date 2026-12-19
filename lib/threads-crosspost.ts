import { getAgentByHandle, getAiOperationalState, mutateAiOperationalState } from './kv-storage';
import { decodeKeys, getUserTimeline } from './twitter-client';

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
  if (xHandle !== 'geoffwoo' || !threadsUserId || !/^\d+$/.test(threadsUserId) || !token || !Number.isFinite(startAt)) return null;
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
  return Boolean(text.trim()) && Buffer.byteLength(text, 'utf8') <= 500;
}

export async function runThreadsCrosspost(config = threadsConfig(), now = Date.now()): Promise<Result> {
  if (!config) return { status: 'disabled' };
  const agent = await getAgentByHandle(config.xHandle);
  if (!agent?.isConnected || !agent.xUserId || agent.handle.replace(/^@/,'').toLowerCase() !== config.xHandle
    || !agent.apiKey || !agent.apiSecret || !agent.accessToken || !agent.accessSecret) return { status: 'x_account_unavailable' };
  if (config.xHandle !== 'geoffwoo') return {status:'x_account_mismatch'};
  const keys = decodeKeys({apiKey:agent.apiKey,apiSecret:agent.apiSecret,accessToken:agent.accessToken,accessSecret:agent.accessSecret});
  // The official account timeline includes handwritten and Clawfable posts,
  // so no generation, local queue or autopilot state influences distribution.
  const timeline = await getUserTimeline(keys, String(agent.xUserId), 10);
  const cutoff = Math.max(config.startAt, now - 24 * 60 * 60_000);
  const candidates = timeline.filter(post => /^\d+$/.test(post.id)
    && post.referenceType === null && !post.referencedTweetId && post.hasMedia === false
    && post.isTextComplete === true && Date.parse(post.createdAt) >= cutoff
    && Date.parse(post.createdAt) <= now && isPortableText(post.text))
    .sort((a,b) => Date.parse(a.createdAt)-Date.parse(b.createdAt));
  for (const post of candidates) {
    const ns = `threads-crosspost:${config.threadsUserId}:${post.id}`;
    const existing = await getAiOperationalState<Receipt>(agent.id, ns);
    if (existing && existing.state !== 'ready') continue;
    if (existing?.readyAt && now < existing.readyAt) continue;
    // Preserve exact source text without sanitizing, rewriting, or regenerating.
    const content = post.text;
    if (existing && existing.text !== content) continue;
    // Bind access token to the expected Threads account before every write.
    const profile = await graph(config, '/me?fields=id,username');
    if (profile.id !== config.threadsUserId || profile.username?.toLowerCase() !== 'geoffwoo') return { status: 'threads_account_mismatch' };
    const attempt: Receipt = existing ? {...existing,state:'publishing'} : {state:'creating',xId:post.id,text:content,threadsUserId:config.threadsUserId};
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
        return {status:'posted',xId:post.id,threadsId:result.id};
      }
      const result = await graph(config, `/${config.threadsUserId}/threads`, {media_type:'TEXT',text:content});
      if (!result.id || !/^\d+$/.test(result.id)) throw new Error('Missing Threads container');
      await mutateAiOperationalState<Receipt,void>(agent.id,ns,current => ({value:{...current!,state:'ready',containerId:result.id,readyAt:Date.now()+30_000},result:undefined}));
      return {status:'container_ready',xId:post.id};
    } catch {
      // A failed or timed-out provider request may have succeeded. Keep that
      // post fenced; future ticks may process other posts without repeating it.
      await mutateAiOperationalState<Receipt,void>(agent.id,ns,current => ({value:{...current!,state:'uncertain'},result:undefined})).catch(()=>null);
      return {status:'uncertain',xId:post.id};
    }
  }
  return {status:'no_eligible_post'};
}
