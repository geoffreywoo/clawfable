import { createHash } from 'node:crypto';

export function seededBanditRandom(seed: string | number): () => number {
  let state = createHash('sha256').update(String(seed)).digest().readUInt32BE();
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = Math.imul(state ^ state >>> 15, 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed);
    return ((mixed ^ mixed >>> 14) >>> 0) / 4294967296;
  };
}

// Marsaglia–Tsang gamma sampler. Independent gamma draws produce an exact beta draw.
function gamma(shape: number, random: () => number): number {
  const uniform = () => Math.max(Number.EPSILON, random());
  if (shape < 1) return gamma(shape + 1, random) * uniform() ** (1 / shape);
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const z = Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
    const v = (1 + c * z) ** 3;
    if (v <= 0) continue;
    const u = uniform();
    if (u < 1 - .0331 * z ** 4 || Math.log(u) < .5 * z * z + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(alpha: number, beta: number, random: () => number): number {
  const a = gamma(alpha, random), b = gamma(beta, random);
  return a / (a + b);
}
