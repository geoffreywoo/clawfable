import { CHOICE_JUDGMENT, CONCRETE_CHOICE_POLICY } from './concrete-choice';
import type { OriginalEditorialContext } from './original-editorial-context';

const questions = {
  investing: 'Hold the business outcome fixed. Which price, ownership, dilution, timing or fund constraint would change whether the investment worked, and for whom? Try the opposite side of the trade.',
  ai: 'Make one specific capability cheap for everyone involved. Who changes what they do next? Test where authority, blame or the power to charge ends up. Would your logic still hold if the other side got the same tool?',
  robotics: 'Follow one physical job through a full shift. What happens on the awkward exception? Test which party can fix it, switch suppliers or keep the gains from a better machine. Compare against how the job gets done today.',
};
type Domain = keyof typeof questions;
export type DomainTake = { version: 'domain-take-1'; domains: Domain[] };

// Freeze only subject matches. Author interests, examples and evidence are
// deliberately excluded so a general interest in AI cannot route every brief.
export function domainTakeForSubject(subject: Pick<OriginalEditorialContext['subject'], 'subject' | 'permittedModes'>, topic?: string): DomainTake | undefined {
  if (!subject.permittedModes.includes('opinion')) return;
  const text = [subject.subject, topic].join(' ').normalize('NFKC').replace(/[_\s\p{Pd}]+/gu, ' ');
  const domains: Domain[] = [];
  if (/\b(?:invest(?:ors?|ing|ments?)?|venture (?:capital|funds?|financing)|(?:public|capital) markets?|hedge funds?|buyouts?|portfolio construction|asset allocation|vcs?|seed (?:rounds?|funding|funds?|valuations?)|series [a-f]|valuations?|cap tables?|pro rata|fund returns?|private equity|public equities|stock (?:market|options?|prices?)|stocks|shareholders?|ipos?|(?:revenue|earnings|exit) multiples?|carried interest)\b/i.test(text)) domains.push('investing');
  if (/\b(?:ai|agi|asi|agentic (?:software|coding|systems?|workflows?)|model serving|artificial intelligence|llms?|language models?|foundation models?|model labs?|coding agents?|inference costs?|gpt|chatgpt|openai|anthropic|claude|gemini)\b/i.test(text)) domains.push('ai');
  if (/\b(?:robots?|robotics?|(?:physical|embodied) ai|machine vision|autonomous manipulation|servo motors?|actuators?|humanoids?|cobots?|teleoperation|autonomous vehicles?|self driving|robotaxis?)\b/i.test(text)) domains.push('robotics');
  if (domains.length) return { version: 'domain-take-1', domains };
}

export function domainIdeaInstructions(contexts: OriginalEditorialContext[]) {
  const prompts = contexts.map(({ domainTake }, index) => {
    const scope = contexts.length === 1 ? '' : ' Subject ' + (index + 1) + ' only: ';
    if (!domainTake) return scope + 'For an opinion, try a person who would decline and the precise detail that changes their choice. Keep the other ideas independent.';
    return scope + domainTake.domains.map(domain => questions[domain]).join(' ');
  });
  return ' For each subject, find three independent bets. One could be right while the others fail. Use these questions privately to explore, never as a checklist or a required conclusion. '
    + prompts.join(' ')
    + ' Stress-test an obvious answer against a concrete counterexample. Try a second mechanism with different stakes. Leave the third idea open to a completely different insight. Put the surprising consequence and the detail it turns on in publicMove, short enough to say aloud. Replace any idea that works unchanged for an unrelated topic. Stay with the subject. A topic in the author profile alone is no reason to pivot to AI. Keep bets hypothetical. No invented facts, numbers, experiences or consensus.';
}

export const DOMAIN_WRITING = ' The premise is a private note. Strip out its analyst language. Find the one detail a peer would argue about. Say what someone does, pays or has to live with, in words you would actually text. Try one version under 140 characters and one that starts with the consequence. Let the third find its own shape. Vary the openings. A condition can come last. Keep essential uncertainty and the subject clear. Never invent experience or upgrade a bet into fact. Read each aloud. Delete any sentence that just names the concept you already showed.';

const COPY_JUDGMENT = ' Check this privately. Do not reward listing each link in the argument. Let the reader supply an obvious inference. Prefer a line someone would actually text over a polished explanation of the same idea. Discount management jargon, prefabricated reversals and a final sentence that translates the punchline back into abstractions. Brevity cannot rescue an unclear or unsupported claim.';

type Policy = { domainTake?: DomainTake; concreteChoicePolicy?: typeof CONCRETE_CHOICE_POLICY };
// An investing or hardware question shouldn't pick up a preference for
// an AGI forecast just because that is another register for this author.
export function inviteAgi(context: Pick<Policy, 'domainTake'>) {
  return !context.domainTake || context.domainTake.domains.includes('ai');
}

export function judgmentForSubjects(contexts: Policy[], stage: 'premise' | 'copy') {
  const choice = contexts.every(c => c.concreteChoicePolicy === CONCRETE_CHOICE_POLICY) ? CHOICE_JUDGMENT : '';
  if (!contexts.some(c => c.domainTake)) return choice;
  const mixed = contexts.some(c => !c.domainTake);
  return (mixed ? ' For domainTake only:' : '')
    + ' Check the logic before rewarding punch. Who controls the decision, who bears the cost and who gets the benefit? Are the alternatives actually available to that person? Discount a false tradeoff, a familiar conclusion with new nouns or a claim that needs an unstated fact. Reward a specific implication a knowledgeable peer could dispute. No credit for a particular stance or sentence shape.'
    + (stage === 'copy' ? COPY_JUDGMENT : '')
    + (mixed && choice ? ' Only for subjects without domainTake:' + choice : '');
}
