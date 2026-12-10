import { NextResponse } from 'next/server';
import { getInternalRequestAuthError } from '@/lib/internal-request-auth';
import { runThreadsCrosspost } from '@/lib/threads-crosspost';

export const maxDuration = 60;
export async function GET(request: Request) {
  const authError = getInternalRequestAuthError(request, process.env.CRON_SECRET);
  if (authError) return NextResponse.json({error:authError.message}, {status:authError.status});
  try {
    return NextResponse.json(await runThreadsCrosspost());
  } catch {
    // Do not leak provider credentials, environment variables or internal state.
    return NextResponse.json({status:'threads_unavailable'}, {status:503});
  }
}
