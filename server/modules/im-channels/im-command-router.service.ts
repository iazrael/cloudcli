/**
 * Unified IM Slash & Skills command router (§4 of Bot接入IM方案.md).
 *
 * Handles:
 * - Cross-platform inbound preprocessing: strips optional leading `@Bot` / `<@U...>`
 *   mention and strips ALL leading whitespace (` `, `\t`, `\u00a0`, `\u3000`) before
 *   prefix matching so Slack users can type ` /new` or ` /commit` to bypass Slack's
 *   client-side `/` interception, alongside `!cmd` and direct `/cmd`.
 * - Path preservation: leaves Unix/API paths (`/Users/...`, `/api/...`, `/tmp/...`)
 *   as ordinary user prompts.
 * - Four-tier routing:
 *   L1: IM control commands (`help`, `skills`, `status`, `stop`, `new`, `clear`)
 *   L2: Whitelisted engine native commands (`compact` gated by `supportsCompaction`)
 *   L3: Dynamically validated Provider Skills via `providerSkillsService.listSkills`
 *   Unmatched explicit commands: immediate helpful error (never raw-forwarded to CLI).
 *
 * Consumers: `im-conversation-router.service.ts` and unit tests.
 */

import { commandsService } from '@/modules/commands/index.js';
import {
  providerCapabilitiesService,
  providerSkillsService,
} from '@/modules/providers/index.js';
import type { LLMProvider } from '@/shared/types.js';

export type ImControlCommandName = 'help' | 'skills' | 'status' | 'stop' | 'new' | 'clear';

export type ImCommandRouteResult =
  | { kind: 'control'; command: ImControlCommandName; args: string }
  | { kind: 'web_only'; command: string; replyText: string }
  | { kind: 'side_question'; question: string }
  | { kind: 'engine_passthrough'; canonicalPrompt: string; allowSlashPassthrough: true; commandName: string }
  | { kind: 'skill_passthrough'; canonicalPrompt: string; allowSlashPassthrough: true; skillCommand: string }
  | { kind: 'custom_command_expanded'; expandedPrompt: string; commandName: string }
  | { kind: 'unknown_command'; rawName: string; replyText: string }
  | { kind: 'plain_prompt'; promptText: string };

const CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  'help',
  'skills',
  'status',
  'stop',
  'new',
  'clear',
]);

const WEB_ONLY_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  'config',
  'memory',
  'models',
  'cost',
]);

const UNIX_OR_API_PATH_ROOTS: ReadonlySet<string> = new Set([
  'api',
  'applications',
  'bin',
  'dev',
  'etc',
  'home',
  'library',
  'mnt',
  'opt',
  'private',
  'proc',
  'root',
  'sbin',
  'srv',
  'sys',
  'system',
  'tmp',
  'users',
  'usr',
  'var',
  'volumes',
]);

/**
 * Preprocesses raw IM text by stripping an optional leading `@Bot` / `<@U...>`
 * mention (in group contexts) and removing all leading whitespace (ASCII spaces,
 * tabs, NBSP `\u00a0`, fullwidth space `\u3000`).
 *
 * Consumers: `im-command-router.service.ts` and unit tests.
 */
export function preprocessImCommandInput(
  rawText: string,
  options: { stripLeadingMention?: boolean } = {},
): string {
  let text = rawText.replace(/^[\s\u00a0\u3000]+/, '');
  if (options.stripLeadingMention) {
    text = text.replace(/^(?:<@[A-Z0-9_-]+>|@[\w.-]+)[:,]?[\s\u00a0\u3000]+/i, '');
    text = text.replace(/^[\s\u00a0\u3000]+/, '');
  }
  return text;
}

function isLikelyPath(commandToken: string, fullPreprocessed: string): boolean {
  const lower = commandToken.toLowerCase();
  if (UNIX_OR_API_PATH_ROOTS.has(lower)) {
    return true;
  }
  // Multi-segment filesystem/URL paths like `/src/modules/bots` (contains another `/` before whitespace)
  const firstWord = fullPreprocessed.split(/[\s\u00a0\u3000]/, 1)[0] ?? '';
  if (firstWord.startsWith('/') && firstWord.slice(1).includes('/')) {
    return true;
  }
  return false;
}

export type ImCommandRouterDependencies = {
  listProviderSkills?: (
    provider: LLMProvider,
    workspacePath: string,
  ) => Promise<Array<{ name: string; command: string; description?: string }>>;
  listCustomCommands?: (
    workspacePath: string,
  ) => Promise<Array<{ name: string; path: string; description?: string }>>;
  expandCustomCommand?: (input: {
    commandPath: string;
    rawArgs: string;
    projectPath: string;
  }) => Promise<{ content: string }>;
  getProviderCapabilities?: (provider: LLMProvider) => {
    supportsCompaction: boolean;
    supportsContextClearing: boolean;
    supportsSideQuestions?: boolean;
  };
};

/**
 * Creates the IM command & Skills router.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImCommandRouter(dependencies: ImCommandRouterDependencies = {}) {
  const listSkills = dependencies.listProviderSkills
    ?? (async (provider: LLMProvider, workspacePath: string) => {
      try {
        const skills = await providerSkillsService.listProviderSkills(provider, { workspacePath });
        return skills.map((skill) => ({
          name: skill.name,
          command: skill.command,
          description: skill.description,
        }));
      } catch (error) {
        console.warn('[ImCommandRouter] Failed to list provider skills:', {
          provider,
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    });

  const listCustomCommands = dependencies.listCustomCommands
    ?? (async (workspacePath: string) => {
      try {
        const entries = await commandsService.listCustomCommands(workspacePath);
        return entries.map((entry) => ({
          name: entry.name,
          path: entry.path,
          description: entry.description,
        }));
      } catch (error) {
        console.warn('[ImCommandRouter] Failed to list custom commands:', {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    });

  const expandCustomCommand = dependencies.expandCustomCommand
    ?? (async (input: { commandPath: string; rawArgs: string; projectPath: string }) => {
      const expanded = await commandsService.expandCustomCommand({
        commandPath: input.commandPath,
        rawArgs: input.rawArgs,
        projectPath: input.projectPath,
      });
      return { content: expanded.content };
    });

  const getCapabilities = (provider: LLMProvider) => {
    if (dependencies.getProviderCapabilities) {
      const caps = dependencies.getProviderCapabilities(provider);
      return {
        supportsCompaction: caps.supportsCompaction,
        supportsContextClearing: caps.supportsContextClearing,
        supportsSideQuestions: caps.supportsSideQuestions ?? false,
      };
    }
    const caps = providerCapabilitiesService.getProviderCapabilities(provider);
    return {
      supportsCompaction: caps.supportsCompaction,
      supportsContextClearing: caps.supportsContextClearing,
      supportsSideQuestions: caps.supportsSideQuestions,
    };
  };

  return {
    listSkills,
    listCustomCommands,
    getCapabilities,

    async route(input: {
      rawText: string;
      provider: LLMProvider;
      workspacePath: string;
      stripLeadingMention?: boolean;
    }): Promise<ImCommandRouteResult> {
      const preprocessed = preprocessImCommandInput(input.rawText, {
        stripLeadingMention: input.stripLeadingMention,
      });
      if (!preprocessed) {
        return { kind: 'plain_prompt', promptText: '' };
      }

      const prefix = preprocessed[0];
      if (prefix !== '/' && prefix !== '!') {
        return { kind: 'plain_prompt', promptText: input.rawText.trim() };
      }

      const match = /^([/!])([A-Za-z][A-Za-z0-9:_-]*)(?:[\s\u00a0\u3000]+([\s\S]*))?$/.exec(preprocessed);
      if (!match) {
        return { kind: 'plain_prompt', promptText: input.rawText.trim() };
      }

      const [, matchedPrefix, rawName, rawArgs = ''] = match;
      const args = rawArgs.trim();

      if (matchedPrefix === '/' && isLikelyPath(rawName, preprocessed)) {
        return { kind: 'plain_prompt', promptText: input.rawText.trim() };
      }

      const lowerName = rawName.toLowerCase();

      // L1: IM control commands
      if (CONTROL_COMMANDS.has(lowerName)) {
        return {
          kind: 'control',
          command: lowerName as ImControlCommandName,
          args,
        };
      }

      // Web-only modal built-in commands
      if (WEB_ONLY_BUILTIN_COMMANDS.has(lowerName)) {
        return {
          kind: 'web_only',
          command: lowerName,
          replyText: `\`/${lowerName}\` 仅支持在 CloudCLI 网页端操作。你可以发送 \` /status\` 或 \`!status\` 查看当前会话与权限摘要。`,
        };
      }

      // L2: Whitelisted engine native commands (`compact`, `btw`)
      if (lowerName === 'compact') {
        const caps = getCapabilities(input.provider);
        if (!caps.supportsCompaction) {
          return {
            kind: 'web_only',
            command: 'compact',
            replyText: `当前引擎 (${input.provider}) 不支持 \`/compact\` 上下文压缩，请发送 \` /new\` 或 \`!new\` 开启新会话。`,
          };
        }
        return {
          kind: 'engine_passthrough',
          canonicalPrompt: args ? `/compact ${args}` : '/compact',
          allowSlashPassthrough: true,
          commandName: 'compact',
        };
      }

      if (lowerName === 'btw') {
        if (!args) {
          return {
            kind: 'web_only',
            command: 'btw',
            replyText: '请在 `/btw` 后输入旁问内容，例如：` /btw 这个模块的核心入口在哪里？`',
          };
        }
        const caps = getCapabilities(input.provider);
        if (!caps.supportsSideQuestions) {
          return {
            kind: 'web_only',
            command: 'btw',
            replyText: `当前引擎 (${input.provider}) 不支持 \`/btw\` 旁问功能。`,
          };
        }
        return {
          kind: 'side_question',
          question: args,
        };
      }

      // L3: Dynamically validated Provider Skills
      const skills = await listSkills(input.provider, input.workspacePath);
      const matchedSkill = skills.find((skill) => {
        const normalizedSkillCmd = skill.command.replace(/^\//, '').toLowerCase();
        return normalizedSkillCmd === lowerName || skill.name.toLowerCase() === lowerName;
      });
      if (matchedSkill) {
        const canonicalCmd = matchedSkill.command.startsWith('/')
          ? matchedSkill.command
          : `/${matchedSkill.command}`;
        return {
          kind: 'skill_passthrough',
          canonicalPrompt: args ? `${canonicalCmd} ${args}` : canonicalCmd,
          allowSlashPassthrough: true,
          skillCommand: canonicalCmd,
        };
      }

      // L4: Custom Markdown commands (`.claude/commands/*.md` & `~/.claude/commands/*.md`)
      const customCommands = await listCustomCommands(input.workspacePath);
      const matchedCustom = customCommands.find(
        (cmd) => cmd.name.replace(/^\//, '').toLowerCase() === lowerName,
      );
      if (matchedCustom) {
        try {
          const expanded = await expandCustomCommand({
            commandPath: matchedCustom.path,
            rawArgs: args,
            projectPath: input.workspacePath,
          });
          const expandedPrompt = expanded.content.trim();
          if (expandedPrompt) {
            return {
              kind: 'custom_command_expanded',
              expandedPrompt,
              commandName: matchedCustom.name,
            };
          }
        } catch (error) {
          console.warn('[ImCommandRouter] Failed to expand custom command:', {
            command: matchedCustom.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return {
        kind: 'unknown_command',
        rawName,
        replyText: `未找到指令或 Skill \`${matchedPrefix}${rawName}\`。请发送 \` /help\` 或 \`!help\` 查看当前可用指令与 Skills。`,
      };
    },
  };
}

export type ImCommandRouter = ReturnType<typeof createImCommandRouter>;
