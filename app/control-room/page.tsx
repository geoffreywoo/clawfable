import { redirect } from 'next/navigation';
import { LoginFormButton } from '../components/login-form-button';
import { LabFrame } from '../components/lab-frame';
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
    <LabFrame signIn>
      <main className="lab-signin">
        <p className="lab-eyebrow">Private access</p>
        <h1>Editorial workspace</h1>
        <p>Sign in with the X account authorized for this workspace.</p>
        {authError === 'unauthorized' && (
          <p role="alert">That X account is not authorized for this workspace.</p>
        )}
        {authError === 'error' && (
          <p role="alert">Could not complete X authentication. Try again.</p>
        )}
        <LoginFormButton className="lab-login">Sign in with X</LoginFormButton>
      </main>
    </LabFrame>
  );
}
