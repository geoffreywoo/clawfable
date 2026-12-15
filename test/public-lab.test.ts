import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import HomePage from '@/app/page';
import ControlRoomPage from '@/app/control-room/page';
import { CONTROL_ROOM_PATH } from '@/lib/app-routes';

vi.mock('next/font/local', () => ({ default: () => ({ variable: 'lab-font' }) }));
vi.mock('@/lib/auth', () => ({ getCurrentUser: async () => null }));
vi.mock('@/lib/account-access', () => ({ getPrimaryAgent: vi.fn() }));

describe('public research lab', () => {
  it('links directly to each section and the private workspace without publishing account details', () => {
    const html = renderToStaticMarkup(HomePage());
    expect(html).not.toMatch(/@geoff(?:rey)?woo|\/agent\/13/i);
    expect(html).toContain(`href="${CONTROL_ROOM_PATH}"`);
    for (const id of ['research', 'methods', 'top']) {
      expect(html).toContain(`href="#${id}"`);
      expect(html).toContain(`id="${id}"`);
    }
    expect(html.match(/<summary>/g)).toHaveLength(3);
  });

  it.each(['unauthorized', 'error', undefined])('keeps sign-in available with auth=%s', async auth => {
    const html = renderToStaticMarkup(await ControlRoomPage({ searchParams: Promise.resolve({ auth }) }));
    expect(html).not.toMatch(/@geoff(?:rey)?woo|\/agent\/13/i);
    expect(html).toContain('href="/"');
    expect(html).toContain('action="/api/auth/login"');
    expect(html).toContain('method="post"');
    expect(html.includes('role="alert"')).toBe(Boolean(auth));
  });
});
