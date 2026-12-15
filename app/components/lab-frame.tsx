import type { ReactNode } from 'react';
import localFont from 'next/font/local';
import { Logo } from './logo';
import { CONTROL_ROOM_PATH } from '@/lib/app-routes';

const stix = localFont({
  src: '../fonts/stix-two-text-latin.woff',
  variable: '--font-lab-serif',
  display: 'swap',
  adjustFontFallback: 'Times New Roman',
});

function LabArrow({ direction }: { direction: 'up' | 'out' | 'back' }) {
  const rotation = { up: 0, out: 45, back: -90 }[direction];
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none"
      stroke="currentColor" strokeWidth="1.5">
      <path d="M10 18V2m-6.5 6.5L10 2l6.5 6.5" transform={`rotate(${rotation} 10 10)`} />
    </svg>
  );
}

export function LabFrame({ children, signIn = false }: { children: ReactNode; signIn?: boolean }) {
  return (
    <div className={`lab-page ${stix.variable}`} id="top">
      <div className="lab-shell">
        <header className="lab-header">
          <a href="/" className="lab-brand">
            <Logo />
            Clawfable
          </a>
          <nav aria-label="Main" className="lab-nav">
            {signIn ? (
              <a href="/"><LabArrow direction="back" /> Back to lab</a>
            ) : (
              <>
                <a href="#research">Research</a>
                <a href="#methods">Methods</a>
                <a href={CONTROL_ROOM_PATH} className="lab-workspace">
                  Workspace <LabArrow direction="out" />
                </a>
              </>
            )}
          </nav>
        </header>
        {children}
        <footer className="lab-footer">
          <span>Clawfable <span className="lab-footer-title">Writing Research Lab</span></span>
          {!signIn && <a href="#top">Back to top <LabArrow direction="up" /></a>}
        </footer>
      </div>
    </div>
  );
}
