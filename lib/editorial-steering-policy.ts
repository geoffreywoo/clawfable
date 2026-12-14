import type { EditorialSteeringReadback } from './editorial-steering';

export const EDITORIAL_STEERING_GUIDANCE_LIMIT = 16;
export const EDITORIAL_STEERING_MAX_CHARS = 3200;

/**
 * Detects negative-polarity owner steering (bans / topic stops) so topic ranking
 * never treats "stop talking about X" as a request to prioritize X.
 */
export function isNegativeSteeringInstruction(instruction: string): boolean {
  const text = instruction.trim().replace(/[’‘]/g, "'");
  if (!text) return false;
  return /(?:^|[.!?;]\s*)(?:please\s+)?(?:stop|don'?t|do not|never|avoid|no more|ban|skip|drop|quit)\b|\bi\s+(?:don'?t|do not)\s+like\b|\bno\s+(?:more|posts?\s+about)\b/i.test(text);
}

/** Current unfrozen selection only; never reconstructs or changes a paid job. */
export function selectEditorialSteeringRows(rows: EditorialSteeringReadback[], jobId: string) {
  const eligible = rows.filter(row => row.status === 'active' || row.status === 'pending'
    || row.status === 'claimed' && row.jobId === jobId);
  eligible.sort((a, b) => Number(b.scope === 'one_off') - Number(a.scope === 'one_off')
    || (a.scope === 'one_off' ? Date.parse(a.createdAt) - Date.parse(b.createdAt) : Date.parse(b.createdAt) - Date.parse(a.createdAt)));
  const selected: EditorialSteeringReadback[] = [];
  const omitted: Array<{ id: string; reason: 'count_limit' | 'character_limit' }> = [];
  let characters = 0;
  for (const row of eligible) {
    const size = row.instruction.length + (row.topic?.length || 0);
    if (selected.length >= EDITORIAL_STEERING_GUIDANCE_LIMIT) {
      omitted.push({ id: row.id, reason: 'count_limit' });
    } else if (characters + size > EDITORIAL_STEERING_MAX_CHARS) {
      omitted.push({ id: row.id, reason: 'character_limit' });
    } else {
      selected.push(row);
      characters += size;
    }
  }
  return { selected, omitted, characters };
}
