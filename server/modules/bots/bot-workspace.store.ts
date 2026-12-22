import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { BotWorkingState } from '@/shared/types.js';

const PERSONA_START_MARKER = '<!-- cloudcli-bot:persona:start -->';
const PERSONA_END_MARKER = '<!-- cloudcli-bot:persona:end -->';
const PERSONA_EMPTY_PLACEHOLDER = '<!-- Persona not configured yet. Chat with this Bot to generate one, or edit here directly. -->';
const STATE_EMPTY_PLACEHOLDER = '<!-- none -->';

const BOT_DIR_NAME = '.bot';
const AGENTS_FILENAME = 'AGENTS.md';
const MEMORY_FILENAME = 'MEMORY.md';
const STATE_FILENAME = 'STATE.md';
const EPISODES_DIR_NAME = 'episodes';
const KNOWLEDGE_DIR_NAME = 'knowledge';

/**
 * Resolves the absolute path to a Bot workspace's `AGENTS.md`.
 * Consumed by `bots.service.ts` and tests.
 */
export function getBotAgentsFilePath(projectPath: string): string {
  return path.join(projectPath, AGENTS_FILENAME);
}

/**
 * Resolves the absolute path to a Bot workspace's `MEMORY.md`.
 * Consumed by `bots.service.ts` and tests.
 */
export function getBotMemoryFilePath(projectPath: string): string {
  return path.join(projectPath, MEMORY_FILENAME);
}

/**
 * Resolves the absolute path to a Bot workspace's `.bot/STATE.md`.
 * Consumed by `bots.service.ts` and tests.
 */
export function getBotStateFilePath(projectPath: string): string {
  return path.join(projectPath, BOT_DIR_NAME, STATE_FILENAME);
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
 * Resolves the daily episode Markdown path `<projectPath>/.bot/episodes/YYYY-MM-DD.md`.
 * Consumed by `bot-workspace.store.ts` and tests.
 */
export function getBotEpisodeFilePath(projectPath: string, dateKey: string): string {
  return path.join(getBotEpisodesDirPath(projectPath), `${dateKey}.md`);
}

function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function atomicWriteUtf8(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

function resolveGitExcludePath(projectPath: string): string | null {
  const dotGitPath = path.join(projectPath, '.git');
  try {
    const stat = fs.statSync(dotGitPath);
    if (stat.isDirectory()) {
      return path.join(dotGitPath, 'info', 'exclude');
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match?.[1]) {
        return null;
      }
      const gitDir = path.resolve(projectPath, match[1].trim());
      const commondirFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commondirFile)) {
        const commonRel = fs.readFileSync(commondirFile, 'utf8').trim();
        if (commonRel) {
          return path.resolve(gitDir, commonRel, 'info', 'exclude');
        }
      }
      return path.join(gitDir, 'info', 'exclude');
    }
  } catch {
    return null;
  }
  return null;
}

function ensureGitExcludeForBotDir(projectPath: string): void {
  const excludePath = resolveGitExcludePath(projectPath);
  if (!excludePath) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (lines.includes('.bot/') || lines.includes('.bot')) {
      return;
    }
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}.bot/\n`, 'utf8');
  } catch {
    // Non-fatal: workspace may be read-only or not a writable Git repository.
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
    `# Workbench State — ${botName}`,
    '',
    '> Short-term working state auto-maintained by the Bot.',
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

function parseBulletItem(line: string): { text: string; completed: boolean } | null {
  const trimmed = line.trim();
  const checkboxMatch = trimmed.match(/^[-*]\s+\[([ xX])\]\s+(.+)$/);
  if (checkboxMatch) {
    return {
      completed: checkboxMatch[1].toLowerCase() === 'x',
      text: checkboxMatch[2].trim(),
    };
  }
  const plainMatch = trimmed.match(/^[-*]\s+(.+)$/);
  if (plainMatch) {
    return {
      completed: false,
      text: plainMatch[1].trim(),
    };
  }
  return null;
}

/**
 * Parses `.bot/STATE.md` into structured `BotWorkingState`.
 * Checked goal checkboxes (`- [x] ...`) are treated as completed and omitted from `activeGoals`.
 */
function parseWorkingStateMarkdown(raw: string): BotWorkingState {
  const activeGoals: string[] = [];
  const blockers: string[] = [];
  const wakeupLines: string[] = [];

  let section: 'none' | 'goals' | 'blockers' | 'wakeup' = 'none';

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^##\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^##\s+/, '').trim().toLowerCase();
      if (heading.includes('active goal') || heading.includes('主线目标')) {
        section = 'goals';
      } else if (heading.includes('blocker') || heading.includes('阻塞')) {
        section = 'blockers';
      } else if (heading.includes('wakeup') || heading.includes('唤醒')) {
        section = 'wakeup';
      } else {
        section = 'none';
      }
      continue;
    }

    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) {
      continue;
    }

    if (section === 'goals') {
      const item = parseBulletItem(trimmed);
      if (item && !item.completed && item.text) {
        activeGoals.push(item.text);
      }
    } else if (section === 'blockers') {
      const item = parseBulletItem(trimmed);
      if (item && !item.completed && item.text) {
        blockers.push(item.text);
      }
    } else if (section === 'wakeup') {
      wakeupLines.push(rawLine.trimEnd());
    }
  }

  return {
    activeGoals,
    blockers,
    nextWakeupNote: stripHtmlComments(wakeupLines.join('\n')),
  };
}

/**
 * File-backed Markdown store for a Bot's exclusive workspace (`AGENTS.md`, `MEMORY.md`, `.bot/STATE.md`).
 *
 * All operations are idempotent and safely no-op when `projectPath` does not exist on disk
 * (e.g. unit tests registering virtual project paths).
 *
 * Consumed by `server/modules/bots/bots.service.ts` and tests.
 */
export const botWorkspaceStore = {
  /**
   * Ensures `AGENTS.md`, `MEMORY.md`, and `.bot/STATE.md` exist in a Bot's workspace directory
   * without overwriting any pre-existing user files.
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
   * Reads the Bot's persona from `<projectPath>/AGENTS.md` when present.
   * Returns `null` when the workspace directory or `AGENTS.md` does not exist.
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
    } catch {
      return null;
    }
  },

  /**
   * Persists the Bot's persona into `<projectPath>/AGENTS.md`, preserving any surrounding
   * repository instructions outside the managed persona markers.
   */
  writePersona(projectPath: string, botName: string, soulPrompt: string): boolean {
    if (!isExistingDirectory(projectPath)) {
      return false;
    }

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
   * Reads the Bot's short-term workbench state from `<projectPath>/.bot/STATE.md` when present.
   * Returns `null` when the workspace directory or `.bot/STATE.md` does not exist.
   */
  readWorkingState(projectPath: string): BotWorkingState | null {
    if (!isExistingDirectory(projectPath)) {
      return null;
    }
    const statePath = getBotStateFilePath(projectPath);
    if (!fs.existsSync(statePath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(statePath, 'utf8');
      return parseWorkingStateMarkdown(raw);
    } catch {
      return null;
    }
  },

  /**
   * Persists the Bot's short-term workbench state to `<projectPath>/.bot/STATE.md`.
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
      trigger: 'idle' | 'clear' | 'rotation';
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
    } catch {
      return [];
    }

    const results: Array<{ dateKey: string; heading: string; summary: string }> = [];
    let usedChars = 0;

    for (const filename of filenames) {
      const dateKey = filename.slice(0, 10);
      let raw = '';
      try {
        raw = fs.readFileSync(path.join(episodesDir, filename), 'utf8');
      } catch {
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
   * Appends newly extracted durable facts into `<projectPath>/MEMORY.md` with case-insensitive
   * deduplication, never modifying `AGENTS.md`.
   */
  appendMemoryFacts(
    projectPath: string,
    botName: string,
    facts: Array<{ content: string; category?: string }>,
  ): number {
    if (!isExistingDirectory(projectPath) || facts.length === 0) {
      return 0;
    }

    const memoryPath = getBotMemoryFilePath(projectPath);
    let content = fs.existsSync(memoryPath)
      ? fs.readFileSync(memoryPath, 'utf8')
      : buildInitialMemoryContent(botName);

    const existingNormalized = new Set(
      content
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*]\s+/, '').trim().toLowerCase())
        .filter(Boolean),
    );

    const freshPrefLines: string[] = [];
    const freshDecisionLines: string[] = [];

    for (const fact of facts) {
      const cleaned = fact.content.replace(/\r?\n+/g, ' ').trim();
      if (!cleaned) {
        continue;
      }
      const key = cleaned.toLowerCase();
      if (existingNormalized.has(key)) {
        continue;
      }
      existingNormalized.add(key);
      if (fact.category === 'preference') {
        freshPrefLines.push(`- ${cleaned}`);
      } else {
        freshDecisionLines.push(`- ${cleaned}`);
      }
    }

    const insertedCount = freshPrefLines.length + freshDecisionLines.length;
    if (insertedCount === 0) {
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
   * Reads a compact summary of durable facts from `<projectPath>/MEMORY.md`.
   */
  readMemorySummary(projectPath: string, maxChars = 600): string {
    if (!isExistingDirectory(projectPath)) {
      return '';
    }
    const memoryPath = getBotMemoryFilePath(projectPath);
    if (!fs.existsSync(memoryPath)) {
      return '';
    }
    try {
      const raw = fs.readFileSync(memoryPath, 'utf8');
      const items = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[-*]\s+/.test(line))
        .map((line) => line.replace(/^[-*]\s+/, '').trim())
        .filter(Boolean);
      if (items.length === 0) {
        return '';
      }
      const lines: string[] = [];
      let total = 0;
      for (const item of items) {
        const bullet = `- ${item}`;
        if (total + bullet.length > maxChars && lines.length > 0) {
          break;
        }
        lines.push(bullet);
        total += bullet.length + 1;
      }
      return lines.join('\n');
    } catch {
      return '';
    }
  },
};
