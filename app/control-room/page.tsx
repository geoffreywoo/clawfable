import Link from 'next/link';
import { redirect } from 'next/navigation';
import { LoginFormButton } from '../components/login-form-button';
import { Logo } from '../components/logo';
import { getPrimaryAgent } from '@/lib/account-access';
import { getCurrentUser } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export default async function ControlRoomPage({
  searchParams,
}: {
  searchParams: Promise<{ auth?: string }>;
}) {
  const user = await getCurrentUser();
  if (user) {
    const primaryAgent = await getPrimaryAgent();
    if (primaryAgent) {
      redirect(`/agent/${primaryAgent.id}`);
    }
  }

  const resolvedSearchParams = await searchParams;
  const authError = resolvedSearchParams.auth;

  return (
    <div className="page-shell">
      <header className="site-header">
        <div className="site-header-brand">
          <Logo size={28} />
          <div className="site-header-text">
            <h1>CLAWFABLE</h1>
            <p>Writing research lab</p>
          </div>
        </div>
        <div className="site-header-right">
          <div className="site-header-actions">
            <Link href="/" className="btn btn-outline site-header-cta">
              Back to lab
            </Link>
          </div>
        </div>
      </header>

      <main className="page-main">
        <div className="content-wrap lab-signin-wrap">
          <section className="lab-signin-card">
            <span className="lab-kicker">PRIVATE WORKSPACE</span>
            <h2 className="lab-signin-title">Editorial workspace sign-in</h2>
            <p className="lab-signin-copy">
              Access is restricted to the authorized @geoffwoo operator account.
            </p>
            {authError === 'unauthorized' && (
              <p className="lab-signin-notice">
                That X account is not authorized for this workspace.
              </p>
            )}
            {authError === 'error' && (
              <p className="lab-signin-notice">
                Could not complete X authentication. Try again.
              </p>
            )}
            <div className="lab-signin-actions">
              <LoginFormButton className="btn btn-primary">
                Sign in with X
              </LoginFormButton>
              <Link href="/" className="btn btn-outline">
                Return home
              </Link>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
