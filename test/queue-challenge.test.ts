import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { compareQueueChallenge } from '@/lib/queue-challenge';
import { originalChallengeBrief } from '@/lib/queue-regeneration';
import { claimChallengeJob, claimGenerationJob, getGenerationJob, getGenerationJobRecord, updateGenerationJob } from '@/lib/generation-job';

vi.mock('@/lib/ai', async original => ({
  ...await original<typeof import('@/lib/ai')>(),
  getModelChainForTask: () => ['openai','anthropic','google'].map(provider => ({provider,model:'test'})),
  usesTournamentRouting: () => false,
}));
const target = { runId: 'opaque', content: 'if you hire an agent who gets its stock options?', provider: 'openai',
  brief: { title: 'Agent equity' } } as any;
const candidate = { content: 'who gets the stock options when the new hire is an agent?', draftCandidateId: 'new', generationProvider: 'google' } as any;
const context = { exampleRefs: [], ownerRestrictions: [], stylePreferences: [], voiceExamples: [],
  groundedTakePolicy: undefined, ownerComparisons: [{id:'private-preference',topicA:'labor',reason:'clear'}] } as any;

describe('blind regeneration', () => {
  it.each(['challenger','incumbent','tie','invalid','other subject','no reason','writer'])('requires a clear independent win for %s', async variant => {
    const result = await compareQueueChallenge(target, candidate, context, async options => {
      const ballot = JSON.parse(options.prompt);
      expect([ballot.A,ballot.B].sort()).toEqual([target.content,candidate.content].sort());
      expect(options.prompt).not.toContain('private-preference');
      expect(options.prompt).not.toContain('incumbent');
      expect(options.modelChain).toEqual([{provider:'anthropic',model:'test'}]);
      const previous = ballot.A === target.content ? 'A' : 'B';
      const winner = variant === 'tie' ? 'tie' : variant === 'incumbent' ? previous : previous === 'A' ? 'B' : 'A';
      return { provider: variant === 'writer' ? 'openai' : 'anthropic', model:'test',
        text: variant === 'invalid' ? 'error' : JSON.stringify({ winner, sameSubject: variant !== 'other subject',
          reason: variant === 'no reason' ? ' ' : 'More concrete.' }) };
    });
    expect(result.replace).toBe(variant === 'challenger');
  });

  it('does not buy a vote for punctuation or case', async () => {
    const call = vi.fn();
    const result = await compareQueueChallenge(target, { ...candidate, content: target.content.toUpperCase() + '!!' }, context, call);
    expect(result.replace).toBe(false);
    expect(call).not.toHaveBeenCalled();
  });

  it('binds the chosen idea, original evidence expiry and subject without replaying its previous coaching', () => {
    const tweet = { generationRunId:'source', ideaId:'i2' } as any;
    const packet = { expiresAt:new Date(Date.now()+3600000).toISOString() };
    const job = { id:'source',checkpoints:{ ideas_ready:[{id:'i2',briefId:'b2'}], briefs:[
      { id:'b1',topic:'unrelated' },{ id:'b2',topic:'labor',subjectPacket:packet,editorialContext:{private:true},ownerSteeringId:'consumed' },
    ] } } as any;
    expect(originalChallengeBrief(tweet,job)).toEqual({id:'b2',topic:'labor',subjectPacket:packet});
    expect(originalChallengeBrief({...tweet,ideaId:'missing'},job)).toBeNull();
    packet.expiresAt = '2020-01-01';
    expect(originalChallengeBrief(tweet,job)).toBeNull();
  });

  it('isolates locked, deferred and resumed challenges from scheduled paid work', async () => {
    const id = randomUUID(), run = 'generation-job-regenerate-' + randomUUID();
    const scheduled = await claimGenerationJob(id, { topic:'unrelated' },'p',100);
    const first = await claimChallengeJob(id,run,{topic:'one'},'p',100);
    expect(await claimChallengeJob(id,run,{},'p',110)).toBeNull();
    const next = await claimChallengeJob(id,run,{topic:'two'},'p',301000);
    expect(next?.input).toEqual({topic:'one'});
    await expect(updateGenerationJob(id,first!,j=>j,301100)).rejects.toThrow('generation_lease_lost');
    await updateGenerationJob(id,next!,j=>({...j,owner:null,leaseUntil:0,status:'deferred',nextAttemptAt:303000}),301100);
    expect(await claimChallengeJob(id,run,{},'p',302000)).toBeNull();
    expect(await claimChallengeJob(id,run,{},'new_policy',303000)).toBeNull();
    expect((await claimChallengeJob(id,run,{},'p',303000))?.input).toEqual({topic:'one'});
    expect((await getGenerationJobRecord(id,run))?.id).toBe(run);
    expect(await getGenerationJob(id)).toEqual(scheduled);
  });
});
