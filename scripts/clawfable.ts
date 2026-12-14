import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface CliGlobalOptions {
  envFile?: string;
  url?: string;
  token?: string;
  local: boolean;
  json: boolean;
  help: boolean;
  strict: boolean;
}

export interface ParsedCliCommand {
  globals: CliGlobalOptions;
  action: string | null;
  params: Record<string, unknown>;
  displayKind: string | null;
}

export type CliTransport =
  | { mode: 'local' }
  | { mode: 'remote'; baseUrl: string; token: string };

const BOOLEAN_FLAGS = new Set([
  'local',
  'json',
  'help',
  'h',
  'refresh',
  'force',
  'include-blocked',
  'allow-leading-mention',
  'strict',
  'confirm-post',
  'permanent',
  'soft-archive',
  'authored-by-owner',
  'derived-only',
  'audit',
  'all',
  'all-active',
  'no-purge-legacy',
  'strip-learned',
]);

const GLOBAL_FLAGS = new Set([
  'env-file',
  'url',
  'token',
  'local',
  'json',
  'help',
  'h',
  'strict',
]);

const REPEATABLE_FLAGS = new Set([
  'evidence',
  'ids',
  'allowed-mention',
  'add-topic',
  'remove-topic',
  'pin-question',
  'unpin-question',
  'block-topic',
  'unblock-topic',
  'block-story',
  'unblock-story',
  'add-repo',
  'remove-repo',
]);

export function loadEnvFileIntoProcess(
  filePath: string,
  targetEnv: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): string[] {
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  const raw = readFileSync(resolved, 'utf8');
  const loadedKeys: string[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith('\'') && value.endsWith('\'') && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
      loadedKeys.push(key);
    }
  }

  return loadedKeys;
}

function parseBoolString(raw: unknown, flagName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  throw new Error(`--${flagName} must be true or false.`);
}

function parseIntString(raw: unknown, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new Error(`--${flagName} must be an integer.`);
  }
  return num;
}

function readTextFromFlagOrFile(
  flags: Map<string, string[]>,
  bools: Set<string>,
  cwd: string,
): string | undefined {
  if (bools.has('file') || bools.has('text')) {
    throw new Error('Provide a value after --text or --file.');
  }
  const filePath = flags.get('file')?.[0];
  if (filePath) {
    if (filePath === '-') {
      return readFileSync(0, 'utf8').trim();
    }
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    return readFileSync(resolved, 'utf8').trim();
  }
  const inline = flags.get('text')?.[0];
  return inline;
}

export function getCliHelpText(): string {
  return [
    'Clawfable Codex Operator CLI (@geoffwoo)',
    '',
    'Global flags:',
    '  --url <baseUrl>       Remote server URL (e.g. https://clawfable.com; or CLAWFABLE_URL)',
    '  --token <secret>      Bearer token (or CLAWFABLE_OPERATOR_TOKEN / CRON_SECRET)',
    '  --env-file <path>     Load env vars without overriding existing shell vars',
    '  --local               Force direct local KV execution instead of remote URL',
    '  --json                Print full JSON output',
    '  --help                Show this help',
    '',
    'Commands:',
    '  briefing',
    '  topics [--refresh] [--force] [--count N] [--topic "..."] [--include-blocked]',
    '  check (--text "..." | --file path|-) [--topic "..."] [--story-id id] [--evidence "..."] [--allow-leading-mention] [--strict]',
    '  preview [--topic "..."] [--count N] [--model-stack name]',
    '  queue list [--status feed|queued|posted|deleted_from_x|quarantined|draft|all] [--limit N]',
    '  queue add (--text "..." | --file path|-) [--topic "..."] [--story-id id] [--evidence "..."] [--force] [--authored-by-owner]',
    '  queue edit --id tweetId [--text "..." | --file path|-] [--topic "...|null"] [--status queued|draft|posted] [--scheduled-at ISO|null] [--deletion-reason "..."]',
    '  queue delete --id tweetId [--reason "..."] [--reason-code code] [--block-scope copy|idea|story|topic] [--permanent] [--soft-archive]',
    '  queue refill [--count N]',
    '  queue regenerate [tweetId] | queue regeneration | queue advance',
    '  queue post [--id tweetId] [--text "..." | --file path|-] [--topic "..."] [--reply-to xTweetId] [--confirm-post] [--confirm-digest hex] [--force] [--authored-by-owner]',
    '  learn [--refresh] [--derived-only] [--audit] [--job-id id]',
    '  directives list [--all]',
    '  directives retire (--id <id1[,id2]> | --all-active) --reason "..." [--no-purge-legacy]',
    '  rules audit [--job-id id]',
    '  compare next [--job-id id]',
    '  compare benchmark | compare record --choices-json <array>',
    '  compare vote --id pairId --premise A|B|neither --wording A|B|neither [--reason "..."]',
    '  steer list',
    '  steer add --kind topic|take|copy --scope one_off|standing --instruction "..." [--topic "..."] [--idea-id id] [--draft-id id] [--expires-at ISO] [--request-id id]',
    '  steer revoke --id recordId [--request-id id]',
    '  agenda get',
    '  agenda update [--add-topic "..."] [--remove-topic "..."] [--pin-question "..."] [--unpin-question "..."] [--block-topic "..."] [--unblock-topic "..."] [--block-story key] [--unblock-story key] [--add-repo owner/repo] [--remove-repo owner/repo]',
    '  settings get',
    '  settings update [--enabled true|false] [--posts-per-day N] [--min-queue-size N] [--autonomy-mode safe|balanced|explore] [--trend-mix-target N] [--trend-tolerance adjacent|moderate|aggressive]',
    '  soul get | soul proposals | soul guide [--refresh]',
    '  soul approve [--reason "..."]',
    '  soul dismiss [--reason "..."]',
    '  soul set (--file path | --text "...") [--reason "..."] [--strip-learned]',
  ].join('\n');
}

export function parseCliArgs(argv: string[], cwd = process.cwd()): ParsedCliCommand {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  const seenFlags = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h') {
      bools.add('help');
      seenFlags.add('h');
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const rawName = (eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)).trim();
    if (!rawName) continue;
    seenFlags.add(rawName);

    if (eqIdx >= 0) {
      const val = token.slice(eqIdx + 1);
      if (BOOLEAN_FLAGS.has(rawName)) {
        if (parseBoolString(val, rawName)) bools.add(rawName);
      } else {
        const list = flags.get(rawName) || [];
        list.push(val);
        flags.set(rawName, list);
      }
      continue;
    }

    if (BOOLEAN_FLAGS.has(rawName)) {
      const next = argv[i + 1];
      if (next !== undefined && ['true', 'false', '1', '0'].includes(next.toLowerCase())) {
        i += 1;
        if (parseBoolString(next, rawName)) bools.add(rawName);
      } else {
        bools.add(rawName);
      }
      continue;
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag --${rawName} requires a value.`);
    }
    i += 1;
    const list = flags.get(rawName) || [];
    list.push(next);
    flags.set(rawName, list);
    if (!REPEATABLE_FLAGS.has(rawName) && list.length > 1) {
      flags.set(rawName, [list[list.length - 1]]);
    }
  }

  const globals: CliGlobalOptions = {
    envFile: flags.get('env-file')?.[0],
    url: flags.get('url')?.[0],
    token: flags.get('token')?.[0],
    local: bools.has('local'),
    json: bools.has('json'),
    help: bools.has('help'),
    strict: bools.has('strict'),
  };

  if (globals.help || positionals.length === 0) {
    return {
      globals,
      action: null,
      params: {},
      displayKind: 'help',
    };
  }

  const [group, sub] = positionals;
  const single = (name: string) => flags.get(name)?.[0];
  const validateCommand = (expectedPositionals: number, allowedFlags: readonly string[]) => {
    if (positionals.length > expectedPositionals) {
      throw new Error(`Unexpected argument "${positionals[expectedPositionals]}". Run with --help for usage.`);
    }
    const allowed = new Set([...GLOBAL_FLAGS, ...allowedFlags]);
    for (const flag of seenFlags) {
      if (!allowed.has(flag)) {
        throw new Error(`Unknown flag --${flag} for "${positionals.slice(0, expectedPositionals).join(' ')}".`);
      }
    }
  };

  if (group === 'briefing' && !sub) {
    validateCommand(1, []);
    return { globals, action: 'briefing', params: {}, displayKind: 'briefing' };
  }

  if (group === 'topics' && !sub) {
    validateCommand(1, ['refresh', 'force', 'count', 'topic', 'include-blocked']);
    return {
      globals,
      action: 'topics',
      displayKind: 'topics',
      params: {
        refresh: bools.has('refresh'),
        force: bools.has('force'),
        ...(single('count') !== undefined ? { count: parseIntString(single('count'), 'count') } : {}),
        ...(single('topic') ? { topic: single('topic') } : {}),
        includeBlocked: bools.has('include-blocked'),
      },
    };
  }

  if (group === 'check' && !sub) {
    validateCommand(1, ['text', 'file', 'topic', 'story-id', 'evidence', 'allow-leading-mention', 'allowed-mention']);
    const content = readTextFromFlagOrFile(flags, bools, cwd);
    if (!content) throw new Error('check requires --text "..." or --file <path>.');
    return {
      globals,
      action: 'check',
      displayKind: 'check',
      params: {
        content,
        ...(single('topic') ? { topic: single('topic') } : {}),
        ...(single('story-id') ? { storyClusterId: single('story-id') } : {}),
        ...(flags.get('evidence') ? { evidenceTexts: flags.get('evidence') } : {}),
        ...(bools.has('allow-leading-mention') ? { allowLeadingMention: true } : {}),
        ...(flags.get('allowed-mention') ? { allowedMentions: flags.get('allowed-mention') } : {}),
      },
    };
  }

  if (group === 'preview' && !sub) {
    validateCommand(1, ['topic', 'count', 'model-stack']);
    return {
      globals,
      action: 'preview',
      displayKind: 'preview',
      params: {
        ...(single('topic') ? { topic: single('topic') } : {}),
        ...(single('count') !== undefined ? { count: parseIntString(single('count'), 'count') } : {}),
        ...(single('model-stack') ? { modelStack: single('model-stack') } : {}),
      },
    };
  }

  if (group === 'queue') {
    if (sub === 'list') {
      validateCommand(2, ['status', 'limit']);
      return {
        globals,
        action: 'queue.list',
        displayKind: 'queue.list',
        params: {
          ...(single('status') ? { status: single('status') } : {}),
          ...(single('limit') !== undefined ? { limit: parseIntString(single('limit'), 'limit') } : {}),
        },
      };
    }
    if (sub === 'add') {
      validateCommand(2, ['text', 'file', 'topic', 'story-id', 'evidence', 'force', 'authored-by-owner']);
      const content = readTextFromFlagOrFile(flags, bools, cwd);
      if (!content) throw new Error('queue add requires --text "..." or --file <path>.');
      return {
        globals,
        action: 'queue.add',
        displayKind: 'queue.add',
        params: {
          content,
          ...(single('topic') ? { topic: single('topic') } : {}),
          ...(single('story-id') ? { storyClusterId: single('story-id') } : {}),
          ...(flags.get('evidence') ? { evidenceTexts: flags.get('evidence') } : {}),
          force: bools.has('force'),
          ...(bools.has('authored-by-owner') ? { authoredByOwner: true } : {}),
        },
      };
    }
    if (sub === 'edit') {
      validateCommand(2, ['id', 'text', 'file', 'status', 'scheduled-at', 'deletion-reason', 'topic']);
      const tweetId = single('id');
      if (!tweetId) throw new Error('queue edit requires --id <tweetId>.');
      const content = readTextFromFlagOrFile(flags, bools, cwd);
      const scheduledRaw = single('scheduled-at');
      const scheduledAt = scheduledRaw === 'null' ? null : scheduledRaw;
      return {
        globals,
        action: 'queue.edit',
        displayKind: 'queue.edit',
        params: {
          tweetId,
          ...(content !== undefined ? { content } : {}),
          ...(single('status') ? { status: single('status') } : {}),
          ...(scheduledRaw !== undefined ? { scheduledAt } : {}),
          ...(single('deletion-reason') !== undefined ? { deletionReason: single('deletion-reason') } : {}),
          ...(single('topic') !== undefined ? { topic: single('topic') === 'null' ? null : single('topic') } : {}),
        },
      };
    }
    if (sub === 'delete') {
      validateCommand(2, ['id', 'reason', 'reason-code', 'block-scope', 'permanent', 'soft-archive']);
      const tweetId = single('id');
      if (!tweetId) throw new Error('queue delete requires --id <tweetId>.');
      return {
        globals,
        action: 'queue.delete',
        displayKind: 'queue.delete',
        params: {
          tweetId,
          ...(single('reason') ? { reason: single('reason') } : {}),
          ...(single('reason-code') ? { reasonCode: single('reason-code') } : {}),
          ...(single('block-scope') ? { blockScope: single('block-scope') } : {}),
          permanent: bools.has('permanent'),
          softArchive: bools.has('soft-archive'),
        },
      };
    }
    if (sub === 'regenerate') {
      validateCommand(positionals.length === 2 ? 2 : 3, []);
      const tweetId = positionals[2];
      if (tweetId !== undefined && !/^[0-9]{1,25}$/.test(tweetId)) throw new Error('Expected a numeric tweet ID.');
      return { globals, action: 'queue.regenerate', displayKind: 'queue.regenerate', params: tweetId ? { tweetId } : {} };
    }
    if (sub === 'regeneration' || sub === 'advance') {
      validateCommand(2, []);
      const action = sub === 'advance' ? 'queue.advance' : 'queue.regeneration';
      return { globals, action, displayKind: action, params: {} };
    }
    if (sub === 'refill') {
      validateCommand(2, ['count']);
      return {
        globals,
        action: 'queue.refill',
        displayKind: 'queue.refill',
        params: {
          ...(single('count') !== undefined ? { count: parseIntString(single('count'), 'count') } : {}),
        },
      };
    }
    if (sub === 'post') {
      validateCommand(2, ['id', 'text', 'file', 'topic', 'reply-to', 'confirm-post', 'confirm-digest', 'force', 'authored-by-owner']);
      const tweetId = single('id');
      const content = readTextFromFlagOrFile(flags, bools, cwd);
      if (!tweetId && !content) {
        throw new Error('queue post requires --id <tweetId> or --text "..." / --file <path>.');
      }
      return {
        globals,
        action: 'queue.post',
        displayKind: 'queue.post',
        params: {
          ...(tweetId ? { tweetId } : {}),
          ...(content ? { content } : {}),
          ...(single('topic') ? { topic: single('topic') } : {}),
          ...(single('reply-to') ? { replyToId: single('reply-to') } : {}),
          ...(single('confirm-digest') ? { confirmDigest: single('confirm-digest') } : {}),
          ...(bools.has('force') ? { force: true } : {}),
          ...(bools.has('authored-by-owner') ? { authoredByOwner: true } : {}),
          confirmPost: bools.has('confirm-post'),
        },
      };
    }
  }

  if (group === 'learn' && !sub) {
    validateCommand(1, ['refresh', 'derived-only', 'audit', 'job-id']);
    return {
      globals,
      action: 'learn',
      displayKind: 'learn',
      params: {
        refresh: bools.has('refresh'),
        derivedOnly: bools.has('derived-only'),
        includeAudit: bools.has('audit'),
        ...(single('job-id') ? { jobId: single('job-id') } : {}),
      },
    };
  }

  if (group === 'compare' && sub === 'benchmark') {
    validateCommand(2, []);
    return { globals, action: 'compare.benchmark', displayKind: 'compare.benchmark', params: {} };
  }
  if (group === 'compare' && sub === 'record') {
    validateCommand(2, ['choices-json']);
    const choices = JSON.parse(single('choices-json') || 'null');
    if (!Array.isArray(choices) || !choices.length) throw new Error('Expected a nonempty --choices-json array.');
    return { globals, action: 'compare.record', displayKind: 'compare.record', params: { choices } };
  }
  if (group === 'compare' && sub === 'next') {
    validateCommand(2, ['job-id']);
    const jobId = single('job-id');
    return { globals, action: 'compare.next', displayKind: 'compare.next', params: jobId === undefined ? {} : { jobId } };
  }
  if (group === 'compare' && sub === 'vote') {
    validateCommand(2, ['id', 'premise', 'wording', 'reason']);
    const id = single('id'), premise = single('premise'), wording = single('wording'), reason = single('reason');
    if (!id || ![premise, wording].every(label => ['A', 'B', 'neither'].includes(label || ''))) {
      throw new Error('compare vote requires --id and separate --premise and --wording choices (A, B or neither).');
    }
    return { globals, action: 'compare.vote', displayKind: 'compare.vote',
      params: { id, premise, wording, ...(reason !== undefined ? { reason } : {}) } };
  }

  if (group === 'steer') {
    if (sub === 'list') {
      validateCommand(2, []);
      return { globals, action: 'steer.list', params: {}, displayKind: 'steer.list' };
    }
    if (sub === 'add') {
      validateCommand(2, ['kind', 'scope', 'instruction', 'topic', 'idea-id', 'draft-id', 'expires-at', 'request-id']);
      const kind = single('kind');
      const scope = single('scope');
      const instruction = single('instruction');
      if (!kind || !scope || !instruction) {
        throw new Error('steer add requires --kind, --scope, and --instruction.');
      }
      return {
        globals,
        action: 'steer.add',
        displayKind: 'steer.add',
        params: {
          kind,
          scope,
          instruction,
          ...(single('topic') ? { topic: single('topic') } : {}),
          ...(single('idea-id') ? { ideaId: single('idea-id') } : {}),
          ...(single('draft-id') ? { draftId: single('draft-id') } : {}),
          ...(single('expires-at') ? { expiresAt: single('expires-at') } : {}),
          ...(single('request-id') ? { requestId: single('request-id') } : {}),
        },
      };
    }
    if (sub === 'revoke') {
      validateCommand(2, ['id', 'request-id']);
      const id = single('id');
      if (!id) throw new Error('steer revoke requires --id <recordId>.');
      return {
        globals,
        action: 'steer.revoke',
        displayKind: 'steer.revoke',
        params: {
          id,
          ...(single('request-id') ? { requestId: single('request-id') } : {}),
        },
      };
    }
  }

  if (group === 'agenda') {
    if (sub === 'get') {
      validateCommand(2, []);
      return { globals, action: 'agenda.get', params: {}, displayKind: 'agenda.get' };
    }
    if (sub === 'update') {
      validateCommand(2, ['add-topic', 'remove-topic', 'pin-question', 'unpin-question', 'block-topic', 'unblock-topic', 'block-story', 'unblock-story', 'add-repo', 'remove-repo']);
      const params: Record<string, unknown> = {};
      const mappings: Array<[string, string]> = [
        ['add-topic', 'addTopics'],
        ['remove-topic', 'removeTopics'],
        ['pin-question', 'pinQuestions'],
        ['unpin-question', 'unpinQuestions'],
        ['block-topic', 'blockTopics'],
        ['unblock-topic', 'unblockTopics'],
        ['block-story', 'blockStoryKeys'],
        ['unblock-story', 'unblockStoryKeys'],
        ['add-repo', 'addRepositories'],
        ['remove-repo', 'removeRepositories'],
      ];
      for (const [flagName, paramName] of mappings) {
        const values = flags.get(flagName);
        if (values?.length) params[paramName] = values;
      }
      if (Object.keys(params).length === 0) {
        throw new Error('agenda update requires at least one add/remove/pin/block flag.');
      }
      return { globals, action: 'agenda.update', params, displayKind: 'agenda.update' };
    }
  }

  if (group === 'settings') {
    if (sub === 'get') {
      validateCommand(2, []);
      return { globals, action: 'settings.get', params: {}, displayKind: 'settings.get' };
    }
    if (sub === 'update') {
      validateCommand(2, ['enabled', 'posts-per-day', 'min-queue-size', 'trend-mix-target', 'exploration-rate', 'autonomy-mode', 'trend-tolerance', 'soul-evolution-mode']);
      const params: Record<string, unknown> = {};
      const enabled = parseBoolString(single('enabled'), 'enabled');
      if (enabled !== undefined) params.enabled = enabled;
      if (single('posts-per-day') !== undefined) params.postsPerDay = parseIntString(single('posts-per-day'), 'posts-per-day');
      if (single('min-queue-size') !== undefined) params.minQueueSize = parseIntString(single('min-queue-size'), 'min-queue-size');
      if (single('trend-mix-target') !== undefined) params.trendMixTarget = parseIntString(single('trend-mix-target'), 'trend-mix-target');
      if (single('exploration-rate') !== undefined) params.explorationRate = parseIntString(single('exploration-rate'), 'exploration-rate');
      if (single('autonomy-mode')) params.autonomyMode = single('autonomy-mode');
      if (single('trend-tolerance')) params.trendTolerance = single('trend-tolerance');
      if (single('soul-evolution-mode')) params.soulEvolutionMode = single('soul-evolution-mode');
      if (Object.keys(params).length === 0) {
        throw new Error('settings update requires at least one setting flag.');
      }
      return { globals, action: 'settings.update', params, displayKind: 'settings.update' };
    }
  }

  if (group === 'soul') {
    if (sub === 'get' || sub === 'proposals') {
      validateCommand(2, []);
      return { globals, action: 'soul.get', params: {}, displayKind: sub === 'proposals' ? 'soul.proposals' : 'soul.get' };
    }
    if (sub === 'guide') {
      validateCommand(2, ['refresh']);
      return {
        globals,
        action: 'soul.guide',
        displayKind: 'soul.guide',
        params: { refresh: bools.has('refresh') },
      };
    }
    if (sub === 'approve') {
      validateCommand(2, ['reason']);
      return {
        globals,
        action: 'soul.approve',
        displayKind: 'soul.approve',
        params: { ...(single('reason') ? { reason: single('reason') } : {}) },
      };
    }
    if (sub === 'dismiss') {
      validateCommand(2, ['reason']);
      return {
        globals,
        action: 'soul.dismiss',
        displayKind: 'soul.dismiss',
        params: { ...(single('reason') ? { reason: single('reason') } : {}) },
      };
    }
    if (sub === 'set') {
      validateCommand(2, ['file', 'text', 'reason', 'strip-learned']);
      const soulMd = readTextFromFlagOrFile(flags, bools, cwd);
      if (!soulMd) throw new Error('soul set requires --file <path> or --text "...".');
      const reason = single('reason');
      return {
        globals,
        action: 'soul.update',
        displayKind: 'soul.update',
        params: {
          soulMd,
          ...(reason ? { reason } : {}),
          ...(bools.has('strip-learned') ? { stripLearned: true } : {}),
        },
      };
    }
  }

  if (group === 'directives') {
    if (sub === 'list') {
      validateCommand(2, ['all']);
      return {
        globals,
        action: 'directives.list',
        displayKind: 'directives.list',
        params: { includeInactive: bools.has('all') },
      };
    }
    if (sub === 'retire') {
      validateCommand(2, ['id', 'ids', 'all-active', 'reason', 'no-purge-legacy']);
      const idValues = [
        ...(single('id') ? single('id')!.split(',') : []),
        ...(flags.get('ids') || []).flatMap((value) => value.split(',')),
      ].map((value) => value.trim()).filter(Boolean);
      const allActive = bools.has('all-active');
      if (idValues.length === 0 && !allActive) {
        throw new Error('directives retire requires --id <ruleId[,...]> or --all-active.');
      }
      const reason = single('reason');
      if (!reason) {
        throw new Error('directives retire requires --reason "...".');
      }
      return {
        globals,
        action: 'directives.retire',
        displayKind: 'directives.retire',
        params: {
          ...(idValues.length > 0 ? { ids: idValues } : {}),
          ...(allActive ? { allActive: true } : {}),
          reason,
          ...(bools.has('no-purge-legacy') ? { purgeLegacy: false } : {}),
        },
      };
    }
  }

  if (group === 'rules' && sub === 'audit') {
    validateCommand(2, ['job-id']);
    return {
      globals,
      action: 'rules.audit',
      displayKind: 'rules.audit',
      params: {
        ...(single('job-id') ? { jobId: single('job-id') } : {}),
      },
    };
  }

  throw new Error(`Unknown command "${positionals.join(' ')}". Run with --help for usage.`);
}

export function resolveCliTransport(
  options: Pick<CliGlobalOptions, 'url' | 'token' | 'local'>,
  env: Record<string, string | undefined> = process.env,
): CliTransport {
  if (options.local) {
    return { mode: 'local' };
  }
  const rawUrl = (options.url || env.CLAWFABLE_URL || '').trim();
  if (!rawUrl) {
    return { mode: 'local' };
  }
  const token = (options.token || env.CLAWFABLE_OPERATOR_TOKEN || env.CRON_SECRET || '').trim();
  if (!token) {
    throw new Error('Remote mode requires --token <secret> or CLAWFABLE_OPERATOR_TOKEN / CRON_SECRET.');
  }
  return {
    mode: 'remote',
    baseUrl: rawUrl.replace(/\/+$/, ''),
    token,
  };
}

export function formatOperatorOutput(displayKind: string, result: unknown, json = false): string {
  if (json) {
    return JSON.stringify(result, null, 2);
  }
  const data = (result && typeof result === 'object' ? result : {}) as Record<string, any>;

  if (displayKind === 'briefing') {
    const queue = data.queue || {};
    const counts = queue.counts || {};
    const auto = data.autopilot || {};
    const budget = data.budget || {};
    const pulse = data.topicPulse || {};
    const lines = [
      `@${data.agent?.handle || 'geoffwoo'} (id=${data.agent?.id || '13'}, connected=${data.agent?.isConnected ? 'yes' : 'no'})`,
      `autopilot=${auto.settings?.enabled ? 'ON' : 'OFF'} cadence=${auto.settings?.postsPerDay ?? '?'}/day minQueue=${auto.settings?.minQueueSize ?? '?'} health=${auto.autopilotHealth?.status || 'unknown'}`,
      `budget remaining=$${typeof budget.remainingUsd === 'number' ? budget.remainingUsd.toFixed(2) : 'n/a'} committed=$${typeof budget.committedUsd === 'number' ? budget.committedUsd.toFixed(2) : 'n/a'} portfolioSnapshot=${data.portfolioSnapshot?.expired ? 'EXPIRED' : 'ok'}`,
      `queue=${counts.queued ?? 0} quarantined=${counts.quarantined ?? 0} needsReason=${counts.deletedNeedingReason ?? 0} posted=${counts.posted ?? 0} steeringActive=${data.steering?.activeCount ?? 0} pending=${data.steering?.pendingCount ?? 0}`,
      `topics stories=${pulse.qualifiedStoryCount ?? 0}/${pulse.storyClusterCount ?? 0} trending=${pulse.trendingTopicCount ?? 0} (${pulse.trendingIsFresh ? 'fresh' : 'stale'}) seeds=${pulse.dynamicSeedCount ?? 0}`,
      ...(data.ownerRules
        ? [
            `rules directives=${data.ownerRules.activeDirectivesCount ?? 0} (retired=${data.ownerRules.retiredDirectivesCount ?? 0}, legacyRaw=${data.ownerRules.legacyRawDirectivesCount ?? 0}) ignoredSections=${data.ownerRules.soulIgnoredSectionsCount ?? 0} staleWarnings=${data.ownerRules.staleRuleWarningsCount ?? 0} job=${data.ownerRules.activeJobStatus || 'none'}`,
          ]
        : []),
    ];
    const board = data.engagementBoardSummary;
    if (board) {
      const topWin = Array.isArray(board.topWinners) && board.topWinners[0]
        ? `${board.topWinners[0].topic} (${board.topWinners[0].avgLikes}L/${board.topWinners[0].avgRetweets}RT)`
        : 'none';
      const topBet = Array.isArray(board.topExplorationBets) && board.topExplorationBets[0]
        ? `${board.topExplorationBets[0].topic} (+${board.topExplorationBets[0].explorationBonus})`
        : 'none';
      lines.push(`engagement mature=${board.maturePostCount ?? 0} baseline=${board.baselineAvgLikes ?? 0}L/${board.baselineAvgRetweets ?? 0}RT topWin=${topWin} topExplore=${topBet}`);
    }
    for (const item of (queue.queued || []).slice(0, 8)) {
      lines.push(`  [${item.id}] (${item.contentProvenance || 'generated'} | ${item.topic || 'general'}) ${String(item.content || '').replace(/\s+/g, ' ').slice(0, 140)}`);
    }
    return lines.join('\n');
  }

  if (displayKind === 'topics') {
    const lines = [
      `Planned briefs (${(data.plannedBriefs || []).length}):`,
    ];
    for (const brief of data.plannedBriefs || []) {
      lines.push(`  - [${brief.sourceLane}/${brief.evidenceMode}] ${brief.topic} — ${brief.title}`);
    }
    const stories = data.stories || {};
    lines.push(`Stories: ${stories.eligibleCount ?? 0} eligible / ${stories.totalCount ?? 0} total (${stories.filteredOutCount ?? 0} filtered)`);
    for (const story of (stories.items || []).slice(0, 8)) {
      lines.push(`  - [${story.id}] (${story.scores?.total?.toFixed?.(2) ?? '?'}) ${story.title}`);
    }
    const board = data.engagementTopicBoard || {};
    if (Array.isArray(board.provenWinners) && board.provenWinners.length > 0) {
      lines.push(`Proven engagement winners (${board.provenWinners.length}, baseline ${board.baselineAvgLikes ?? 0} likes / ${board.baselineAvgRetweets ?? 0} RTs):`);
      for (const winner of board.provenWinners.slice(0, 5)) {
        lines.push(`  - ${winner.topic}: avg ${winner.avgLikes} likes, ${winner.avgRetweets} RTs (${winner.sampleCount} posts, score=${winner.engagementScore})`);
      }
    }
    if (Array.isArray(board.explorationBets) && board.explorationBets.length > 0) {
      lines.push(`Exploration bets (${board.explorationBets.length}):`);
      for (const bet of board.explorationBets.slice(0, 5)) {
        lines.push(`  - [${bet.source}] ${bet.topic}: bonus=+${bet.explorationBonus} fit=${bet.fitScore} — ${bet.headline}`);
      }
    }
    lines.push(`Trending (${data.trending?.isFresh ? 'fresh' : 'stale'}): ${(data.trending?.items || []).slice(0, 6).map((t: any) => t.headline).join(' | ') || 'none'}`);
    return lines.join('\n');
  }

  if (displayKind === 'learn') {
    const board = data.engagementTopicBoard || {};
    const lines = [
      `Learning summary (maturePosts=${board.maturePostCount ?? 0}, baseline=${board.baselineAvgLikes ?? 0} likes / ${board.baselineAvgRetweets ?? 0} RTs, trackedRows=${data.trackedPerformanceRows ?? 0})`,
    ];
    if (data.writingGuide) {
      lines.push(`Writing guide: ${data.writingGuide.source} (${data.writingGuide.essayCount} essays from ${data.writingGuide.siteUrl})`);
    }
    for (const winner of (board.provenWinners || []).slice(0, 5)) {
      lines.push(`  [WIN] ${winner.topic}: ${winner.avgLikes} likes, ${winner.avgRetweets} RTs (${winner.sampleCount} posts, prior=${winner.banditPrior})`);
    }
    for (const bet of (board.explorationBets || []).slice(0, 4)) {
      lines.push(`  [EXPLORE] ${bet.topic} (${bet.source}): bonus=+${bet.explorationBonus} — ${bet.headline}`);
    }
    for (const drag of (board.underperformers || []).slice(0, 4)) {
      lines.push(`  [LAG] ${drag.topic}: ${drag.avgLikes} likes, ${drag.avgRetweets} RTs, ratioed=${drag.ratioedCount}/${drag.sampleCount}`);
    }
    return lines.join('\n');
  }

  if (displayKind === 'soul.guide') {
    const guide = data.writingGuide;
    if (!guide) return 'Writing guide: none configured for this agent.';
    const sig = guide.styleSignature || {};
    const lines = [
      `Writing guide (${guide.source}, essays=${guide.essayCount}, url=${guide.siteUrl})`,
      `Cadence: ~${sig.avgSentenceWords ?? '?'} words/sentence, ${sig.lowercaseLeadPct ?? 0}% lowercase openings, ~${sig.directQuestionRate ?? 0}% questions`,
      'Recent essays:',
      ...(guide.essays || []).slice(0, 5).map((essay: any) => `  - ${essay.title} (${essay.url})`),
      'Craft principles:',
      ...(guide.craftPrinciples || []).slice(0, 4).map((line: string) => `  - ${line}`),
    ];
    return lines.join('\n');
  }

  if (displayKind === 'check') {
    const lines = [
      `Verdict: ${String(data.verdict || '').toUpperCase()} (${data.characterCount ?? 0} chars)`,
    ];
    if (data.qualitySignals) {
      const qs = data.qualitySignals;
      lines.push(`Quality: voice=${qs.voiceScore ?? '?'} slop=${qs.slopScore ?? '?'} virality=${qs.viralityUpside ?? '?'}${qs.topicSignal ? ` topic=${qs.topicSignal.topic}(prior=${qs.topicSignal.prior})` : ''}`);
    }
    for (const b of data.blockers || []) lines.push(`  [BLOCK:${b.code}] ${b.message}`);
    for (const w of data.warnings || []) lines.push(`  [WARN:${w.code}] ${w.message}`);
    return lines.join('\n');
  }

  if (displayKind === 'directives.list') {
    const items = Array.isArray(data.directives) ? data.directives : [];
    return [
      `Directives (active=${data.activeCount ?? 0}, retired=${data.retiredCount ?? 0}, superseded=${data.supersededCount ?? 0}, legacyRaw=${data.legacyRawCount ?? 0}):`,
      ...items.map((rule: any) => {
        const warns = Array.isArray(rule.temporalWarnings) && rule.temporalWarnings.length > 0
          ? ` [WARN:${rule.temporalWarnings.map((w: any) => w.code).join(',')}]`
          : '';
        return `  [${rule.id}] status=${rule.status} scope=${rule.scope}${warns} :: ${rule.rawDirective || rule.normalizedRule}`;
      }),
    ].join('\n');
  }

  if (displayKind === 'directives.retire') {
    const retired = Array.isArray(data.retired) ? data.retired : [];
    const remaining = Array.isArray(data.remainingActive) ? data.remainingActive : [];
    return [
      `Retired ${retired.length} directive(s); remainingActive=${remaining.length}; legacyPurged=${data.legacyPurged ? 'yes' : 'no'}`,
      ...retired.map((rule: any) => `  - [${rule.id}] ${rule.rawDirective || rule.normalizedRule}`),
    ].join('\n');
  }

  if (displayKind === 'rules.audit') {
    const restrictions = Array.isArray(data.ownerRestrictions) ? data.ownerRestrictions : [];
    const preferences = Array.isArray(data.stylePreferences) ? data.stylePreferences : [];
    const warnings = Array.isArray(data.stalenessWarnings) ? data.stalenessWarnings : [];
    const dir = data.directivesSummary || {};
    const steer = data.editorialSteering || {};
    const audit = data.soulParseAudit || {};
    const lines = [
      `Rules Audit for @${data.handle || 'geoffwoo'} (identity=${String(data.authorIdentityFingerprint || '').slice(0, 12)})`,
      `SOUL bytes: core=${data.coreSoulBytes ?? '?'} raw=${data.rawSoulBytes ?? '?'} learnedAppendix=${data.hasLearnedAppendix ? 'yes' : 'no'} ignoredSections=${(audit.ignoredSections || []).length} unheadedBlocks=${(audit.unheadedLabelBlocks || []).length}`,
      `Directives: active=${dir.activeCount ?? 0} retired=${dir.retiredCount ?? 0} legacyRaw=${dir.legacyRawCount ?? 0} injected=${dir.injectedIntoPromptCount ?? 0}`,
      `Steering: selected=${steer.selectedCount ?? 0}/${steer.activeCount ?? 0} (chars=${steer.charCount ?? 0}/${steer.maxChars ?? '?'})`,
      `Compiled restrictions (${restrictions.length}):`,
      ...restrictions.map((r: any) => `  - [${r.id}] ${r.text}`),
      `Compiled stylePreferences (${preferences.length}):`,
      ...preferences.map((p: any) => `  - [${p.id}] ${String(p.text || '').replace(/\s+/g, ' ').slice(0, 160)}`),
      `Staleness warnings (${warnings.length}):`,
      ...warnings.map((w: any) => `  - [${w.store}:${w.id}:${w.code}] ${w.message}`),
    ];
    if (data.editorialContextError) {
      lines.push(`EDITORIAL CONTEXT ERROR: ${data.editorialContextError}`);
    }
    if (data.activeJob) {
      lines.push(`Active job: ${data.activeJob.id} status=${data.activeJob.status} stage=${data.activeJob.stage} matchesAuthorIdentity=${data.activeJob.matchesCurrentAuthorIdentity}`);
    }
    return lines.join('\n');
  }

  if (displayKind === 'queue.list') {
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length === 0) return `Queue (${data.status || 'feed'}): empty`;
    return [
      `Queue (${data.status || 'feed'}, ${items.length} shown):`,
      ...items.map((item: any) => `  [${item.id}] status=${item.status} topic=${item.topic || 'none'} :: ${String(item.content || '').replace(/\s+/g, ' ')}`),
    ].join('\n');
  }

  if (displayKind === 'queue.post' && data.dryRun) {
    return [
      `DRY RUN ONLY (not posted to X) — preflight=${String(data.preflight?.verdict || '').toUpperCase()}`,
      ...(data.confirmDigest ? [`Confirm digest: ${data.confirmDigest}`] : []),
      `Content: ${data.content}`,
      ...(data.preflight?.blockers || []).map((b: any) => `  [BLOCK:${b.code}] ${b.message}`),
      ...(data.preflight?.warnings || []).map((w: any) => `  [WARN:${w.code}] ${w.message}`),
      String(data.nextStep || 'Re-run with --confirm-post to publish live to X.'),
    ].join('\n');
  }

  return JSON.stringify(result, null, 2);
}

export interface RunClawfableCliDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  cwd?: string;
  executeLocal?: (action: string, params: Record<string, unknown>) => Promise<unknown>;
  stdout?: (text: string) => void;
}

export async function runClawfableCli(
  argv: string[],
  deps: RunClawfableCliDeps = {},
): Promise<{ exitCode: number; output: string; result?: unknown }> {
  const env = deps.env || process.env;
  const cwd = deps.cwd || process.cwd();
  const stdout = deps.stdout || ((line: string) => console.log(line));
  const parsed = parseCliArgs(argv, cwd);

  if (parsed.displayKind === 'help' || !parsed.action) {
    const help = getCliHelpText();
    stdout(help);
    return { exitCode: 0, output: help };
  }

  if (parsed.globals.envFile) {
    loadEnvFileIntoProcess(parsed.globals.envFile, env, cwd);
  } else if (
    !deps.executeLocal
    && !env.KV_REST_API_URL
    && !env.CLAWFABLE_OPERATOR_TOKEN
    && !env.CRON_SECRET
  ) {
    const defaultEnvPath = path.resolve(cwd, '.env.local');
    if (existsSync(defaultEnvPath)) {
      loadEnvFileIntoProcess(defaultEnvPath, env, cwd);
    }
  }

  const transport = resolveCliTransport(parsed.globals, env);
  let result: unknown;

  if (transport.mode === 'remote') {
    const fetchFn = deps.fetchImpl || fetch;
    const response = await fetchFn(`${transport.baseUrl}/api/internal/operator`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${transport.token}`,
      },
      body: JSON.stringify({ action: parsed.action, params: parsed.params }),
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof payload.code === 'string' ? ` [${payload.code}]` : '';
      const message = typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
      throw new Error(`Remote operator error (${response.status})${code}: ${message}`);
    }
    result = payload.result;
  } else if (deps.executeLocal) {
    result = await deps.executeLocal(parsed.action, parsed.params);
  } else {
    const [{ withRequestReadCache, resetReadCache }, { executeOperatorAction }] = await Promise.all([
      import('../lib/kv-storage'),
      import('../lib/operator-driver'),
    ]);
    result = await withRequestReadCache(async () => {
      resetReadCache();
      return executeOperatorAction(parsed.action!, parsed.params);
    });
  }

  const output = formatOperatorOutput(parsed.displayKind || parsed.action, result, parsed.globals.json);
  stdout(output);

  const strictBlocked = (
    parsed.globals.strict
    && parsed.action === 'check'
    && result
    && typeof result === 'object'
    && (result as Record<string, unknown>).verdict === 'block'
  );

  return {
    exitCode: strictBlocked ? 2 : 0,
    output,
    result,
  };
}

async function main() {
  const outcome = await runClawfableCli(process.argv.slice(2));
  if (outcome.exitCode !== 0) {
    process.exitCode = outcome.exitCode;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath && import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
