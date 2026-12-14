import { NextRequest, NextResponse } from 'next/server';
import { AutomationEntitlementError, entitlementErrorResponse } from '@/lib/automation-entitlement';
import { EditorialComparisonError } from '@/lib/editorial-comparison';
import { EditorialLearningStatusError } from '@/lib/editorial-learning-status';
import { EditorialSteeringError } from '@/lib/editorial-steering';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { resetReadCache, withRequestReadCache } from '@/lib/kv-storage';
import {
  executeOperatorAction,
  isRecord,
  OPERATOR_MUTATION_ACTIONS,
  OPERATOR_READ_ACTIONS,
  OperatorDriverError,
} from '@/lib/operator-driver';
import { QueueMutationError } from '@/lib/queue-mutations';
import { readJsonObjectBody } from '@/lib/request-validation';
import { ResearchAgendaError } from '@/lib/research-agenda-service';

export const maxDuration = 800;

const READ_ACTION_SET = new Set<string>(OPERATOR_READ_ACTIONS);
const MUTATION_ACTION_SET = new Set<string>(OPERATOR_MUTATION_ACTIONS);

function noStoreJson(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

function authorizeRequest(request: NextRequest) {
  const configuredSecret = process.env.CLAWFABLE_OPERATOR_TOKEN || process.env.CRON_SECRET;
  const authError = getInternalRequestAuthError(request, configuredSecret);
  if (!authError) return null;
  return noStoreJson({ error: authError.message }, authError.status);
}

function mapOperatorError(error: unknown) {
  if (error instanceof OperatorDriverError) {
    return noStoreJson({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {}),
    }, error.status);
  }
  if (error instanceof QueueMutationError) {
    return noStoreJson({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    }, error.status);
  }
  if (error instanceof ResearchAgendaError) {
    return noStoreJson({ error: error.message }, error.status);
  }
  if (error instanceof EditorialSteeringError || error instanceof EditorialComparisonError) {
    return noStoreJson({ error: error.message }, error.status);
  }
  if (error instanceof EditorialLearningStatusError) {
    return noStoreJson({ error: error.message }, error.status);
  }
  if (error instanceof AutomationEntitlementError) {
    return noStoreJson(entitlementErrorResponse(error), error.status);
  }
  const message = error instanceof Error ? error.message : 'Operator request failed';
  return noStoreJson({ error: message }, 500);
}

function parseReadQueryParams(searchParams: URLSearchParams): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const count = searchParams.get('count');
  if (count !== null && count.trim()) params.count = Number(count);
  const limit = searchParams.get('limit');
  if (limit !== null && limit.trim()) params.limit = Number(limit);
  const topic = searchParams.get('topic');
  if (topic !== null && topic.trim()) params.topic = topic;
  const status = searchParams.get('status');
  if (status !== null && status.trim()) params.status = status;
  const jobId = searchParams.get('jobId');
  if (jobId !== null && jobId.trim()) params.jobId = jobId;
  const includeBlocked = searchParams.get('includeBlocked');
  if (includeBlocked === 'true' || includeBlocked === '1') params.includeBlocked = true;
  const includeAudit = searchParams.get('includeAudit');
  if (includeAudit === 'true' || includeAudit === '1') params.includeAudit = true;
  const includeInactive = searchParams.get('includeInactive') ?? searchParams.get('all');
  if (includeInactive === 'true' || includeInactive === '1') params.includeInactive = true;
  const content = searchParams.get('content');
  if (content !== null && content.trim()) params.content = content;
  const storyClusterId = searchParams.get('storyClusterId');
  if (storyClusterId !== null && storyClusterId.trim()) params.storyClusterId = storyClusterId;
  return params;
}

export async function GET(request: NextRequest) {
  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  const action = (request.nextUrl.searchParams.get('action') || 'briefing').trim();
  if (MUTATION_ACTION_SET.has(action)) {
    return noStoreJson({ error: 'Use POST for mutation actions.' }, 405);
  }
  if (!READ_ACTION_SET.has(action)) {
    return noStoreJson({ error: `Unknown operator read action: ${action}`, code: 'unknown_action' }, 400);
  }

  try {
    const params = parseReadQueryParams(request.nextUrl.searchParams);
    const result = await withRequestReadCache(async () => {
      resetReadCache();
      return executeOperatorAction(action, params);
    });
    return noStoreJson({ action, result });
  } catch (error) {
    return mapOperatorError(error);
  }
}

export async function POST(request: NextRequest) {
  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  const body = await readJsonObjectBody(request);
  if (!body.ok || !body.value) {
    return noStoreJson({ error: body.error || 'Invalid JSON body' }, 400);
  }

  const action = typeof body.value.action === 'string' ? body.value.action.trim() : '';
  if (!action) {
    return noStoreJson({ error: 'action is required' }, 400);
  }
  if (body.value.params !== undefined && !isRecord(body.value.params)) {
    return noStoreJson({ error: 'params must be an object' }, 400);
  }

  try {
    const params = (body.value.params as Record<string, unknown> | undefined) || {};
    const result = await withRequestReadCache(async () => {
      resetReadCache();
      return executeOperatorAction(action, params);
    });
    return noStoreJson({ action, result });
  } catch (error) {
    return mapOperatorError(error);
  }
}
