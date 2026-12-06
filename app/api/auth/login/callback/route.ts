import { NextRequest, NextResponse } from 'next/server';
import {
  getOAuthTemp,
  deleteOAuthTemp,
  getOrCreateUser,
  createSession,
  addAgentToUser,
  addPostLogEntry,
  updateAgent,
} from '@/lib/kv-storage';
import { exchangeOAuthTokens } from '@/lib/twitter-client';
import { getPrimaryAgent } from '@/lib/account-access';
import { COOKIE_NAME } from '@/lib/auth';
import { isPrimaryAgent, isPrimaryOwnerHandle } from '@/lib/primary-account';
import { resolveRequestOrigin } from '@/lib/request-origin';
import { getSessionCookieOptions } from '@/lib/session-cookie';

const THIRTY_DAYS = 60 * 60 * 24 * 30;

// GET /api/auth/login/callback — Twitter redirects here after user authorizes
export async function GET(request: NextRequest) {
  const oauthToken = request.nextUrl.searchParams.get('oauth_token');
  const oauthVerifier = request.nextUrl.searchParams.get('oauth_verifier');
  const denied = request.nextUrl.searchParams.get('denied');
  const origin = resolveRequestOrigin(request);

  if (denied) {
    return NextResponse.redirect(new URL('/?auth=denied', origin));
  }

  if (!oauthToken || !oauthVerifier) {
    return NextResponse.redirect(new URL('/?auth=error', origin));
  }

  try {
    const temp = await getOAuthTemp(oauthToken);
    if (!temp || temp.purpose !== 'login') {
      return NextResponse.redirect(new URL('/?auth=expired', origin));
    }

    const { oauthTokenSecret } = temp;
    const { accessToken, accessSecret, userId, screenName } = await exchangeOAuthTokens(
      oauthToken, oauthTokenSecret, oauthVerifier,
    );

    const primaryAgent = await getPrimaryAgent();
    if (!primaryAgent || !isPrimaryAgent(primaryAgent)) {
      await deleteOAuthTemp(oauthToken);
      return NextResponse.redirect(new URL('/?auth=unauthorized', origin));
    }

    const ownerMatch = isPrimaryOwnerHandle(screenName)
      || (Boolean(primaryAgent.xUserId) && String(primaryAgent.xUserId) === String(userId));
    const boundToForeignXUser = Boolean(
      primaryAgent.xUserId
      && String(primaryAgent.xUserId) !== String(userId)
      && primaryAgent.xIdentityVerifiedHandle
      && !isPrimaryOwnerHandle(primaryAgent.xIdentityVerifiedHandle),
    );
    if (!ownerMatch || boundToForeignXUser) {
      await addPostLogEntry(String(primaryAgent.id), {
        agentId: String(primaryAgent.id),
        tweetId: '',
        xTweetId: '',
        content: '',
        format: 'x_auth_session_mismatch',
        topic: 'auth',
        postedAt: new Date().toISOString(),
        source: 'manual',
        reason: `Rejected unauthorized login attempt for @${screenName} on agent ${primaryAgent.id}.`,
      }).catch(() => null);
      await deleteOAuthTemp(oauthToken);
      return NextResponse.redirect(new URL('/?auth=unauthorized', origin));
    }

    await getOrCreateUser(userId, screenName, screenName);
    const sessionToken = await createSession(userId);
    await deleteOAuthTemp(oauthToken);
    await addAgentToUser(userId, primaryAgent.id);

    const consumerKey = process.env.TWITTER_CONSUMER_KEY!.trim();
    const consumerSecret = process.env.TWITTER_CONSUMER_SECRET!.trim();
    const verifiedAt = new Date().toISOString();
    await updateAgent(primaryAgent.id, {
      handle: screenName,
      apiKey: Buffer.from(consumerKey).toString('base64'),
      apiSecret: Buffer.from(consumerSecret).toString('base64'),
      accessToken: Buffer.from(accessToken.trim()).toString('base64'),
      accessSecret: Buffer.from(accessSecret.trim()).toString('base64'),
      isConnected: 1,
      xUserId: userId,
      xIdentityVerifiedAt: verifiedAt,
      xIdentityVerifiedHandle: screenName,
      xIdentityVerifiedUserId: userId,
      xIdentityVerificationSource: 'oauth_exchange',
    });

    const response = NextResponse.redirect(
      new URL(`/agent/${primaryAgent.id}?oauth=success&username=${screenName}`, origin),
    );
    response.cookies.set(COOKIE_NAME, sessionToken, getSessionCookieOptions(origin, { maxAge: THIRTY_DAYS }));
    return response;
  } catch (err) {
    console.error('Login callback error:', err instanceof Error ? err.message : err);
    return NextResponse.redirect(new URL('/?auth=error', origin));
  }
}
