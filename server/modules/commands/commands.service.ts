/**
 * Shared custom Markdown command discovery and safe `$ARGUMENTS`/`$1..$N`
 * template expansion service (`.claude/commands/*.md` & `~/.claude/commands/*.md`).
 *
 * Security invariant: strictly restricts reads to `.claude/commands` under
 * either the user's home directory or the target project path, and performs
 * pure text template substitution without executing shell commands.
 *
 * Consumers: `server/modules/commands/commands.routes.ts` and
 * `server/modules/im-channels/im-command-router.service.ts`.
 */

import path from 'node:path';

import { parseFrontMatter } from '@/shared/frontmatter.js';
import { AppError } from '@/shared/utils.js';

export type BuiltInSlashCommand = {
  name: string;
  description: string;
  namespace: 'builtin';
  metadata: { type: 'builtin' };
};

/**
 * CloudCLI's built-in slash commands shared across the Commands routes (listing & help)
 * and the WebSocket chat service (rejecting interactive voice turns that would execute a command).
 */
export const BUILT_IN_SLASH_COMMANDS: readonly BuiltInSlashCommand[] = [
  {
    name: '/help',
    description: 'Show help documentation for Claude Code',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/models',
    description: 'View available models for the current provider',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/clear',
    description: "Clear this session's context and keep its history",
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/cost',
    description: 'Display token usage information',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/memory',
    description: 'Open CLAUDE.md memory file for editing',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/config',
    description: 'Open settings and configuration',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
  {
    name: '/status',
    description: 'Show system status and version information',
    namespace: 'builtin',
    metadata: { type: 'builtin' },
  },
];

export type CustomCommandEntry = {
  name: string;
  path: string;
  relativePath: string;
  description: string;
  namespace: 'project' | 'user';
  metadata: Record<string, unknown>;
};

export type ExpandedCustomCommand = {
  content: string;
  metadata: Record<string, unknown>;
  hasFileIncludes: boolean;
  hasBashCommands: boolean;
};

export type CommandsServiceDependencies = {
  fileSystem: typeof import('node:fs/promises');
  homeDirectory(): string;
};

/**
 * Fills a custom command's `$ARGUMENTS` with `argumentsText` and `$1`, `$2`, …
 * with the matching `args` token; a `$N` with no token is left as written.
 * One pass with a replacer function, so the user's text is inserted literally:
 * `$&`/`$$` in it are not replacement patterns, and a `$1` it contains is not
 * substituted again.
 */
export function substituteCommandArguments(
  template: string,
  argumentsText: string,
  args: unknown[],
): string {
  return template.replace(/\$ARGUMENTS|\$([1-9]\d*)\b/g, (placeholder, position?: string) => {
    if (position === undefined) {
      return argumentsText;
    }
    const value = args[Number(position) - 1];
    return value === undefined ? placeholder : String(value);
  });
}

function isPathStrictlyUnder(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Creates the shared custom-command discovery and expansion service.
 * Consumers: `server/modules/commands/commands.module.ts` and tests.
 */
export function createCommandsService(dependencies: CommandsServiceDependencies) {
  const fs = dependencies.fileSystem;

  const scanCommandsDirectory = async (
    dir: string,
    baseDir: string,
    namespace: 'project' | 'user',
  ): Promise<CustomCommandEntry[]> => {
    const commands: CustomCommandEntry[] = [];
    try {
      await fs.access(dir);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const subCommands = await scanCommandsDirectory(fullPath, baseDir, namespace);
          commands.push(...subCommands);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          try {
            const content = await fs.readFile(fullPath, 'utf8');
            const { data: frontmatter, content: commandContent } = parseFrontMatter(content);
            const relativePath = path.relative(baseDir, fullPath);
            const commandName = '/' + relativePath.replace(/\.md$/, '').replace(/\\/g, '/');
            let description = typeof frontmatter.description === 'string' ? frontmatter.description : '';
            if (!description) {
              const firstLine = commandContent.trim().split('\n')[0] ?? '';
              description = firstLine.replace(/^#+\s*/, '').trim();
            }
            commands.push({
              name: commandName,
              path: fullPath,
              relativePath,
              description,
              namespace,
              metadata: frontmatter,
            });
          } catch (err) {
            console.error(
              `Error parsing command file ${fullPath}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'EACCES') {
        console.error(
          `Error scanning directory ${dir}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return commands;
  };

  return {
    async listCustomCommands(
      projectPath?: string,
      options: { deduplicate?: boolean } = {},
    ): Promise<CustomCommandEntry[]> {
      const all: CustomCommandEntry[] = [];
      if (projectPath) {
        const projectCommandsDir = path.join(projectPath, '.claude', 'commands');
        all.push(...(await scanCommandsDirectory(projectCommandsDir, projectCommandsDir, 'project')));
      }
      const userCommandsDir = path.join(dependencies.homeDirectory(), '.claude', 'commands');
      all.push(...(await scanCommandsDirectory(userCommandsDir, userCommandsDir, 'user')));

      const result = options.deduplicate === false
        ? all
        : (() => {
            const seen = new Set<string>();
            const deduped: CustomCommandEntry[] = [];
            for (const entry of all) {
              const key = entry.name.toLowerCase();
              if (!seen.has(key)) {
                seen.add(key);
                deduped.push(entry);
              }
            }
            return deduped;
          })();

      result.sort((a, b) => a.name.localeCompare(b.name));
      return result;
    },

    async expandCustomCommand(input: {
      commandPath: string;
      rawArgs?: string;
      args?: unknown[];
      projectPath?: string;
    }): Promise<ExpandedCustomCommand> {
      const resolvedPath = path.resolve(input.commandPath);
      const userBase = path.resolve(path.join(dependencies.homeDirectory(), '.claude', 'commands'));
      const projectBase = input.projectPath
        ? path.resolve(path.join(input.projectPath, '.claude', 'commands'))
        : null;

      if (!(isPathStrictlyUnder(userBase, resolvedPath) || (projectBase && isPathStrictlyUnder(projectBase, resolvedPath)))) {
        throw new AppError('Command must be in .claude/commands directory', {
          code: 'COMMAND_ACCESS_DENIED',
          statusCode: 403,
        });
      }

      const content = await fs.readFile(input.commandPath, 'utf8');
      const { data: metadata, content: commandContent } = parseFrontMatter(content);
      const args = input.args
        ?? (typeof input.rawArgs === 'string' && input.rawArgs.trim()
          ? input.rawArgs.trim().split(/\s+/)
          : []);
      const argumentsText = typeof input.rawArgs === 'string' ? input.rawArgs : args.join(' ');
      const processedContent = substituteCommandArguments(commandContent, argumentsText, args);

      return {
        content: processedContent,
        metadata,
        hasFileIncludes: processedContent.includes('@'),
        hasBashCommands: processedContent.includes('!'),
      };
    },
  };
}

export type CommandsService = ReturnType<typeof createCommandsService>;
