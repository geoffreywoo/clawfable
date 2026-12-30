import { GENERATION_JOB_VERSION, GenerationJobSession, type GenerationJob } from './generation-job';
import type { GenerationBriefV2 } from './generation-v2';
import type { OriginalEditorialContext } from './original-editorial-context';

// Only the authenticated topic trial creates this in-process session. The
// production job namespace, leases and queue must never see these checkpoints.
export class TopicTrialSession extends GenerationJobSession {
  constructor(agentId: string, readonly seed: string, runId: string, createdAt: number,
    subject: GenerationBriefV2 & { editorialContext: OriginalEditorialContext }) {
    super(agentId, {
      id: runId, version: GENERATION_JOB_VERSION, policy: 'topic-evaluation', input: null, createdAt,
      expiresAt: createdAt + 720_000, owner: null, leaseUntil: 0, stage: 'subjects_ready',
      status: 'running', blocker: null, nextAttemptAt: 0, failures: 0, experimentHoldout: true,
      checkpoints: { subjects_ready: [subject], context: [[], [], [], [], []] },
    });
  }

  override async write(update: (job: GenerationJob) => GenerationJob) {
    this.job = update(this.job);
  }
}
