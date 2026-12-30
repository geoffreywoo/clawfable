import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimGenerationJob, emptyQueueRetryAt, GenerationJobSession, getGenerationJobRecord } from '@/lib/generation-job';
import { mutateAiOperationalState } from '@/lib/kv-storage';

const refill = { surface:'original', mode:'live', durableGeneration:true, dueWithEmptyQueue:true };
const minute = 60000;

async function clearJob() {
  await mutateAiOperationalState('13','generation-job',()=>({value:null,result:null}));
}
async function failedRun() {
  const job = (await claimGenerationJob('13',refill,'policy'))!;
  const session = new GenerationJobSession('13',job);
  await session.write(current=>({...current,stage:'copy_judgment',checkpoints:{ ...current.checkpoints,
    subjects_ready:[{id:'first'}], reserveIdeas:[] }}));
  await session.finish([],'quality_empty');
  return session.job;
}

describe('one early rotation for an overdue empty original queue',()=>{
  afterEach(async()=>{vi.useRealTimers();await clearJob()});
  it('rotates once with fresh subjects, fences concurrent workers and keeps the ordinary wait on a second miss',async()=>{
    vi.useFakeTimers();
    await clearJob();
    const first=await failedRun();
    expect(emptyQueueRetryAt(first)).toBe(Date.now()+5*minute);
    expect(await claimGenerationJob('13',refill,'policy',Date.now()+5*minute-1)).toBeNull();
    vi.advanceTimersByTime(5*minute);
    for(const input of [{...refill,mode:'preview'},{...refill,surface:'reply'},{...refill,dueWithEmptyQueue:false}])
      expect(await claimGenerationJob('13',input,'policy')).toBeNull();
    const outcomes=await Promise.all([claimGenerationJob('13',refill,'policy'),claimGenerationJob('13',refill,'policy')]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const next=outcomes.find(Boolean)!;
    expect(next.id).not.toBe(first.id);
    expect(next.checkpoints.priorBriefFailures).toMatchObject([{briefId:'first'}]);
    expect(next.checkpoints.lastEmptyQueueRetryAt).toBe(Date.now());
    expect((await getGenerationJobRecord('13',first.id))?.status).toBe('failed');
    const second = new GenerationJobSession('13',next);
    await second.write(job=>({...job,stage:'copy_judgment',checkpoints:{...job.checkpoints,subjects_ready:[{id:'second'}]}}));
    await second.finish([],'quality_empty');
    expect(emptyQueueRetryAt(second.job)).toBeNull();
    expect(await claimGenerationJob('13',refill,'policy',Date.now()+29*minute)).toBeNull();
    const regular = await claimGenerationJob('13',refill,'policy',Date.now()+30*minute);
    expect(regular?.checkpoints.lastEmptyQueueRetryAt).toBe(Date.now());
  });
  it('leaves paid reserves, pending requests, authority checks, budget and provider failures alone',async()=>{
    await clearJob();
    const failed=await failedRun();
    for (const blocker of ['provider_attempts_exhausted','budget_daily_exhausted','budget_job_exhausted',
      'no_qualified_context','copy_judgment_invalid_assessment','queue_rejected','malformed_output'])
      expect(emptyQueueRetryAt({...failed,blocker})).toBeNull();
    expect(emptyQueueRetryAt({...failed,owner:'active'})).toBeNull();
    expect(emptyQueueRetryAt({...failed,status:'deferred'})).toBeNull();
    expect(emptyQueueRetryAt({...failed,result:[{content:'saved'}]})).toBeNull();
    expect(emptyQueueRetryAt({...failed,checkpoints:{...failed.checkpoints,reserveIdeas:['unused']}})).toBeNull();
  });
});
