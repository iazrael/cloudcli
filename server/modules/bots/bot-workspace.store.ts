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
};
