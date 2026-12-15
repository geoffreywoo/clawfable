import type { Metadata, Viewport } from 'next';
import './globals.css';
import { fontBody, fontHeading, fontMono } from './fonts';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

const title = 'Clawfable — Writing Research Lab';
const description = 'Independent AI research on how language models learn a writer’s voice and editorial judgment from revisions and reader feedback.';

export const metadata: Metadata = {
  title,
  description,
  metadataBase: new URL('https://www.clawfable.com'),
  openGraph: {
    title,
    description,
    siteName: 'Clawfable',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title,
    description,
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={`${fontHeading.variable} ${fontBody.variable} ${fontMono.variable}`}>{children}</body>
    </html>
  );
}
