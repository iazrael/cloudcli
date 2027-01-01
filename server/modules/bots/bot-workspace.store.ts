import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type {
  BotConsolidationFact,
  BotConsolidationPlan,
  BotConsolidationTrigger,
  BotDreamProposal,
  BotDreamProposalSummary,
  BotDreamState,
  BotKnowledgeNoteDetail,
  BotKnowledgeNoteSummary,
  BotWorkingState,
  PatchBotWorkingStateInput,
  PersistedConsolidationCursor,
  PersistedPendingConsolidation,
} from '@/shared/types.js';
import { atomicWriteUtf8 } from '@/shared/index.js';
import { getErrorCode, extractFirstMarkdownHeading, isExistingDirectory, isValidKnowledgeNoteSlug, normalizeMemoryFactBody } from '@/shared/utils.js';

const PERSONA_START_MARKER = '<!-- cloudcli-bot:persona:start -->';
const PERSONA_END_MARKER = '<!-- cloudcli-bot:persona:end -->';
const PERSONA_EMPTY_PLACEHOLDER = '<!-- Persona not configured yet. Chat with this Bot to generate one, or edit here directly. -->';
const STATE_EMPTY_PLACEHOLDER = '<!-- none -->';

const BOT_DIR_NAME = '.bot';
const AGENTS_FILENAME = 'AGENTS.md';
const MEMORY_FILENAME = 'MEMORY.md';
const STATE_FILENAME = 'STATE.md';
const LEDGER_FILENAME = 'ledger.jsonl';
const CONSOLIDATION_CURSORS_FILENAME = 'consolidation-cursors.json';
const EPISODES_DIR_NAME = 'episodes';
const KNOWLEDGE_DIR_NAME = 'knowledge';
const MEMORY_ARCHIVE_FILENAME = 'memory-archive.md';
const DREAM_STATE_FILENAME = 'dream-state.json';
const DREAM_PROPOSAL_FILENAME = 'dream-proposal.json';
const DREAM_BACKUPS_DIR_NAME = 'dream-backups';
const MAX_DREAM_BACKUPS = 5;
const MEMORY_ARCHIVE_HINT_LINE = '> 更早的长期记忆已自动归档至 .bot/knowledge/memory-archive.md，对话时按语义自动召回。';
const MEMORY_RECORD_TAG_REGEX = /\s*<!--\s*mem:([^\s>]+)\s*-->\s*$/;

const VALID_PENDING_FACT_CATEGORIES: readonly string[] = ['observation', 'experience', 'decision', 'preference'];
/** Widest epoch value `Date` can represent (±8,640,000,000,000,000 ms). */
const MAX_ABS_EPOCH_MS = 8_640_000_000_000_000;

/**
 * Resolves the absolute path to a Bot workspace's `.bot/AGENTS.md`.
 * Consumed by `bots.service.ts` and tests.
 */
export function getBotAgentsFilePath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, AGENTS_FILENAME);
}

/**
 * Resolves the absolute path to a Bot workspace's `.bot/MEMORY.md`.
 * Consumed by `bots.service.ts` and tests.
 */
export function getBotMemoryFilePath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, MEMORY_FILENAME);
}

function getLegacyRootAgentsFilePath(projectPath: string): string {
  return path.join(projectPath, AGENTS_FILENAME);
}

function getLegacyRootMemoryFilePath(projectPath: string): string {
  return path.join(projectPath, MEMORY_FILENAME);
}

function isLegacyCloudCliMemoryFile(raw: string): boolean {
  return raw.includes('<!-- mem:')
    || (/^# Memory — /m.test(raw) && raw.includes('> Core long-term memory:'));
}

/**
 * Strips CloudCLI's managed persona marker block and default shell header lines
 * from a legacy root `AGENTS.md`, preserving any user-authored project rules untouched.
 */
function stripLegacyManagedAgentsBlock(raw: string): string {
  const startIdx = raw.indexOf(PERSONA_START_MARKER);
  if (startIdx === -1) {
    return raw;
  }
  const endIdx = raw.indexOf(PERSONA_END_MARKER, startIdx + PERSONA_START_MARKER.length);
  if (endIdx === -1) {
    return raw;
  }

  let withoutBlock = `${raw.slice(0, startIdx)}${raw.slice(endIdx + PERSONA_END_MARKER.length)}`;
  const lineBreak = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = withoutBlock.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    if (/^# [^\r\n]+ — Persona & Operating Rules$/.test(trimmed)) {
      return false;
    }
    if (trimmed === '> Managed by CloudCLI Bot. You can refine this via chat proposals or edit this file directly.') {
      return false;
    }
    return true;
  });

  // Collapse runs of 3+ blank lines introduced by block removal while keeping user spacing.
  withoutBlock = lines.join(lineBreak).replace(/(\r?\n){3,}/g, `${lineBreak}${lineBreak}`).trim();
  return withoutBlock ? `${withoutBlock}${lineBreak}` : '';
}

/**
 * Idempotently migrates legacy root `AGENTS.md` (managed persona block only) and
 * `MEMORY.md` into `<projectPath>/.bot/`. Root files are only modified or removed
 * after the `.bot/` copy is atomically fsynced and verified; non-Bot root files
 * are never deleted or modified.
 */
function migrateLegacyRootBotFiles(projectPath: string, botName: string): void {
  const botDirStat = fs.lstatSync(path.join(projectPath, BOT_DIR_NAME), { throwIfNoEntry: false });
  if (botDirStat?.isSymbolicLink()) {
    console.warn('[BotWorkspaceStore] Skipping legacy root file migration because .bot is a symlink:', {
      projectPath,
    });
    return;
  }

  const botMemoryPath = getBotMemoryFilePath(projectPath);
  const legacyMemoryPath = getLegacyRootMemoryFilePath(projectPath);
  if (!fs.existsSync(botMemoryPath)) {
    const legacyMemStat = fs.lstatSync(legacyMemoryPath, { throwIfNoEntry: false });
    if (legacyMemStat?.isFile() && !legacyMemStat.isSymbolicLink()) {
      try {
        const raw = fs.readFileSync(legacyMemoryPath, 'utf8');
        const sourceSha = computeUtf8Sha256(raw);
        atomicWriteUtf8(botMemoryPath, raw);
        const copiedSha = computeUtf8Sha256(fs.readFileSync(botMemoryPath, 'utf8'));
        if (copiedSha !== sourceSha) {
          throw new Error('Migrated .bot/MEMORY.md SHA-256 mismatch');
        }
        if (isLegacyCloudCliMemoryFile(raw)) {
          fs.unlinkSync(legacyMemoryPath);
        } else {
          console.info('[BotWorkspaceStore] Copied root MEMORY.md to .bot/MEMORY.md without deleting root file (no CloudCLI marker found):', {
            projectPath,
          });
        }
      } catch (error) {
        console.warn('[BotWorkspaceStore] Failed to migrate root MEMORY.md; leaving root file intact:', {
          projectPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const botAgentsPath = getBotAgentsFilePath(projectPath);
  const legacyAgentsPath = getLegacyRootAgentsFilePath(projectPath);
  if (!fs.existsSync(botAgentsPath)) {
    const legacyAgentsStat = fs.lstatSync(legacyAgentsPath, { throwIfNoEntry: false });
    if (legacyAgentsStat?.isFile() && !legacyAgentsStat.isSymbolicLink()) {
      try {
        const raw = fs.readFileSync(legacyAgentsPath, 'utf8');
        const block = extractPersonaBlock(raw);
        if (block.found) {
          const nextBotAgents = buildInitialAgentsContent(botName, block.value);
          atomicWriteUtf8(botAgentsPath, nextBotAgents);
          if (!fs.existsSync(botAgentsPath) || computeUtf8Sha256(fs.readFileSync(botAgentsPath, 'utf8')) !== computeUtf8Sha256(nextBotAgents)) {
            throw new Error('Migrated .bot/AGENTS.md verification failed');
          }
          const remaining = stripLegacyManagedAgentsBlock(raw);
          if (remaining.trim()) {
            atomicWriteUtf8(legacyAgentsPath, remaining);
          } else {
            fs.unlinkSync(legacyAgentsPath);
          }
        }
      } catch (error) {
        console.warn('[BotWorkspaceStore] Failed to migrate root AGENTS.md persona block; leaving root file intact:', {
          projectPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

/**
 * Resolves the absolute path to a Bot workspace's `.bot/STATE.md`.
 * Consumed by `bots.service.ts` and tests.
 */
export function getBotStateFilePath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, STATE_FILENAME);
}

/**
 * Resolves the absolute path to a Bot workspace's `.bot/ledger.jsonl` — the sole
 * append-only structured memory event ledger for this workspace.
 * Consumed by `bot-ledger.store.ts` and tests.
 */
export function getBotLedgerPath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, LEDGER_FILENAME);
}

/**
 * Resolves the directory path for a Bot's daily mid-term episode logs (`.bot/episodes`).
 * Consumed by `bot-workspace.store.ts`, `bot-auto-consolidator.service.ts`, and tests.
 */
export function getBotEpisodesDirPath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, EPISODES_DIR_NAME);
}

/**
 * Formats a Date into the local calendar `YYYY-MM-DD` key used for daily episode files.
 * Consumed by `bot-workspace.store.ts` and `bot-auto-consolidator.service.ts`.
 */
export function formatEpisodeDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Accepts only a real calendar date written as `YYYY-MM-DD`. `dateKey` becomes part of an episode
 * file path, so anything else (path fragments, `2026-02-30`, `2026-13-01`) must be refused
 * before it reaches the filesystem. Consumed by the checkpoint parser and `appendEpisodeEntry`.
 */
function isRealEpisodeDateKey(dateKey: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(year, month - 1, day);
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day;
}

/**
 * Resolves the daily episode Markdown path `<projectPath>/.bot/episodes/YYYY-MM-DD.md`.
 * Consumed by `bot-workspace.store.ts` and tests.
 */
export function getBotEpisodeFilePath(projectPath: string, dateKey: string): string {
  return path.join(getBotEpisodesDirPath(projectPath), `${dateKey}.md`);
}

function getBotConsolidationCursorsPath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, CONSOLIDATION_CURSORS_FILENAME);
}

function getBotMemoryArchiveFilePath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, KNOWLEDGE_DIR_NAME, MEMORY_ARCHIVE_FILENAME);
}

function getKnowledgeDirPath(projectPath: string): string {
  return checkedDreamPath(projectPath, BOT_DIR_NAME, KNOWLEDGE_DIR_NAME);
}

function getBotDreamStateFilePath(projectPath: string): string {
  return checkedDreamPath(projectPath, BOT_DIR_NAME, DREAM_STATE_FILENAME);
}

function getBotDreamProposalFilePath(projectPath: string): string {
  return checkedDreamPath(projectPath, BOT_DIR_NAME, DREAM_PROPOSAL_FILENAME);
}

function getBotDreamBackupsDirPath(projectPath: string): string {
  return checkedDreamPath(projectPath, BOT_DIR_NAME, DREAM_BACKUPS_DIR_NAME);
}

// lstat each component before using a Dream path, including dangling links.
function checkedDreamPath(projectPath: string, ...parts: string[]): string {
  let current = projectPath;
  for (const part of parts) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing symbolic link in Bot memory path: ' + current);
    }
  }
  return current;
}

function buildInitialMemoryArchiveContent(botName: string): string {
  const safeName = botName.trim() || 'Bot';
  return [
    `# Archived Core Memory — ${safeName}`,
    '',
    '> Automatically archived from `MEMORY.md` when core memory exceeds its active budget. Entries remain active in recall.',
    '',
    '## 用户偏好与习惯',
    '',
    '## 关键决策与原则',
    '',
  ].join('\n');
}

type GitExcludeTarget = {
  excludePath: string;
  entry: string;
  acceptedExistingEntries: ReadonlySet<string>;
};

/**
 * Escapes Git ignore / fnmatch pattern metacharacters inside a repository-relative
 * path so directory names containing `[id]`, `*`, `?`, `\`, leading `#`/`!`, or
 * trailing spaces match literally in `.git/info/exclude`.
 */
function escapeGitIgnorePath(repoRelativePath: string): string {
  return repoRelativePath
    .split('/')
    .map((segment, index) => {
      let escaped = segment.replace(/[\\*?[\]]/g, '\\$&');
      if (index === 0 && (escaped.startsWith('#') || escaped.startsWith('!'))) {
        escaped = `\\${escaped}`;
      }
      if (escaped.endsWith(' ')) {
        escaped = escaped.replace(/ +$/, (spaces) => spaces.replace(/ /g, '\\ '));
      }
      return escaped;
    })
    .join('/');
}

/**
 * Walks upward from `projectPath` to locate the enclosing Git repository or linked
 * worktree root so Bot workspaces bound to subdirectories still write `.bot/` into
 * `<common-git-dir>/info/exclude` using a repo-relative anchored literal pattern.
 */
function resolveGitExcludeTarget(projectPath: string): GitExcludeTarget | null {
  const startDir = path.resolve(projectPath);
  let current = startDir;

  while (true) {
    const dotGitPath = path.join(current, '.git');
    let stat: fs.Stats | undefined;
    try {
      // Missing .git is normal when traversing workspaces; avoid throwing once per ancestor.
      stat = fs.statSync(dotGitPath, { throwIfNoEntry: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.warn('[BotWorkspaceStore] Failed to stat .git while locating exclude file:', {
          projectPath,
          dotGitPath,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }

    if (stat) {
      let excludePath: string | null = null;
      if (stat.isDirectory()) {
        excludePath = path.join(dotGitPath, 'info', 'exclude');
      } else if (stat.isFile()) {
        try {
          const content = fs.readFileSync(dotGitPath, 'utf8');
          const match = content.match(/^gitdir:\s*(.+)$/m);
          if (match?.[1]) {
            const gitDir = path.resolve(current, match[1].trim());
            const commondirFile = path.join(gitDir, 'commondir');
            if (fs.existsSync(commondirFile)) {
              const commonRel = fs.readFileSync(commondirFile, 'utf8').trim();
              excludePath = commonRel
                ? path.resolve(gitDir, commonRel, 'info', 'exclude')
                : path.join(gitDir, 'info', 'exclude');
            } else {
              excludePath = path.join(gitDir, 'info', 'exclude');
            }
          }
        } catch (error) {
          console.warn('[BotWorkspaceStore] Failed to read .git file while locating exclude file:', {
            projectPath,
            dotGitPath,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      }

      if (!excludePath) {
        return null;
      }

      const rel = path.relative(current, startDir).split(path.sep).join('/');
      if (!rel) {
        return {
          excludePath,
          entry: '.bot/',
          acceptedExistingEntries: new Set(['.bot/', '.bot', '/.bot/', '/.bot']),
        };
      }
      const escapedRel = escapeGitIgnorePath(rel);
      const anchored = `/${escapedRel}/.bot/`;
      return {
        excludePath,
        entry: anchored,
        acceptedExistingEntries: new Set([
          anchored,
          `${escapedRel}/.bot/`,
          `/${escapedRel}/.bot`,
          `${escapedRel}/.bot`,
          '.bot/',
          '.bot',
        ]),
      };
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Idempotently appends `.bot/` (or `/<subdir>/.bot/` when bound to a repository subdirectory)
 * to the enclosing Git repo's `.git/info/exclude` (supporting regular repos and linked worktrees)
 * so Bot metadata and ledgers never pollute `git status`.
 * Consumed by `bot-workspace.store.ts` and `bot-ledger.store.ts`.
 */
export function ensureGitExcludeForBotDir(projectPath: string): void {
  const target = resolveGitExcludeTarget(projectPath);
  if (!target) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(target.excludePath), { recursive: true });
    const existing = fs.existsSync(target.excludePath) ? fs.readFileSync(target.excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (lines.some((line) => target.acceptedExistingEntries.has(line))) {
      return;
    }
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(target.excludePath, `${prefix}${target.entry}\n`, 'utf8');
  } catch (error) {
    console.warn('[BotWorkspaceStore] Could not update .git/info/exclude for .bot/:', {
      projectPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function formatPersonaBlock(soulPrompt: string): string {
  const trimmed = soulPrompt.trim();
  const body = trimmed || PERSONA_EMPTY_PLACEHOLDER;
  return `${PERSONA_START_MARKER}\n${body}\n${PERSONA_END_MARKER}`;
}

function buildInitialAgentsContent(botName: string, soulPrompt: string): string {
  return [
    `# ${botName} — Persona & Operating Rules`,
    '',
    '> Managed by CloudCLI Bot. You can refine this via chat proposals or edit this file directly.',
    '',
    formatPersonaBlock(soulPrompt),
    '',
  ].join('\n');
}

function buildInitialMemoryContent(botName: string): string {
  return [
    `# Memory — ${botName}`,
    '',
    '> Core long-term memory: stable user preferences, key environment details, and durable decisions.',
    '',
    '## Preferences & Principles',
    '',
    '## Decisions & Knowledge',
    '',
  ].join('\n');
}

function formatWorkingStateMarkdown(botName: string, state: BotWorkingState): string {
  const goalsSection = state.activeGoals.length > 0
    ? state.activeGoals.map((goal) => `- [ ] ${goal.replace(/\r?\n+/g, ' ').trim()}`).join('\n')
    : STATE_EMPTY_PLACEHOLDER;
  const blockersSection = state.blockers.length > 0
    ? state.blockers.map((blocker) => `- ${blocker.replace(/\r?\n+/g, ' ').trim()}`).join('\n')
    : STATE_EMPTY_PLACEHOLDER;
  const wakeupSection = state.nextWakeupNote.trim() || STATE_EMPTY_PLACEHOLDER;

  return [
    '<!-- AUTO-GENERATED by CloudCLI from auth.db (bot_agenda_items). Do NOT edit manually; edits will be overwritten. -->',
    `# Workbench State — ${botName}`,
    '',
    '> Read-only snapshot exported from auth.db. Edit goals via the workbench UI or bot_agenda tool.',
    '',
    '## Active Goals',
    goalsSection,
    '',
    '## Blockers',
    blockersSection,
    '',
    '## Next Wakeup Note',
    wakeupSection,
    '',
  ].join('\n');
}

function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Validates the nested `plan` of a pending checkpoint and rebuilds it from its known fields.
 * Everything the consolidator dereferences during replay is checked here: a malformed field would
 * otherwise make every recovery attempt throw while the checkpoint stays on disk. Harmless
 * deviations the consolidator already tolerates (`null` for an optional field) are normalized
 * instead of rejected, so a usable checkpoint is never discarded.
 */
function parsePersistedPendingPlan(raw: unknown): { plan?: BotConsolidationPlan; rejection?: string } {
  if (!isPlainRecord(raw)) {
    return { rejection: 'plan is not an object' };
  }
  if (typeof raw.episodeSummary !== 'string') {
    return { rejection: 'plan.episodeSummary is not a string' };
  }

  let episodeBullets: string[] | undefined;
  if (raw.episodeBullets !== undefined && raw.episodeBullets !== null) {
    if (!isStringArray(raw.episodeBullets)) {
      return { rejection: 'plan.episodeBullets is not a string array' };
    }
    episodeBullets = [...raw.episodeBullets];
  }

  let statePatch: PatchBotWorkingStateInput | undefined;
  if (raw.statePatch !== undefined && raw.statePatch !== null) {
    const patch = raw.statePatch;
    if (!isPlainRecord(patch)) {
      return { rejection: 'plan.statePatch is not an object' };
    }
    if (patch.activeGoals !== undefined && patch.activeGoals !== null && !isStringArray(patch.activeGoals)) {
      return { rejection: 'plan.statePatch.activeGoals is not a string array' };
    }
    if (patch.blockers !== undefined && patch.blockers !== null && !isStringArray(patch.blockers)) {
      return { rejection: 'plan.statePatch.blockers is not a string array' };
    }
    if (patch.nextWakeupNote !== undefined && patch.nextWakeupNote !== null && typeof patch.nextWakeupNote !== 'string') {
      return { rejection: 'plan.statePatch.nextWakeupNote is not a string' };
    }
    const candidate: PatchBotWorkingStateInput = {
      ...(isStringArray(patch.activeGoals) ? { activeGoals: [...patch.activeGoals] } : {}),
      ...(isStringArray(patch.blockers) ? { blockers: [...patch.blockers] } : {}),
      ...(typeof patch.nextWakeupNote === 'string' ? { nextWakeupNote: patch.nextWakeupNote } : {}),
    };
    statePatch = Object.keys(candidate).length > 0 ? candidate : undefined;
  }

  let durableFacts: BotConsolidationFact[] | undefined;
  if (raw.durableFacts !== undefined && raw.durableFacts !== null) {
    if (!Array.isArray(raw.durableFacts)) {
      return { rejection: 'plan.durableFacts is not an array' };
    }
    durableFacts = [];
    for (const [index, item] of raw.durableFacts.entries()) {
      if (!isPlainRecord(item) || typeof item.content !== 'string') {
        return { rejection: `plan.durableFacts[${index}].content is not a string` };
      }
      if (typeof item.category !== 'string' || !VALID_PENDING_FACT_CATEGORIES.includes(item.category)) {
        return { rejection: `plan.durableFacts[${index}].category is not a known memory category` };
      }
      const fact: BotConsolidationFact = { content: item.content, category: item.category as BotConsolidationFact['category'] };
      const importance = item.importance;
      if (importance !== undefined && importance !== null) {
        if (typeof importance !== 'number' || !Number.isInteger(importance) || importance < 1 || importance > 5) {
          return { rejection: `plan.durableFacts[${index}].importance is not an integer 1..5` };
        }
        fact.importance = importance;
      }
      const tags = item.tags;
      if (tags !== undefined && tags !== null) {
        if (!isStringArray(tags)) {
          return { rejection: `plan.durableFacts[${index}].tags is not a string array` };
        }
        fact.tags = [...tags];
      }
      const supersedesRecordId = item.supersedesRecordId;
      if (supersedesRecordId !== undefined && supersedesRecordId !== null) {
        if (
          typeof supersedesRecordId !== 'string'
          || !supersedesRecordId.trim()
          || supersedesRecordId.trim().length > 200
        ) {
          return { rejection: `plan.durableFacts[${index}].supersedesRecordId is not a valid recordId` };
        }
        fact.supersedesRecordId = supersedesRecordId.trim();
      }
      durableFacts.push(fact);
    }
  }

  let invalidatedRecordIds: string[] | undefined;
  if (raw.invalidatedRecordIds !== undefined && raw.invalidatedRecordIds !== null) {
    if (!isStringArray(raw.invalidatedRecordIds)) {
      return { rejection: 'plan.invalidatedRecordIds is not a string array' };
    }
    const cleanedIds: string[] = [];
    const seenIds = new Set<string>();
    for (const [index, rawId] of raw.invalidatedRecordIds.entries()) {
      const trimmed = rawId.trim();
      if (!trimmed || trimmed.length > 200) {
        return { rejection: `plan.invalidatedRecordIds[${index}] is not a valid recordId` };
      }
      if (!seenIds.has(trimmed)) {
        seenIds.add(trimmed);
        cleanedIds.push(trimmed);
      }
    }
    if (cleanedIds.length > 0) {
      invalidatedRecordIds = cleanedIds;
    }
  }

  const hasContent = Boolean(
    raw.episodeSummary.trim()
    || statePatch
    || (durableFacts && durableFacts.length > 0)
    || (invalidatedRecordIds && invalidatedRecordIds.length > 0),
  );
  if (!hasContent) {
    return { rejection: 'plan has no episodeSummary, statePatch, durableFacts, or invalidatedRecordIds' };
  }

  return {
    plan: {
      episodeSummary: raw.episodeSummary,
      ...(episodeBullets ? { episodeBullets } : {}),
      ...(statePatch ? { statePatch } : {}),
      ...(durableFacts ? { durableFacts } : {}),
      ...(invalidatedRecordIds ? { invalidatedRecordIds } : {}),
    },
  };
}

/**
 * Strictly validates one pending-consolidation checkpoint read back from disk. Returns either the
 * normalized `pending` or a `rejection` reason; the caller keeps the cursor position either way
 * and logs the rejection.
 */
function parsePersistedPendingConsolidation(raw: unknown): {
  pending?: PersistedPendingConsolidation;
  rejection?: string;
} {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isPlainRecord(raw)) {
    return { rejection: 'checkpoint is not an object' };
  }
  if (typeof raw.baseOpKey !== 'string' || !raw.baseOpKey.trim()) {
    return { rejection: 'baseOpKey is missing' };
  }
  if (typeof raw.dateKey !== 'string' || !isRealEpisodeDateKey(raw.dateKey)) {
    return { rejection: 'dateKey is not a real YYYY-MM-DD date' };
  }
  if (
    typeof raw.timestampMs !== 'number'
    || !Number.isInteger(raw.timestampMs)
    || Math.abs(raw.timestampMs) > MAX_ABS_EPOCH_MS
  ) {
    return { rejection: 'timestampMs is not a valid integer epoch time' };
  }
  if (
    raw.trigger !== 'idle'
    && raw.trigger !== 'clear'
    && raw.trigger !== 'rotation'
    && raw.trigger !== 'compact'
  ) {
    return { rejection: 'trigger is not a known consolidation trigger' };
  }

  const parsedPlan = parsePersistedPendingPlan(raw.plan);
  if (!parsedPlan.plan) {
    return { rejection: parsedPlan.rejection ?? 'plan is missing' };
  }

  const state = raw.baselineWorkingState;
  if (
    !isPlainRecord(state)
    || !isStringArray(state.activeGoals)
    || !isStringArray(state.blockers)
    || typeof state.nextWakeupNote !== 'string'
  ) {
    return { rejection: 'baselineWorkingState is malformed' };
  }
  const baselineWorkingState: BotWorkingState = {
    activeGoals: [...state.activeGoals],
    blockers: [...state.blockers],
    nextWakeupNote: state.nextWakeupNote,
  };

  return {
    pending: {
      baseOpKey: raw.baseOpKey,
      dateKey: raw.dateKey,
      timestampMs: raw.timestampMs,
      trigger: raw.trigger,
      plan: parsedPlan.plan,
      baselineWorkingState,
    },
  };
}

function parseMemoryBulletLine(rawLine: string): { isBullet: boolean; body: string; recordId: string | null } {
  const trimmed = rawLine.trim();
  if (!/^[-*]\s+/.test(trimmed)) {
    return { isBullet: false, body: '', recordId: null };
  }
  const tagMatch = MEMORY_RECORD_TAG_REGEX.exec(trimmed);
  const recordId = tagMatch?.[1] ?? null;
  const withoutTag = trimmed.replace(MEMORY_RECORD_TAG_REGEX, '');
  const body = stripHtmlComments(withoutTag.replace(/^[-*]\s+/, '')).trim();
  return { isBullet: true, body, recordId };
}

function formatMemoryBullet(cleaned: string, recordId?: string): string {
  return recordId?.trim() ? `- ${cleaned} <!-- mem:${recordId.trim()} -->` : `- ${cleaned}`;
}

function computeUtf8Sha256(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

type ParsedMemoryBullet = {
  lineIndex: number;
  leadingIndent: string;
  bulletMarker: '-' | '*';
  body: string;
  normalizedBody: string;
  recordId: string | null;
  category: 'preference' | 'decision';
};

type ParsedMemoryDocument = {
  sha256: string;
  lines: string[];
  bullets: ParsedMemoryBullet[];
};

function parseMemoryDocumentContent(raw: string): ParsedMemoryDocument {
  const lines = raw.split(/\r?\n/);
  const bullets: ParsedMemoryBullet[] = [];
  let h2Category: 'preference' | 'decision' = 'decision';
  let currentCategory: 'preference' | 'decision' = 'decision';
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex] ?? '';
    const trimmed = rawLine.trim();

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch?.[1]) {
      const fenceToken = fenceMatch[1];
      const fenceChar = fenceToken[0] as '`' | '~';
      if (activeFenceChar === null) {
        activeFenceChar = fenceChar;
        activeFenceLen = fenceToken.length;
        continue;
      }
      if (
        activeFenceChar === fenceChar
        && fenceToken.length >= activeFenceLen
        && new RegExp(`^${fenceChar}{${activeFenceLen},}\\s*$`).test(trimmed)
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
        continue;
      }
    }
    if (activeFenceChar !== null) {
      continue;
    }

    if (/^#\s+/.test(trimmed)) {
      h2Category = 'decision';
      currentCategory = 'decision';
      continue;
    }

    if (/^##\s+/.test(trimmed)) {
      const headingText = trimmed.replace(/^##\s+/, '').trim().toLowerCase();
      h2Category = (
        headingText.includes('preference')
        || headingText.includes('偏好')
        || headingText.includes('习惯')
      )
        ? 'preference'
        : 'decision';
      currentCategory = h2Category;
      continue;
    }

    if (/^###\s+/.test(trimmed)) {
      const headingText = trimmed.replace(/^###\s+/, '').trim().toLowerCase();
      if (
        headingText.includes('preference')
        || headingText.includes('偏好')
        || headingText.includes('习惯')
      ) {
        currentCategory = 'preference';
      } else if (
        headingText.includes('decision')
        || headingText.includes('决策')
      ) {
        currentCategory = 'decision';
      } else {
        currentCategory = h2Category;
      }
      continue;
    }

    // Only top-level bullets (0-1 leading space, no tabs) become standalone ledger facts;
    // indented sub-bullets remain attached to their parent note in MEMORY.md.
    const markerMatch = /^([ ]{0,1})([-*])\s+/.exec(rawLine);
    if (!markerMatch) {
      continue;
    }
    const parsed = parseMemoryBulletLine(rawLine);
    if (!parsed.isBullet || !parsed.body) {
      continue;
    }
    const normalizedBody = normalizeMemoryFactBody(parsed.body);
    if (!normalizedBody) {
      continue;
    }
    bullets.push({
      lineIndex,
      leadingIndent: markerMatch[1] ?? '',
      bulletMarker: markerMatch[2] === '*' ? '*' : '-',
      body: parsed.body,
      normalizedBody,
      recordId: parsed.recordId,
      category: currentCategory,
    });
  }

  return {
    sha256: computeUtf8Sha256(raw),
    lines,
    bullets,
  };
}

function extractPersonaBlock(raw: string): { found: boolean; value: string } {
  const startIdx = raw.indexOf(PERSONA_START_MARKER);
  if (startIdx === -1) {
    return { found: false, value: '' };
  }
  const contentStart = startIdx + PERSONA_START_MARKER.length;
  const endIdx = raw.indexOf(PERSONA_END_MARKER, contentStart);
  if (endIdx === -1) {
    return { found: false, value: '' };
  }
  const inner = raw.slice(contentStart, endIdx);
  return { found: true, value: stripHtmlComments(inner) };
}

/**
 * File-backed Markdown store for a Bot's exclusive workspace (`.bot/AGENTS.md`, `.bot/MEMORY.md`, and read-only `.bot/STATE.md` export).
 *
 * All operations are idempotent and safely no-op when `projectPath` does not exist on disk
 * (e.g. unit tests registering virtual project paths).
 *
 * Consumed by `server/modules/bots/bots.service.ts` and tests.
 */
export const botWorkspaceStore = {
  /** Validate roots before Dream reconciles ledger data or reads workspace content. */
  assertDreamPaths(projectPath: string): void {
    for (const file of [AGENTS_FILENAME, MEMORY_FILENAME, LEDGER_FILENAME, 'index.db', EPISODES_DIR_NAME, DREAM_STATE_FILENAME, DREAM_PROPOSAL_FILENAME, DREAM_BACKUPS_DIR_NAME]) {
      checkedDreamPath(projectPath, BOT_DIR_NAME, file);
    }
    checkedDreamPath(projectPath, BOT_DIR_NAME, KNOWLEDGE_DIR_NAME, MEMORY_ARCHIVE_FILENAME);
  },

  /** Reject a create if a file already exists, even if it was absent from the readable note list. */
  assertNewDreamNote(projectPath: string, slug: string): void {
    if (!isValidKnowledgeNoteSlug(slug)) throw new Error('Invalid topic name');
    const target = checkedDreamPath(projectPath, BOT_DIR_NAME, KNOWLEDGE_DIR_NAME, slug + '.md');
    if (fs.existsSync(target)) throw new Error('Topic already exists: ' + slug);
  },

  /**
   * Idempotently migrates legacy root `MEMORY.md` and `AGENTS.md` persona block
   * into `<projectPath>/.bot/` without overwriting existing `.bot/` files.
   * Consumers: `bot-workspace.store.ts` and `bot-memory-manager.service.ts`.
   */
  migrateLegacyRootFiles(projectPath: string, botName: string): void {
    migrateLegacyRootBotFiles(projectPath, botName);
  },

  /**
   * Ensures `.bot/AGENTS.md`, `.bot/MEMORY.md`, and `.bot/STATE.md` exist in a Bot's workspace
   * directory, migrating any legacy root files safely without overwriting user project rules.
   */
  initializeWorkspace(input: {
    projectPath: string;
    botName: string;
    soulPrompt: string;
    workingState: BotWorkingState;
  }): boolean {
    if (!isExistingDirectory(input.projectPath)) {
      return false;
    }

    ensureGitExcludeForBotDir(input.projectPath);
    fs.mkdirSync(path.join(input.projectPath, BOT_DIR_NAME, EPISODES_DIR_NAME), { recursive: true });
    fs.mkdirSync(path.join(input.projectPath, BOT_DIR_NAME, KNOWLEDGE_DIR_NAME), { recursive: true });

    migrateLegacyRootBotFiles(input.projectPath, input.botName);

    const agentsPath = getBotAgentsFilePath(input.projectPath);
    if (!fs.existsSync(agentsPath)) {
      atomicWriteUtf8(agentsPath, buildInitialAgentsContent(input.botName, input.soulPrompt));
    } else if (input.soulPrompt.trim()) {
      const existing = fs.readFileSync(agentsPath, 'utf8');
      const block = extractPersonaBlock(existing);
      if (!block.found && !existing.includes(input.soulPrompt.trim())) {
        const separator = existing.endsWith('\n') ? '\n' : '\n\n';
        atomicWriteUtf8(agentsPath, `${existing}${separator}${formatPersonaBlock(input.soulPrompt)}\n`);
      }
    }

    const memoryPath = getBotMemoryFilePath(input.projectPath);
    if (!fs.existsSync(memoryPath)) {
      atomicWriteUtf8(memoryPath, buildInitialMemoryContent(input.botName));
    }

    const statePath = getBotStateFilePath(input.projectPath);
    if (!fs.existsSync(statePath)) {
      atomicWriteUtf8(statePath, formatWorkingStateMarkdown(input.botName, input.workingState));
    }

    return true;
  },

  /**
   * Reads the Bot's persona from `<projectPath>/.bot/AGENTS.md` when present.
   * Returns `null` when the workspace directory or `.bot/AGENTS.md` does not exist.
   */
  readPersona(projectPath: string, maxChars: number): string | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const agentsPath = getBotAgentsFilePath(projectPath);
    if (!fs.existsSync(agentsPath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(agentsPath, 'utf8');
      const extracted = extractPersonaBlock(raw);
      const text = extracted.found ? extracted.value : raw.trim();
      return text.length > maxChars ? text.slice(0, maxChars) : text;
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to read .bot/AGENTS.md:', {
        agentsPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  /**
   * Reads `<projectPath>/.bot/AGENTS.md` first and, when budget remains, read-only appends
   * project root `<projectPath>/AGENTS.md` (with HTML comments stripped).
   * Consumed by `bots-mcp.routes.ts`, `bot-agent-extractor.service.ts`, and `bot-auto-consolidator.service.ts`
   * so neither Bot persona nor project rules are duplicated into `.bot/MEMORY.md`.
   */
  readFullAgentsText(projectPath: string, maxChars = 8000): string | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const parts: string[] = [];
    let usedChars = 0;

    const readCandidate = (filePath: string, label: string): void => {
      if (usedChars >= maxChars) {
        return;
      }
      const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink()) {
        return;
      }
      try {
        const cleaned = stripHtmlComments(fs.readFileSync(filePath, 'utf8')).trim();
        if (!cleaned) {
          return;
        }
        const separatorLen = parts.length > 0 ? 2 : 0;
        const remaining = maxChars - usedChars - separatorLen;
        if (remaining <= 0) {
          return;
        }
        const slice = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned;
        parts.push(slice);
        usedChars += separatorLen + slice.length;
      } catch (error) {
        console.warn(`[BotWorkspace] Cannot read ${label}:`, filePath, error);
      }
    };

    readCandidate(getBotAgentsFilePath(projectPath), '.bot/AGENTS.md');
    readCandidate(getLegacyRootAgentsFilePath(projectPath), 'AGENTS.md');

    return parts.length > 0 ? parts.join('\n\n') : null;
  },

  /**
   * Persists the Bot's persona into `<projectPath>/.bot/AGENTS.md`, never modifying
   * repository root `AGENTS.md`.
   */
  writePersona(projectPath: string, botName: string, soulPrompt: string): boolean {
    if (!isExistingDirectory(projectPath)) {
      return false;
    }

    ensureGitExcludeForBotDir(projectPath);
    const agentsPath = getBotAgentsFilePath(projectPath);
    if (!fs.existsSync(agentsPath)) {
      atomicWriteUtf8(agentsPath, buildInitialAgentsContent(botName, soulPrompt));
      return true;
    }

    const existing = fs.readFileSync(agentsPath, 'utf8');
    const startIdx = existing.indexOf(PERSONA_START_MARKER);
    const endIdx = startIdx >= 0
      ? existing.indexOf(PERSONA_END_MARKER, startIdx + PERSONA_START_MARKER.length)
      : -1;

    if (startIdx >= 0 && endIdx >= 0) {
      const before = existing.slice(0, startIdx);
      const after = existing.slice(endIdx + PERSONA_END_MARKER.length);
      atomicWriteUtf8(agentsPath, `${before}${formatPersonaBlock(soulPrompt)}${after}`);
      return true;
    }

    if (!soulPrompt.trim()) {
      return false;
    }

    const separator = existing.endsWith('\n') ? '\n' : '\n\n';
    atomicWriteUtf8(agentsPath, `${existing}${separator}${formatPersonaBlock(soulPrompt)}\n`);
    return true;
  },

  /**
   * Exports the Bot's short-term workbench state to `<projectPath>/.bot/STATE.md` (one-way read-only snapshot).
   */
  writeWorkingState(projectPath: string, botName: string, state: BotWorkingState): boolean {
    if (!isExistingDirectory(projectPath)) {
      return false;
    }
    ensureGitExcludeForBotDir(projectPath);
    const statePath = getBotStateFilePath(projectPath);
    atomicWriteUtf8(statePath, formatWorkingStateMarkdown(botName, state));
    return true;
  },

  /**
   * Idempotently appends one structured mid-term episode entry into
   * `<projectPath>/.bot/episodes/YYYY-MM-DD.md` keyed by `entry.opId`.
   */
  appendEpisodeEntry(
    projectPath: string,
    botName: string,
    entry: {
      opId: string;
      dateKey?: string;
      timestamp?: Date;
      trigger: BotConsolidationTrigger;
      sessionId: string;
      summary: string;
      bullets?: string[];
    },
  ): boolean {
    if (!isExistingDirectory(projectPath)) {
      return false;
    }
    const summary = entry.summary.trim();
    if (!summary) {
      return false;
    }

    ensureGitExcludeForBotDir(projectPath);
    const timestamp = entry.timestamp ?? new Date();
    const dateKey = entry.dateKey ?? formatEpisodeDateKey(timestamp);
    if (!isRealEpisodeDateKey(dateKey)) {
      // `dateKey` is interpolated into the file path; anything but a plain date could escape `.bot/episodes`.
      console.warn('[BotWorkspaceStore] Rejected episode entry whose dateKey is not a real YYYY-MM-DD date:', {
        projectPath,
        dateKey,
        opId: entry.opId,
      });
      return false;
    }
    const episodePath = getBotEpisodeFilePath(projectPath, dateKey);
    const opMarker = `<!-- op:${entry.opId} -->`;

    const existing = fs.existsSync(episodePath) ? fs.readFileSync(episodePath, 'utf8') : '';
    if (existing.includes(opMarker)) {
      return false;
    }

    const hh = String(timestamp.getHours()).padStart(2, '0');
    const mm = String(timestamp.getMinutes()).padStart(2, '0');
    const triggerLabel = entry.trigger === 'clear'
      ? '上下文清空前整理'
      : entry.trigger === 'rotation'
        ? '定时会话轮转整理'
        : entry.trigger === 'compact'
          ? '上下文压缩后整理'
          : '对话空闲自动整理';
    const bullets = (entry.bullets ?? [])
      .map((item) => item.replace(/\r?\n+/g, ' ').trim())
      .filter(Boolean);

    const blockLines = [
      `## ${hh}:${mm} · ${triggerLabel} (${entry.sessionId})`,
      opMarker,
      '',
      summary.replace(/\r?\n+/g, ' ').trim(),
      ...(bullets.length > 0 ? ['', ...bullets.map((line) => `- ${line}`)] : []),
      '',
    ];

    const header = existing
      ? existing.trimEnd()
      : [
        `# 中期记录 — ${botName} (${dateKey})`,
        '',
        '> 由 CloudCLI 自动整理的近期对话进展与阶段性结论。',
      ].join('\n');

    atomicWriteUtf8(episodePath, `${header}\n\n${blockLines.join('\n')}`);
    return true;
  },

  /**
   * Reads recent mid-term episode summaries from `<projectPath>/.bot/episodes/YYYY-MM-DD.md`
   * within the last `days` calendar days (default 3), newest first.
   */
  readRecentEpisodes(
    projectPath: string,
    options: { days?: number; maxEntries?: number; maxChars?: number; now?: Date } = {},
  ): Array<{ dateKey: string; heading: string; summary: string }> {
    if (!isExistingDirectory(projectPath)) {
      return [];
    }
    const episodesDir = getBotEpisodesDirPath(projectPath);
    if (!fs.existsSync(episodesDir)) {
      return [];
    }

    const days = Math.max(1, options.days ?? 3);
    const maxEntries = Math.max(1, options.maxEntries ?? 6);
    const maxChars = Math.max(80, options.maxChars ?? 900);
    const now = options.now ?? new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    cutoff.setDate(cutoff.getDate() - (days - 1));
    const cutoffKey = formatEpisodeDateKey(cutoff);

    let filenames: string[];
    try {
      filenames = fs.readdirSync(episodesDir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
        .filter((name) => name.slice(0, 10) >= cutoffKey)
        .sort()
        .reverse();
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to list .bot/episodes directory:', {
        episodesDir,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }

    const results: Array<{ dateKey: string; heading: string; summary: string }> = [];
    let usedChars = 0;

    for (const filename of filenames) {
      const dateKey = filename.slice(0, 10);
      let raw = '';
      try {
        raw = fs.readFileSync(path.join(episodesDir, filename), 'utf8');
      } catch (error) {
        console.warn('[BotWorkspaceStore] Failed to read episode file:', {
          episodeFile: path.join(episodesDir, filename),
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      const sections = raw.split(/^##\s+/m).slice(1).reverse();
      for (const section of sections) {
        const lines = section.split(/\r?\n/);
        const heading = (lines[0] ?? '').trim();
        const bodyLines = lines
          .slice(1)
          .map((line) => line.trim())
          .filter((line) => line && !/^<!--[\s\S]*-->$/.test(line));
        if (!heading || bodyLines.length === 0) {
          continue;
        }
        const summary = bodyLines[0].replace(/^[-*]\s+/, '').trim();
        if (!summary) {
          continue;
        }
        if (usedChars + summary.length > maxChars && results.length > 0) {
          return results;
        }
        results.push({ dateKey, heading, summary });
        usedChars += summary.length + dateKey.length + 12;
        if (results.length >= maxEntries || usedChars >= maxChars) {
          return results;
        }
      }
    }

    return results;
  },

  /**
   * Appends or updates durable facts in `<projectPath>/MEMORY.md` with case-insensitive
   * deduplication and optional `<!-- mem:<recordId> -->` identity anchors so ledger
   * invalidations and superseding replacements stay strictly consistent with `MEMORY.md`.
   */
  appendMemoryFacts(
    projectPath: string,
    botName: string,
    facts: Array<{ content: string; category?: string; recordId?: string; supersedesRecordId?: string }>,
  ): number {
    if (!isExistingDirectory(projectPath) || facts.length === 0) {
      return 0;
    }

    ensureGitExcludeForBotDir(projectPath);
    const memoryPath = getBotMemoryFilePath(projectPath);
    let content = fs.existsSync(memoryPath)
      ? fs.readFileSync(memoryPath, 'utf8')
      : buildInitialMemoryContent(botName);

    const supersededIds = new Set(
      facts
        .map((fact) => fact.supersedesRecordId?.trim())
        .filter((id): id is string => Boolean(id)),
    );

    const existingRecordIds = new Set<string>();
    const existingBodiesToLineIdx = new Map<string, number>();
    const docLines = content.split(/\r?\n/);
    let mutatedExistingLines = false;

    const keptLines: string[] = [];
    for (const line of docLines) {
      const parsed = parseMemoryBulletLine(line);
      if (parsed.isBullet && parsed.recordId && supersededIds.has(parsed.recordId)) {
        mutatedExistingLines = true;
        continue;
      }
      const nextIdx = keptLines.length;
      keptLines.push(line);
      if (parsed.isBullet && parsed.body) {
        if (parsed.recordId) {
          existingRecordIds.add(parsed.recordId);
        }
        const key = parsed.body.toLowerCase();
        if (!existingBodiesToLineIdx.has(key)) {
          existingBodiesToLineIdx.set(key, nextIdx);
        }
      }
    }

    const freshPrefLines: string[] = [];
    const freshDecisionLines: string[] = [];

    for (const fact of facts) {
      const cleaned = stripHtmlComments(fact.content).replace(/\r?\n+/g, ' ').trim();
      if (!cleaned) {
        continue;
      }
      const recordId = fact.recordId?.trim() || undefined;
      if (recordId && existingRecordIds.has(recordId)) {
        continue;
      }
      const key = cleaned.toLowerCase();
      const existingLineIdx = existingBodiesToLineIdx.get(key);
      if (existingLineIdx !== undefined) {
        if (recordId && existingLineIdx >= 0) {
          const prevParsed = parseMemoryBulletLine(keptLines[existingLineIdx] ?? '');
          if (!prevParsed.recordId) {
            keptLines[existingLineIdx] = formatMemoryBullet(cleaned, recordId);
            existingRecordIds.add(recordId);
            mutatedExistingLines = true;
          }
        }
        continue;
      }
      existingBodiesToLineIdx.set(key, -1);
      if (recordId) {
        existingRecordIds.add(recordId);
      }
      const formatted = formatMemoryBullet(cleaned, recordId);
      if (fact.category === 'preference') {
        freshPrefLines.push(formatted);
      } else {
        freshDecisionLines.push(formatted);
      }
    }

    content = keptLines.join('\n');
    const insertedCount = freshPrefLines.length + freshDecisionLines.length;
    if (insertedCount === 0 && !mutatedExistingLines) {
      return 0;
    }

    const insertUnderHeading = (doc: string, headingRegex: RegExp, lines: string[]): string => {
      if (lines.length === 0) {
        return doc;
      }
      const match = headingRegex.exec(doc);
      if (!match) {
        const suffix = doc.endsWith('\n') ? '' : '\n';
        return `${doc}${suffix}\n${lines.join('\n')}\n`;
      }
      const afterHeadingIdx = match.index + match[0].length;
      const nextHeadingRel = doc.slice(afterHeadingIdx).search(/\n##\s+/);
      const insertAt = nextHeadingRel === -1 ? doc.length : afterHeadingIdx + nextHeadingRel;
      const before = doc.slice(0, insertAt).trimEnd();
      const after = doc.slice(insertAt);
      return `${before}\n${lines.join('\n')}${after.startsWith('\n') ? after : `\n${after}`}`;
    };

    content = insertUnderHeading(content, /^##\s+(?:Preferences & Principles|用户偏好与习惯).*$/m, freshPrefLines);
    content = insertUnderHeading(content, /^##\s+(?:Decisions & Knowledge|关键决策与原则).*$/m, freshDecisionLines);

    atomicWriteUtf8(memoryPath, content.endsWith('\n') ? content : `${content}\n`);
    return insertedCount;
  },

  /**
   * Removes an invalidated or superseded semantic memory entry from `<projectPath>/MEMORY.md`
   * (and from `<projectPath>/.bot/knowledge/memory-archive.md` when present)
   * by matching `<!-- mem:<recordId> -->` (or falling back to exact normalized `fallbackContent`
   * for untagged lines). When `target.replacement` is supplied (another active record
   * shares the exact same fact text), rebinds the line in-place to the surviving `recordId`
   * instead of deleting it. Returns `true` when either file was modified.
   */
  removeMemoryFact(
    projectPath: string,
    target: {
      recordId: string;
      fallbackContent?: string;
      replacement?: { recordId: string; content: string };
    },
  ): boolean {
    if (!isExistingDirectory(projectPath)) {
      return false;
    }

    const targetId = target.recordId.trim();
    const fallbackBody = target.fallbackContent
      ? stripHtmlComments(target.fallbackContent).replace(/\r?\n+/g, ' ').trim()
      : '';
    const replacementCleaned = target.replacement
      ? stripHtmlComments(target.replacement.content).replace(/\r?\n+/g, ' ').trim()
      : '';
    const replacementId = target.replacement?.recordId.trim() || '';

    const pruneSingleMarkdownFile = (filePath: string): boolean => {
      if (!fs.existsSync(filePath)) {
        return false;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const lines = raw.split(/\r?\n/);
      let mutated = false;
      let rebound = false;
      let skipIndentedSubBullets = false;
      const nextLines: string[] = [];

      for (const line of lines) {
        if (skipIndentedSubBullets) {
          if (/^(?:[ ]{2,}|\t+)[-*]\s+/.test(line)) {
            mutated = true;
            continue;
          }
          skipIndentedSubBullets = false;
        }
        const isTopLevelBullet = /^([ ]{0,1})([-*])\s+/.test(line);
        const parsed = isTopLevelBullet
          ? parseMemoryBulletLine(line)
          : { isBullet: false, body: '', recordId: null };
        if (parsed.isBullet) {
          const matchesId = Boolean(targetId && parsed.recordId === targetId);
          const matchesUntaggedBody = Boolean(
            !parsed.recordId
            && fallbackBody
            && parsed.body.toLowerCase() === fallbackBody.toLowerCase(),
          );
          // The user changed the text while the old record was being retired.
          // Detach only its stale anchor so reconciliation can import the edit.
          if (matchesId && fallbackBody && parsed.body !== fallbackBody) {
            nextLines.push(line.replace(MEMORY_RECORD_TAG_REGEX, ''));
            mutated = true;
            continue;
          }
          if (matchesId || matchesUntaggedBody) {
            mutated = true;
            if (!rebound && replacementCleaned && replacementId) {
              nextLines.push(formatMemoryBullet(replacementCleaned, replacementId));
              rebound = true;
            } else {
              skipIndentedSubBullets = true;
            }
            continue;
          }
        }
        nextLines.push(line);
      }

      if (!mutated) {
        return false;
      }
      const updated = nextLines.join('\n').replace(/\n{3,}/g, '\n\n');
      atomicWriteUtf8(filePath, updated.endsWith('\n') ? updated : `${updated}\n`);
      return true;
    };

    const hotMutated = pruneSingleMarkdownFile(getBotMemoryFilePath(projectPath));
    const archiveMutated = pruneSingleMarkdownFile(getBotMemoryArchiveFilePath(projectPath));
    return hotMutated || archiveMutated;
  },

  /**
   * Returns all `<!-- mem:<recordId> -->` anchors currently stored in
   * `<projectPath>/.bot/knowledge/memory-archive.md`.
   */
  readArchivedMemoryRecordIds(projectPath: string): Set<string> {
    const ids = new Set<string>();
    if (!isExistingDirectory(projectPath)) {
      return ids;
    }
    const archivePath = getBotMemoryArchiveFilePath(projectPath);
    if (!fs.existsSync(archivePath)) {
      return ids;
    }
    try {
      const parsed = parseMemoryDocumentContent(fs.readFileSync(archivePath, 'utf8'));
      for (const bullet of parsed.bullets) {
        if (bullet.recordId) {
          ids.add(bullet.recordId);
        }
      }
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to read archived memory record IDs:', {
        archivePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return ids;
  },

  /**
   * Removes specific anchored `recordId` bullets from `.bot/knowledge/memory-archive.md`
   * (used when a user manually moves an archived bullet back into `MEMORY.md`).
   */
  removeArchivedMemoryFacts(projectPath: string, recordIds: ReadonlySet<string>): boolean {
    if (!isExistingDirectory(projectPath) || recordIds.size === 0) {
      return false;
    }
    const archivePath = getBotMemoryArchiveFilePath(projectPath);
    if (!fs.existsSync(archivePath)) {
      return false;
    }
    const raw = fs.readFileSync(archivePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let mutated = false;
    let skipSubBullets = false;
    const nextLines: string[] = [];

    for (const line of lines) {
      if (skipSubBullets) {
        if (/^(?:[ ]{2,}|\t+)[-*]\s+/.test(line)) {
          mutated = true;
          continue;
        }
        skipSubBullets = false;
      }
      if (/^([ ]{0,1})([-*])\s+/.test(line)) {
        const parsed = parseMemoryBulletLine(line);
        if (parsed.isBullet && parsed.recordId && recordIds.has(parsed.recordId)) {
          mutated = true;
          skipSubBullets = true;
          continue;
        }
      }
      nextLines.push(line);
    }

    if (!mutated) {
      return false;
    }
    const updated = nextLines.join('\n').replace(/\n{3,}/g, '\n\n');
    atomicWriteUtf8(archivePath, updated.endsWith('\n') ? updated : `${updated}\n`);
    return true;
  },

  /**
   * Moves `targetRecordIds` bullets (along with any attached indented sub-bullets) out of
   * `<projectPath>/MEMORY.md` into `<projectPath>/.bot/knowledge/memory-archive.md`,
   * preserving `<!-- mem:<recordId> -->` anchors, user blockquotes, headings, and code blocks.
   */
  archiveMemoryBulletsToKnowledge(
    projectPath: string,
    botName: string,
    targetRecordIds: ReadonlySet<string>,
  ): { archivedCount: number; sha256: string | null } {
    if (!isExistingDirectory(projectPath) || targetRecordIds.size === 0) {
      return { archivedCount: 0, sha256: this.readMemoryFileSha256(projectPath) };
    }
    ensureGitExcludeForBotDir(projectPath);
    const memoryPath = getBotMemoryFilePath(projectPath);
    if (!fs.existsSync(memoryPath)) {
      return { archivedCount: 0, sha256: null };
    }
    const rawMemory = fs.readFileSync(memoryPath, 'utf8');
    const doc = parseMemoryDocumentContent(rawMemory);
    const targetBullets = doc.bullets.filter(
      (bullet): bullet is ParsedMemoryBullet & { recordId: string } => (
        Boolean(bullet.recordId && targetRecordIds.has(bullet.recordId))
      ),
    );
    if (targetBullets.length === 0) {
      return { archivedCount: 0, sha256: doc.sha256 };
    }

    const removedLineIndices = new Set<number>();
    const archivedPrefBlocks: string[] = [];
    const archivedDecisionBlocks: string[] = [];
    const existingArchiveIds = this.readArchivedMemoryRecordIds(projectPath);

    for (const bullet of targetBullets) {
      removedLineIndices.add(bullet.lineIndex);
      const blockLines: string[] = [doc.lines[bullet.lineIndex] ?? formatMemoryBullet(bullet.body, bullet.recordId)];
      for (let subIdx = bullet.lineIndex + 1; subIdx < doc.lines.length; subIdx += 1) {
        const subLine = doc.lines[subIdx] ?? '';
        if (/^(?:[ ]{2,}|\t+)[-*]\s+/.test(subLine)) {
          removedLineIndices.add(subIdx);
          blockLines.push(subLine);
        } else {
          break;
        }
      }
      if (!existingArchiveIds.has(bullet.recordId)) {
        existingArchiveIds.add(bullet.recordId);
        const block = blockLines.join('\n');
        if (bullet.category === 'preference') {
          archivedPrefBlocks.push(block);
        } else {
          archivedDecisionBlocks.push(block);
        }
      }
    }

    // 1. Append newly archived blocks to `.bot/knowledge/memory-archive.md` FIRST so a crash never loses lines.
    const archivePath = getBotMemoryArchiveFilePath(projectPath);
    let archiveContent = fs.existsSync(archivePath)
      ? fs.readFileSync(archivePath, 'utf8')
      : buildInitialMemoryArchiveContent(botName);

    const insertBlocksUnderHeading = (markdown: string, headingRegex: RegExp, blocks: string[]): string => {
      if (blocks.length === 0) {
        return markdown;
      }
      const match = headingRegex.exec(markdown);
      if (!match) {
        const suffix = markdown.endsWith('\n') ? '' : '\n';
        return `${markdown}${suffix}\n${blocks.join('\n')}\n`;
      }
      const afterHeadingIdx = match.index + match[0].length;
      const nextHeadingRel = markdown.slice(afterHeadingIdx).search(/\n##\s+/);
      const insertAt = nextHeadingRel === -1 ? markdown.length : afterHeadingIdx + nextHeadingRel;
      const before = markdown.slice(0, insertAt).trimEnd();
      const after = markdown.slice(insertAt);
      return `${before}\n${blocks.join('\n')}${after.startsWith('\n') ? after : `\n${after}`}`;
    };

    archiveContent = insertBlocksUnderHeading(
      archiveContent,
      /^##\s+(?:Preferences & Principles|用户偏好与习惯).*$/m,
      archivedPrefBlocks,
    );
    archiveContent = insertBlocksUnderHeading(
      archiveContent,
      /^##\s+(?:Decisions & Knowledge|关键决策与原则).*$/m,
      archivedDecisionBlocks,
    );
    atomicWriteUtf8(archivePath, archiveContent.endsWith('\n') ? archiveContent : `${archiveContent}\n`);

    // 2. Remove archived lines from `MEMORY.md` and idempotently ensure the archive reference hint exists.
    const lineBreak = rawMemory.includes('\r\n') ? '\r\n' : '\n';
    const remainingLines = doc.lines.filter((_line, idx) => !removedLineIndices.has(idx));
    const alreadyHasArchiveHint = remainingLines.some((line) => line.includes('memory-archive.md'));
    if (!alreadyHasArchiveHint) {
      const firstH2Idx = remainingLines.findIndex((line) => /^##\s+/.test(line.trim()));
      if (firstH2Idx >= 0) {
        remainingLines.splice(firstH2Idx, 0, MEMORY_ARCHIVE_HINT_LINE, '');
      } else {
        remainingLines.push('', MEMORY_ARCHIVE_HINT_LINE);
      }
    }
    const nextMemory = remainingLines.join(lineBreak).replace(/(?:\r?\n){3,}/g, `${lineBreak}${lineBreak}`);
    const normalizedMemory = nextMemory.endsWith('\n') ? nextMemory : `${nextMemory}${lineBreak}`;
    atomicWriteUtf8(memoryPath, normalizedMemory);

    return {
      archivedCount: targetBullets.length,
      sha256: computeUtf8Sha256(normalizedMemory),
    };
  },

  /**
   * Reads a compact summary of durable facts from `<projectPath>/MEMORY.md`
   * (stripping internal `<!-- mem:... -->` anchors and skipping fenced code blocks).
   */
  readMemorySummary(projectPath: string, maxChars = 600): string {
    const doc = this.parseMemoryDocument(projectPath);
    if (!doc || doc.bullets.length === 0) {
      return '';
    }
    const lines: string[] = [];
    let total = 0;
    for (const bullet of doc.bullets) {
      const formatted = `- ${bullet.body}`;
      if (total + formatted.length > maxChars && lines.length > 0) {
        break;
      }
      lines.push(formatted);
      total += formatted.length + 1;
    }
    return lines.join('\n');
  },

  /**
   * Reads `<projectPath>/MEMORY.md` with progressive disclosure for session warm context:
   * - When total bullet content fits within `fullMaxChars` (default 1200), returns `mode: 'full'`
   *   with every bullet intact (anchors stripped).
   * - When it exceeds `fullMaxChars`, returns `mode: 'outline'` grouped by section with item counts
   *   and compact single-line previews so the Agent knows what is in `MEMORY.md` and can read it
   *   directly when full details are needed.
   */
  readMemoryForWarmContext(
    projectPath: string,
    fullMaxChars = 1_200,
    excludeRecordIds?: ReadonlySet<string>,
  ): {
    mode: 'empty' | 'full' | 'outline';
    text: string;
    totalBullets: number;
    totalChars: number;
    includedRecordIds: string[];
    includedBodies: string[];
  } {
    const doc = this.parseMemoryDocument(projectPath);
    const activeBullets = doc
      ? (excludeRecordIds && excludeRecordIds.size > 0
        ? doc.bullets.filter((bullet) => !bullet.recordId || !excludeRecordIds.has(bullet.recordId))
        : doc.bullets)
      : [];
    if (activeBullets.length === 0) {
      return {
        mode: 'empty',
        text: '',
        totalBullets: 0,
        totalChars: 0,
        includedRecordIds: [],
        includedBodies: [],
      };
    }

    const fullLines = activeBullets.map((bullet) => `- ${bullet.body}`);
    const fullText = fullLines.join('\n');
    const totalChars = fullText.length;

    if (totalChars <= fullMaxChars) {
      return {
        mode: 'full',
        text: fullText,
        totalBullets: activeBullets.length,
        totalChars,
        includedRecordIds: activeBullets
          .map((bullet) => bullet.recordId)
          .filter((id): id is string => Boolean(id)),
        includedBodies: activeBullets.map((bullet) => bullet.body),
      };
    }

    const prefBullets = activeBullets.filter((bullet) => bullet.category === 'preference');
    const decisionBullets = activeBullets.filter((bullet) => bullet.category !== 'preference');
    const outlineBudget = Math.min(800, Math.max(400, Math.floor(fullMaxChars * 0.65)));
    const outlineLines: string[] = [];
    let usedChars = 0;

    const appendSectionOutline = (title: string, bullets: ParsedMemoryBullet[]) => {
      if (bullets.length === 0) {
        return;
      }
      const header = `### ${title} (${bullets.length})`;
      outlineLines.push(header);
      usedChars += header.length + 1;
      for (let idx = 0; idx < bullets.length; idx += 1) {
        const bullet = bullets[idx]!;
        const preview = bullet.body.length > 72
          ? `${bullet.body.slice(0, 71).trimEnd()}…`
          : bullet.body;
        const line = `- ${preview}`;
        if (usedChars + line.length + 1 > outlineBudget && idx > 0) {
          const remaining = bullets.length - idx;
          if (remaining > 0) {
            outlineLines.push(`- …(${remaining} more items in MEMORY.md)`);
          }
          break;
        }
        outlineLines.push(line);
        usedChars += line.length + 1;
      }
    };

    appendSectionOutline('Preferences & Principles', prefBullets);
    appendSectionOutline('Decisions & Knowledge', decisionBullets);

    return {
      mode: 'outline',
      text: outlineLines.join('\n'),
      totalBullets: activeBullets.length,
      totalChars,
      includedRecordIds: [],
      includedBodies: [],
    };
  },

  /**
   * Lists structured topic knowledge notes under `<projectPath>/.bot/knowledge/*.md`,
   * excluding the automatic overflow archive `memory-archive.md`.
   */
  listKnowledgeNotes(projectPath: string): BotKnowledgeNoteSummary[] {
    if (!isExistingDirectory(projectPath)) {
      return [];
    }
    const knowledgeDir = getKnowledgeDirPath(projectPath);
    if (!fs.existsSync(knowledgeDir)) {
      return [];
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(knowledgeDir, { withFileTypes: true });
    } catch (error) {
      console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
      return [];
    }
    const notes: BotKnowledgeNoteSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) {
        continue;
      }
      const slug = entry.name.slice(0, -3);
      if (!isValidKnowledgeNoteSlug(slug)) {
        continue;
      }
      const fullPath = path.join(knowledgeDir, entry.name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          continue;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        notes.push({
          slug,
          relPath: `.bot/knowledge/${entry.name}`,
          title: (extractFirstMarkdownHeading(content) ?? slug).slice(0, 120),
          sizeBytes: stat.size,
          updatedAtMs: Math.round(stat.mtimeMs),
        });
      } catch (error) {
        console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
        // Ignore transient unreadable note files.
      }
    }
    notes.sort((a, b) => a.slug.localeCompare(b.slug));
    return notes;
  },

  /**
   * Reads a single topic knowledge note by validated slug (returns `null` if absent, invalid, or symlink).
   */
  readKnowledgeNote(projectPath: string, slug: string): BotKnowledgeNoteDetail | null {
    const safeSlug = slug.trim();
    if (!isExistingDirectory(projectPath) || !isValidKnowledgeNoteSlug(safeSlug)) {
      return null;
    }
    const fullPath = path.join(getKnowledgeDirPath(projectPath), `${safeSlug}.md`);
    if (!fs.existsSync(fullPath)) {
      return null;
    }
    try {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return null;
      }
      const content = fs.readFileSync(fullPath, 'utf8');
      return {
        slug: safeSlug,
        relPath: `.bot/knowledge/${safeSlug}.md`,
        title: (extractFirstMarkdownHeading(content) ?? safeSlug).slice(0, 120),
        sizeBytes: stat.size,
        updatedAtMs: Math.round(stat.mtimeMs),
        content,
      };
    } catch (error) {
      console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
      return null;
    }
  },

  /**
   * Reads the read-only overflow cold archive (`.bot/knowledge/memory-archive.md`) if present.
   * Returns `null` when absent, empty, or a symlink.
   */
  readMemoryArchiveNote(projectPath: string): BotKnowledgeNoteDetail | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    try {
      const fullPath = checkedDreamPath(
        projectPath,
        BOT_DIR_NAME,
        KNOWLEDGE_DIR_NAME,
        MEMORY_ARCHIVE_FILENAME,
      );
      const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
        return null;
      }
      const content = fs.readFileSync(fullPath, 'utf8');
      return {
        slug: 'memory-archive',
        relPath: `.bot/knowledge/${MEMORY_ARCHIVE_FILENAME}`,
        title: (extractFirstMarkdownHeading(content) ?? '冷归档长期记忆').slice(0, 120),
        sizeBytes: stat.size,
        updatedAtMs: Math.round(stat.mtimeMs),
        content,
      };
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to read cold memory archive:', error);
      return null;
    }
  },

  /**
   * Atomically writes a topic knowledge note to `<projectPath>/.bot/knowledge/<slug>.md`.
   */
  writeKnowledgeNote(
    projectPath: string,
    slug: string,
    content: string,
  ): BotKnowledgeNoteSummary {
    const safeSlug = slug.trim();
    if (!isExistingDirectory(projectPath)) {
      throw new Error(`Workspace directory is unavailable: ${projectPath}`);
    }
    if (!isValidKnowledgeNoteSlug(safeSlug)) {
      throw new Error(`Invalid knowledge note slug: "${slug}"`);
    }
    ensureGitExcludeForBotDir(projectPath);
    const fullPath = checkedDreamPath(projectPath, BOT_DIR_NAME, KNOWLEDGE_DIR_NAME, `${safeSlug}.md`);
    const normalized = `${content.trim()}\n`;
    atomicWriteUtf8(fullPath, normalized);
    const stat = fs.lstatSync(fullPath);
    return {
      slug: safeSlug,
      relPath: `.bot/knowledge/${safeSlug}.md`,
      title: (extractFirstMarkdownHeading(normalized) ?? safeSlug).slice(0, 120),
      sizeBytes: stat.size,
      updatedAtMs: Math.round(stat.mtimeMs),
    };
  },

  /**
   * Removes a topic knowledge note by validated slug. Returns `true` when deleted.
   */
  deleteKnowledgeNote(projectPath: string, slug: string): boolean {
    const safeSlug = slug.trim();
    if (!isExistingDirectory(projectPath) || !isValidKnowledgeNoteSlug(safeSlug)) {
      return false;
    }
    const fullPath = path.join(getKnowledgeDirPath(projectPath), `${safeSlug}.md`);
    if (!fs.existsSync(fullPath)) {
      return false;
    }
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return false;
    }
    fs.unlinkSync(fullPath);
    return true;
  },

  /**
   * Lists all daily episode files under `<projectPath>/.bot/episodes/YYYY-MM-DD.md`
   * (newest first) with content and mtime metadata for dreaming inspection & cleanup.
   */
  listEpisodeFiles(projectPath: string): Array<{
    dateKey: string;
    filePath: string;
    content: string;
    hasEntries: boolean;
    updatedAtMs: number;
  }> {
    if (!isExistingDirectory(projectPath)) {
      return [];
    }
    const episodesDir = checkedDreamPath(projectPath, BOT_DIR_NAME, EPISODES_DIR_NAME);
    if (!fs.existsSync(episodesDir)) {
      return [];
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(episodesDir, { withFileTypes: true });
    } catch (error) {
      console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
      return [];
    }
    const result: Array<{
      dateKey: string;
      filePath: string;
      content: string;
      hasEntries: boolean;
      updatedAtMs: number;
    }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) {
        continue;
      }
      const dateKey = entry.name.slice(0, -3);
      if (!isRealEpisodeDateKey(dateKey)) {
        continue;
      }
      const filePath = path.join(episodesDir, entry.name);
      try {
        const stat = fs.statSync(filePath);
        const content = fs.readFileSync(filePath, 'utf8');
        const hasEntries = content.split(/\r?\n/).some((line, index) => {
          const text = line.trim();
          return text !== '' && !(index === 0 && /^#\s+/.test(text))
            && text !== '> 由 CloudCLI 自动整理的近期对话进展与阶段性结论。';
        });
        result.push({
          dateKey,
          filePath,
          content,
          hasEntries,
          updatedAtMs: Math.round(stat.mtimeMs),
        });
      } catch (error) {
        console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
        // Ignore transient unreadable episode files.
      }
    }
    result.sort((a, b) => b.dateKey.localeCompare(a.dateKey));
    return result;
  },

  /**
   * Deletes a single daily episode file by validated `YYYY-MM-DD` key.
   */
  deleteEpisodeFile(projectPath: string, dateKey: string): boolean {
    if (!isExistingDirectory(projectPath) || !isRealEpisodeDateKey(dateKey)) {
      return false;
    }
    const filePath = checkedDreamPath(projectPath, BOT_DIR_NAME, EPISODES_DIR_NAME, `${dateKey}.md`);
    if (!fs.existsSync(filePath)) {
      return false;
    }
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return false;
    }
    fs.unlinkSync(filePath);
    return true;
  },

  /**
   * Deterministically prunes `.bot/episodes/YYYY-MM-DD.md` files strictly older than `retentionDays`
   * (minimum 7 days, default 30 days) so episode logs stay bounded even when dreaming is disabled.
   * Refuses symlinks and out-of-workspace paths via `deleteEpisodeFile`.
   */
  pruneExpiredEpisodeFiles(
    projectPath: string,
    retentionDays = 30,
    nowMs: number = Date.now(),
  ): { deletedDateKeys: string[] } {
    if (!isExistingDirectory(projectPath)) {
      return { deletedDateKeys: [] };
    }
    const episodesDir = checkedDreamPath(projectPath, BOT_DIR_NAME, EPISODES_DIR_NAME);
    if (!fs.existsSync(episodesDir)) {
      return { deletedDateKeys: [] };
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(episodesDir, { withFileTypes: true });
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to list .bot/episodes for TTL prune:', {
        projectPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return { deletedDateKeys: [] };
    }
    const safeRetentionDays = Math.max(7, Math.floor(retentionDays));
    const cutoff = new Date(nowMs - safeRetentionDays * 24 * 60 * 60 * 1000);
    const cutoffDateKey = `${cutoff.getUTCFullYear()}-${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}-${String(cutoff.getUTCDate()).padStart(2, '0')}`;
    const candidateDateKeys: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) {
        continue;
      }
      const dateKey = entry.name.slice(0, -3);
      if (isRealEpisodeDateKey(dateKey) && dateKey < cutoffDateKey) {
        candidateDateKeys.push(dateKey);
      }
    }
    candidateDateKeys.sort();
    const deletedDateKeys: string[] = [];
    for (const dateKey of candidateDateKeys) {
      try {
        if (this.deleteEpisodeFile(projectPath, dateKey)) {
          deletedDateKeys.push(dateKey);
        }
      } catch (error) {
        console.warn('[BotWorkspaceStore] Failed to prune expired episode file:', {
          projectPath,
          dateKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { deletedDateKeys };
  },

  /**
   * Scans up to 2 directory levels of `<projectPath>` for non-Bot Markdown files (excluding
   * `.git`, `.bot`, `node_modules`, `MEMORY.md`, `AGENTS.md`) and returns `(relPath, H1 title)`
   * pairs so dreaming can avoid duplicating authoritative workspace docs in `MEMORY.md`.
   */
  listWorkspaceDocIndex(
    projectPath: string,
    maxDocs = 40,
  ): Array<{ relPath: string; title: string }> {
    if (!isExistingDirectory(projectPath)) {
      return [];
    }
    const SKIP_DIRS = new Set(['.git', '.bot', 'node_modules', 'dist', 'build', '.next', '.worktrees']);
    const results: Array<{ relPath: string; title: string }> = [];

    const walk = (dirPath: string, relPrefix: string, depth: number) => {
      if (results.length >= maxDocs || depth > 2) {
        return;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (error) {
        console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (results.length >= maxDocs) {
          break;
        }
        if (entry.name.startsWith('.') && SKIP_DIRS.has(entry.name)) {
          continue;
        }
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) {
            continue;
          }
          walk(
            path.join(dirPath, entry.name),
            relPrefix ? `${relPrefix}/${entry.name}` : entry.name,
            depth + 1,
          );
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.md')) {
          continue;
        }
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const fullPath = path.join(dirPath, entry.name);
        if (relPath === MEMORY_FILENAME) {
          try {
            const rawLegacyMem = fs.readFileSync(fullPath, 'utf8');
            if (rawLegacyMem.includes('<!-- mem:')) {
              continue;
            }
          } catch (error) {
            console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
            continue;
          }
        }
        try {
          const fd = fs.openSync(fullPath, 'r');
          try {
            const buf = Buffer.alloc(1024);
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
            const snippet = buf.subarray(0, bytesRead).toString('utf8');
            const title = (extractFirstMarkdownHeading(snippet) ?? entry.name).slice(0, 120);
            results.push({ relPath, title });
          } finally {
            fs.closeSync(fd);
          }
        } catch (error) {
          console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
          // Ignore unreadable docs.
        }
      }
    };

    walk(projectPath, '', 0);
    return results;
  },

  /**
   * Reads persisted dreaming metadata from `<projectPath>/.bot/dream-state.json`.
   */
  readDreamState(projectPath: string): BotDreamState {
    const emptyState: BotDreamState = {
      lastDreamAtMs: null,
      lastTrigger: null,
      lastInputHash: null,
      lastSummary: null,
      lastStats: null,
      lastBackupDir: null,
      lastStatus: null,
      lastError: null,
    };
    if (!isExistingDirectory(projectPath)) {
      return emptyState;
    }
    const statePath = getBotDreamStateFilePath(projectPath);
    if (!fs.existsSync(statePath)) {
      return emptyState;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid dream state');
      }
      const statsRaw = parsed.lastStats && typeof parsed.lastStats === 'object'
        ? (parsed.lastStats as Record<string, unknown>)
        : null;
      const lastStats = statsRaw
        ? {
            coreUpserted: typeof statsRaw.coreUpserted === 'number' ? statsRaw.coreUpserted : 0,
            coreRetired: typeof statsRaw.coreRetired === 'number' ? statsRaw.coreRetired : 0,
            knowledgeUpserted: typeof statsRaw.knowledgeUpserted === 'number' ? statsRaw.knowledgeUpserted : 0,
            knowledgeDeleted: typeof statsRaw.knowledgeDeleted === 'number' ? statsRaw.knowledgeDeleted : 0,
            episodesCleaned: typeof statsRaw.episodesCleaned === 'number' ? statsRaw.episodesCleaned : 0,
            ...(typeof statsRaw.candidatesPromoted === 'number' ? { candidatesPromoted: statsRaw.candidatesPromoted } : {}),
            ...(typeof statsRaw.candidatesDismissed === 'number' ? { candidatesDismissed: statsRaw.candidatesDismissed } : {}),
          }
        : null;
      const lastTrigger = parsed.lastTrigger === 'auto' || parsed.lastTrigger === 'manual'
        ? parsed.lastTrigger
        : null;
      const lastStatus = parsed.lastStatus === 'completed'
        || parsed.lastStatus === 'skipped'
        || parsed.lastStatus === 'failed'
        || parsed.lastStatus === 'pending_review'
        ? parsed.lastStatus
        : null;
      const pendingProposal = parsed.pendingProposal && typeof parsed.pendingProposal === 'object' && !Array.isArray(parsed.pendingProposal)
        ? (parsed.pendingProposal as BotDreamProposalSummary)
        : null;
      const pendingDeleteSlugs = Array.isArray(parsed.pendingDeleteSlugs)
        ? parsed.pendingDeleteSlugs
            .filter(
              (entry): entry is Record<string, unknown> =>
                Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
            )
            .map((entry) => ({
              slug: typeof entry.slug === 'string' ? entry.slug.trim().toLowerCase() : '',
              contentSha256: typeof entry.contentSha256 === 'string' ? entry.contentSha256 : '',
              updatedAtMs: typeof entry.updatedAtMs === 'number' ? entry.updatedAtMs : 0,
            }))
            .filter((entry) => isValidKnowledgeNoteSlug(entry.slug) && Boolean(entry.contentSha256))
        : [];
      return {
        lastDreamAtMs: typeof parsed.lastDreamAtMs === 'number' ? parsed.lastDreamAtMs : null,
        lastTrigger,
        lastInputHash: typeof parsed.lastInputHash === 'string' ? parsed.lastInputHash : null,
        lastSummary: typeof parsed.lastSummary === 'string' ? parsed.lastSummary : null,
        lastStats,
        lastBackupDir: typeof parsed.lastBackupDir === 'string' ? parsed.lastBackupDir : null,
        lastStatus,
        lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
        ...(pendingProposal ? { pendingProposal } : {}),
        ...(pendingDeleteSlugs.length > 0 ? { pendingDeleteSlugs } : {}),
      };
    } catch (error) {
      throw new Error('Unable to read dream state', { cause: error });
    }
  },

  /**
   * Atomically persists dreaming metadata into `<projectPath>/.bot/dream-state.json`.
   */
  writeDreamState(projectPath: string, state: BotDreamState): void {
    if (!isExistingDirectory(projectPath)) {
      return;
    }
    ensureGitExcludeForBotDir(projectPath);
    atomicWriteUtf8(getBotDreamStateFilePath(projectPath), `${JSON.stringify(state, null, 2)}\n`);
  },

  /** Reads pending high-risk dream proposal from `<projectPath>/.bot/dream-proposal.json`. */
  readDreamProposal(projectPath: string): BotDreamProposal | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const proposalPath = getBotDreamProposalFilePath(projectPath);
    if (!fs.existsSync(proposalPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(proposalPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const record = parsed as Partial<BotDreamProposal>;
      if (typeof record.proposalId !== 'string' || !record.proposalId || !record.plan || typeof record.plan !== 'object') {
        return null;
      }
      return record as BotDreamProposal;
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to read .bot/dream-proposal.json:', {
        proposalPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  /** Atomically writes a pending high-risk dream proposal to `<projectPath>/.bot/dream-proposal.json`. */
  writeDreamProposal(projectPath: string, proposal: BotDreamProposal): void {
    if (!isExistingDirectory(projectPath)) {
      return;
    }
    ensureGitExcludeForBotDir(projectPath);
    atomicWriteUtf8(getBotDreamProposalFilePath(projectPath), `${JSON.stringify(proposal, null, 2)}\n`);
  },

  /** Removes `<projectPath>/.bot/dream-proposal.json` if present. */
  deleteDreamProposal(projectPath: string): void {
    if (!isExistingDirectory(projectPath)) {
      return;
    }
    const proposalPath = getBotDreamProposalFilePath(projectPath);
    try {
      fs.unlinkSync(proposalPath);
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
  },

  /**
   * Creates a rolling pre-mutation snapshot under `<projectPath>/.bot/dream-backups/<stamp>/`
   * containing `MEMORY.md`, any existing knowledge notes about to be updated/deleted, and
   * any episode logs about to be cleaned, pruning older backup directories beyond `MAX_DREAM_BACKUPS` (5).
   */
  createDreamBackup(
    projectPath: string,
    targetKnowledgeSlugs: readonly string[],
    now: Date = new Date(),
    targetEpisodeDateKeys: readonly string[] = [],
  ): string | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    ensureGitExcludeForBotDir(projectPath);
    const backupsRoot = getBotDreamBackupsDirPath(projectPath);
    const stamp = `${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    const backupDir = path.join(backupsRoot, stamp);
    fs.mkdirSync(backupsRoot, { recursive: true });
    fs.mkdirSync(backupDir);

    const memoryPath = getBotMemoryFilePath(projectPath);
    if (fs.existsSync(memoryPath)) {
      const memStat = fs.lstatSync(memoryPath);
      if (memStat.isFile() && !memStat.isSymbolicLink()) {
        fs.copyFileSync(memoryPath, path.join(backupDir, MEMORY_FILENAME));
      }
    }

    const knowledgeDir = getKnowledgeDirPath(projectPath);
    const uniqueSlugs = Array.from(new Set(targetKnowledgeSlugs)).filter(isValidKnowledgeNoteSlug);
    if (uniqueSlugs.length > 0 && fs.existsSync(knowledgeDir)) {
      const backupKnowledgeDir = path.join(backupDir, KNOWLEDGE_DIR_NAME);
      let createdKnowledgeDir = false;
      for (const slug of uniqueSlugs) {
        const src = path.join(knowledgeDir, `${slug}.md`);
        if (fs.existsSync(src)) {
          const noteStat = fs.lstatSync(src);
          if (!noteStat.isFile() || noteStat.isSymbolicLink()) {
            continue;
          }
          if (!createdKnowledgeDir) {
            fs.mkdirSync(backupKnowledgeDir, { recursive: true });
            createdKnowledgeDir = true;
          }
          fs.copyFileSync(src, path.join(backupKnowledgeDir, `${slug}.md`));
        }
      }
    }

    const uniqueEpisodeKeys = Array.from(new Set(targetEpisodeDateKeys)).filter(isRealEpisodeDateKey);
    if (uniqueEpisodeKeys.length > 0) {
      const episodesDir = getBotEpisodesDirPath(projectPath);
      if (fs.existsSync(episodesDir)) {
        const backupEpisodesDir = path.join(backupDir, EPISODES_DIR_NAME);
        let createdEpisodesDir = false;
        for (const dateKey of uniqueEpisodeKeys) {
          const src = getBotEpisodeFilePath(projectPath, dateKey);
          if (fs.existsSync(src)) {
            const epStat = fs.lstatSync(src);
            if (!epStat.isFile() || epStat.isSymbolicLink()) {
              continue;
            }
            if (!createdEpisodesDir) {
              fs.mkdirSync(backupEpisodesDir, { recursive: true });
              createdEpisodesDir = true;
            }
            fs.copyFileSync(src, path.join(backupEpisodesDir, `${dateKey}.md`));
          }
        }
      }
    }

    // Prune oldest backups beyond MAX_DREAM_BACKUPS.
    try {
      const dirs = fs.readdirSync(backupsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory()
          && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{4}$/.test(entry.name))
        .map((entry) => entry.name)
        .sort();
      if (dirs.length > MAX_DREAM_BACKUPS) {
        for (const stale of dirs.slice(0, dirs.length - MAX_DREAM_BACKUPS)) {
          fs.rmSync(path.join(backupsRoot, stale), { recursive: true, force: true });
        }
      }
    } catch (error) {
      console.warn('[BotWorkspaceStore] Dream workspace operation failed:', error);
      // Best-effort pruning.
    }

    return `.bot/${DREAM_BACKUPS_DIR_NAME}/${stamp}`;
  },

  /**
   * Reads core `MEMORY.md` entries formatted with `[id=<recordId>]` anchors (within `maxChars`)
   * alongside the exact whitelist of `recordId`s included in `formattedText`.
   * Consumed by `bot-agent-extractor.service.ts` so background consolidation can supersede or
   * invalidate only records it actually inspected.
   */
  readMemoryEntriesWithIds(
    projectPath: string,
    maxChars = 1600,
  ): { formattedText: string; activeRecordIds: Set<string> } {
    const activeRecordIds = new Set<string>();
    const doc = this.parseMemoryDocument(projectPath);
    if (!doc || doc.bullets.length === 0) {
      return { formattedText: '', activeRecordIds };
    }
    const lines: string[] = [];
    let total = 0;
    for (const bullet of doc.bullets) {
      const formatted = bullet.recordId
        ? `- [id=${bullet.recordId}] ${bullet.body}`
        : `- ${bullet.body}`;
      if (total + formatted.length > maxChars && lines.length > 0) {
        break;
      }
      lines.push(formatted);
      total += formatted.length + 1;
      if (bullet.recordId) {
        activeRecordIds.add(bullet.recordId);
      }
    }
    return { formattedText: lines.join('\n'), activeRecordIds };
  },

  /**
   * Computes the current UTF-8 SHA-256 of `<projectPath>/MEMORY.md` (or `null` when absent).
   * Consumed by `bot-memory-manager.service.ts` to track bidirectional reconciliation baselines.
   */
  readMemoryFileSha256(projectPath: string): string | null {
    try {
      return computeUtf8Sha256(fs.readFileSync(getBotMemoryFilePath(projectPath), 'utf8'));
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') return null;
      throw error;
    }
  },

  /**
   * Parses `<projectPath>/MEMORY.md` outside fenced code blocks into structured bullets
   * with section category (`preference` vs `decision`), normalized body, and `<!-- mem:id -->` anchors.
   */
  parseMemoryDocument(projectPath: string): ParsedMemoryDocument | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const memoryPath = getBotMemoryFilePath(projectPath);
    if (!fs.existsSync(memoryPath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(memoryPath, 'utf8');
      return parseMemoryDocumentContent(raw);
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to parse MEMORY.md for reconciliation:', {
        memoryPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  /**
   * Atomically updates `<!-- mem:<recordId> -->` anchors in-place on specific bullet lines of
   * `<projectPath>/MEMORY.md` if and only if the file on disk still matches `expectedSha256`,
   * preserving custom headings, notes, bullet markers (`-` / `*`), indentation, and code blocks.
   */
  rewriteMemoryDocumentAnchors(
    projectPath: string,
    expectedSha256: string,
    linePatches: ReadonlyMap<number, { body: string; recordId: string | null }>,
  ): { written: boolean; sha256: string | null } {
    if (!isExistingDirectory(projectPath)) {
      return { written: false, sha256: null };
    }
    ensureGitExcludeForBotDir(projectPath);
    const memoryPath = getBotMemoryFilePath(projectPath);
    if (!fs.existsSync(memoryPath)) {
      return { written: false, sha256: null };
    }
    const raw = fs.readFileSync(memoryPath, 'utf8');
    const currentSha = computeUtf8Sha256(raw);
    if (currentSha !== expectedSha256 || linePatches.size === 0) {
      return { written: false, sha256: currentSha };
    }

    const lineBreak = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    for (const [lineIndex, patch] of linePatches.entries()) {
      if (lineIndex < 0 || lineIndex >= lines.length) {
        continue;
      }
      const origLine = lines[lineIndex] ?? '';
      const markerMatch = /^(\s*)([-*])\s+/.exec(origLine);
      const indent = markerMatch?.[1] ?? '';
      const marker = markerMatch?.[2] === '*' ? '*' : '-';
      const cleaned = stripHtmlComments(patch.body).replace(/\r?\n+/g, ' ').trim();
      if (!cleaned) {
        continue;
      }
      const recordId = patch.recordId?.trim() || '';
      lines[lineIndex] = recordId
        ? `${indent}${marker} ${cleaned} <!-- mem:${recordId} -->`
        : `${indent}${marker} ${cleaned}`;
    }

    const joined = lines.join(lineBreak);
    const nextContent = joined.endsWith('\n') ? joined : `${joined}${lineBreak}`;
    if (nextContent === raw) {
      return { written: false, sha256: currentSha };
    }
    atomicWriteUtf8(memoryPath, nextContent);
    return { written: true, sha256: computeUtf8Sha256(nextContent) };
  },

  /**
   * Reads the persisted incremental consolidation cursor for `sessionId` from
   * `<projectPath>/.bot/consolidation-cursors.json` (returns `null` when absent).
   */
  readConsolidationCursor(
    projectPath: string,
    sessionId: string,
  ): PersistedConsolidationCursor | null {
    if (!isExistingDirectory(projectPath) || !sessionId) {
      return null;
    }
    const cursorsPath = getBotConsolidationCursorsPath(projectPath);
    if (!fs.existsSync(cursorsPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(cursorsPath, 'utf8')) as Record<string, unknown>;
      const entry = parsed?.[sessionId];
      if (!entry || typeof entry !== 'object') {
        return null;
      }
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.processedCount !== 'number'
        || !Number.isSafeInteger(rec.processedCount)
        || rec.processedCount < 0
        || typeof rec.lastMessageKey !== 'string'
      ) {
        console.warn('[BotWorkspaceStore] Ignored invalid consolidation cursor position:', { cursorsPath, sessionId });
        return null;
      }
      const parsedPending = parsePersistedPendingConsolidation(rec.pending);
      if (parsedPending.rejection) {
        // The cursor position is kept; only the unusable checkpoint is dropped so the consolidator
        // re-distills the delta instead of replaying (or tripping over) corrupt data.
        console.warn('[BotWorkspaceStore] Ignored invalid pending consolidation checkpoint:', {
          cursorsPath,
          sessionId,
          reason: parsedPending.rejection,
        });
      }
      const consecutiveFailures = typeof rec.consecutiveFailures === 'number'
        && Number.isSafeInteger(rec.consecutiveFailures)
        && rec.consecutiveFailures > 0
        ? rec.consecutiveFailures
        : undefined;
      return {
        processedCount: rec.processedCount,
        lastMessageKey: rec.lastMessageKey,
        updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : 0,
        ...(parsedPending.pending ? { pending: parsedPending.pending } : {}),
        ...(consecutiveFailures !== undefined ? { consecutiveFailures } : {}),
      };
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to read consolidation-cursors.json:', {
        cursorsPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  /**
   * Persists the incremental consolidation cursor (and optional in-flight extraction checkpoint)
   * for `sessionId` atomically into `<projectPath>/.bot/consolidation-cursors.json`.
   */
  writeConsolidationCursor(
    projectPath: string,
    sessionId: string,
    cursor: PersistedConsolidationCursor,
    writeOptions: { throwOnError?: boolean } = {},
  ): boolean {
    if (!isExistingDirectory(projectPath) || !sessionId) {
      return false;
    }
    ensureGitExcludeForBotDir(projectPath);
    const cursorsPath = getBotConsolidationCursorsPath(projectPath);
    let current: Record<string, PersistedConsolidationCursor> = {};
    if (fs.existsSync(cursorsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cursorsPath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          current = parsed as Record<string, PersistedConsolidationCursor>;
        }
      } catch (error) {
        console.warn('[BotWorkspaceStore] Overwriting corrupt consolidation-cursors.json:', {
          cursorsPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    current[sessionId] = cursor;
    const keys = Object.keys(current);
    if (keys.length > 200) {
      keys
        .sort((a, b) => (current[a]?.updatedAtMs ?? 0) - (current[b]?.updatedAtMs ?? 0))
        .slice(0, keys.length - 200)
        .forEach((staleKey) => {
          delete current[staleKey];
        });
    }
    try {
      atomicWriteUtf8(cursorsPath, `${JSON.stringify(current, null, 2)}\n`);
      return true;
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to write consolidation-cursors.json:', {
        cursorsPath,
        error: error instanceof Error ? error.message : String(error),
      });
      if (writeOptions.throwOnError) {
        throw error;
      }
      return false;
    }
  },

  /**
   * Deletes a session's persisted consolidation cursor (e.g. when the session is cleared or deleted).
   */
  deleteConsolidationCursor(projectPath: string, sessionId: string): boolean {
    if (!isExistingDirectory(projectPath) || !sessionId) {
      return false;
    }
    const cursorsPath = getBotConsolidationCursorsPath(projectPath);
    if (!fs.existsSync(cursorsPath)) {
      return false;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(cursorsPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !(sessionId in parsed)) {
        return false;
      }
      const next = { ...(parsed as Record<string, unknown>) };
      delete next[sessionId];
      atomicWriteUtf8(cursorsPath, `${JSON.stringify(next, null, 2)}\n`);
      return true;
    } catch (error) {
      console.warn('[BotWorkspaceStore] Failed to delete cursor from consolidation-cursors.json:', {
        cursorsPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },

  /**
   * Removes the `<projectPath>/.bot` metadata/cache directory (`AGENTS.md`, `MEMORY.md`, `STATE.md`,
   * `episodes/`, `knowledge/`, `ledger.jsonl`, `index.db`, `consolidation-cursors.json`) while strictly
   * leaving repository root files (including root `AGENTS.md`) untouched. Returns `true` when `.bot`
   * existed and was removed, `false` when the workspace exists but has no `.bot` directory, and
   * throws if the workspace directory itself is offline/inaccessible so deletion surfaces
   * a clear warning instead of silently claiming cleanup succeeded.
   */
  removeWorkspaceMetaDir(projectPath: string): boolean {
    if (!isExistingDirectory(projectPath)) {
      throw new Error(`Workspace directory is unavailable or offline: ${projectPath}`);
    }
    const botDirPath = path.join(projectPath, BOT_DIR_NAME);
    if (!fs.existsSync(botDirPath)) {
      return false;
    }
    fs.rmSync(botDirPath, { recursive: true, force: true });
    return true;
  },
};
