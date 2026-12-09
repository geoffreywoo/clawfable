export const LEARNED_SOUL_HEADING = '## LEARNED VOICE & VIRALITY EDGE (auto-updated weekly)';
const END = '<!-- end learned voice & virality edge -->';
function learnedRange(soul: string) {
  // An example in a fenced code block is owner text, even if it shows the exact heading.
  let fence = '';
  let heading: RegExpMatchArray | undefined;
  for (const line of soul.matchAll(/^(?:##[ \t]+| {0,3}(?:`{3,}|~{3,}))[^\r\n]*/gm)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line[0]);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = '';
    } else if (!fence && line[0].trimEnd() === LEARNED_SOUL_HEADING) {
      heading = line;
      break;
    }
  }
  if (!heading) return null;
  const start = heading.index;
  const bodyStart = start + heading[0].length;
  const tail = soul.slice(bodyStart);
  const boundary = /^(?:<!-- end learned voice & virality edge -->[ \t]*|#{1,6}[ \t]+.*)/m.exec(tail);
  const body = tail.slice(0, boundary?.index ?? tail.length);
  // A legacy heading may predate the end marker. Keep all whitespace
  // separating that section from the next owner-authored heading.
  const end = bodyStart + (boundary?.[0].startsWith(END) ? body.length + boundary[0].length : body.trimEnd().length);
  return { start, end, guidance: body.trim() };
}

export function readLearnedSoul(soul: string) {
  const range = learnedRange(soul);
  return range ? { core: soul.slice(0, range.start) + soul.slice(range.end), guidance: range.guidance }
    : { core: soul, guidance: '' };
}

export function writeLearnedSoul(soul: string, guidance: string): string {
  const body = guidance.trim();
  if (!body || body.length > 1600 || /^\s*(?:#|---|\x60\x60\x60|~{3,}|<!--)/m.test(body)) throw new Error('invalid_learned_soul_section');
  const eol = soul.includes('\r\n') ? '\r\n' : '\n';
  const section = [LEARNED_SOUL_HEADING, body.replace(/\r?\n/g, eol), END].join(eol);
  const range = learnedRange(soul);
  return range ? soul.slice(0, range.start) + section + soul.slice(range.end) : soul + eol + eol + section;
}
