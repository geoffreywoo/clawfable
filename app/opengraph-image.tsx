import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';

export const alt = 'Clawfable — Writing Research Lab';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function OGImage() {
  const [font, mark, plate] = await Promise.all([
    readFile(join(process.cwd(), 'app/fonts/stix-two-text-latin.woff')),
    readFile(join(process.cwd(), 'public/clawfable-mark.svg'), 'base64'),
    readFile(join(process.cwd(), 'public/style-space.svg'), 'base64'),
  ]);

  return new ImageResponse(
    (
      <div style={{
        display: 'flex', flexDirection: 'column', width: '100%', height: '100%',
        background: '#fbfaf6', color: '#16181d', padding: '54px 64px',
        fontFamily: 'STIX', letterSpacing: '-0.03em',
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 14, fontSize: 44,
          paddingBottom: 24, borderBottom: '2px solid #16181d',
        }}>
          <img src={`data:image/svg+xml;base64,${mark}`} width={36} height={44} alt="" />
          Clawfable
        </div>
        <div style={{
          display: 'flex', flex: 1, alignItems: 'center', justifyContent: 'space-between',
          borderBottom: '2px solid #16181d',
        }}>
          <div style={{ display: 'flex', flexDirection: 'column', fontSize: 92, lineHeight: 1, letterSpacing: '-0.03em' }}>
            <span>Writing</span>
            <span>Research Lab</span>
          </div>
          <img src={`data:image/svg+xml;base64,${plate}`} width={550} height={341} alt="" />
        </div>
      </div>
    ),
    { ...size, fonts: [{ name: 'STIX', data: font, weight: 400 }] },
  );
}
