#!/usr/bin/env node
/**
 * PreToolUse production command guard for Antigravity & Claude Code.
 *
 * Blocks commands that restart/disrupt production PM2 (`cloudcli`, port 3030),
 * invoke deploy/self-update scripts, or trigger `/api/system/update`.
 * Always exits 0 (Antigravity fails open on non-zero exit codes).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PM2_MUTATE_SUBCOMMANDS = new Set([
  'restart',
  'reload',
  'gracefulreload',
  'startorrestart',
  'startorreload',
  'stop',
  'delete',
  'kill',
  'scale',
  'reset',
]);

const PM2_VALUE_FLAGS = new Set([
  '-n',
  '--name',
  '--namespace',
  '--pid',
  '--uid',
  '--gid',
  '--cwd',
  '-l',
  '--log',
  '-o',
  '--output',
  '-e',
  '--error',
  '--env',
]);

const PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const PKG_VALUE_FLAGS = new Set([
  '--prefix',
  '-C',
  '--dir',
  '--cwd',
  '--filter',
  '-F',
  '--workspace',
  '-w',
  '--config',
  '--userconfig',
  '--loglevel',
  '--registry',
]);

const JS_RUNTIMES = new Set(['node', 'tsx', 'ts-node', 'bun', 'deno']);
const HTTP_CLIENTS = new Set(['curl', 'wget', 'http', 'xh']);
const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DEPLOY_SCRIPT_RE = /(?:^|[\\/])scripts[\\/](?:deploy|self-update)\.mjs(?:\b|$)/;
const UPDATE_API_RE = /\/api\/system\/update(?:\b|[/?#])/;

const RULES = {
  pm2Mutate: {
    name: 'pm2-mutate',
    detail: '变更生产 PM2 进程状态',
  },
  pkgDeploy: {
    name: 'pkg-deploy',
    detail: '执行生产部署命令',
  },
  deployScript: {
    name: 'deploy-script',
    detail: '直接运行部署/自更新脚本',
  },
  updateApi: {
    name: 'update-api',
    detail: '调用 /api/system/update 触发线上更新',
  },
};

function isObj(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeExecutableName(token) {
  const unquoted = token.replace(/\\/g, '/');
  return path.posix.basename(unquoted).replace(/\.(?:exe|cmd|bat)$/i, '');
}

/**
 * Quote-aware shell parser that splits a command string into top-level command
 * token arrays while also extracting embedded `$(...)` and `` `...` `` command
 * substitutions (outside single quotes) for recursive inspection.
 */
function parseShellCommands(input) {
  const commands = [];
  const nestedScripts = [];
  let currentTokens = [];
  let currentToken = '';
  let hasToken = false;
  let quote = null; // null | "'" | '"'

  const flushToken = () => {
    if (hasToken) {
      currentTokens.push(currentToken);
      currentToken = '';
      hasToken = false;
    }
  };

  const flushCommand = () => {
    flushToken();
    if (currentTokens.length > 0) {
      commands.push(currentTokens);
      currentTokens = [];
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentToken += ch;
        hasToken = true;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          currentToken += next;
          hasToken = true;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '$' && input[i + 1] === '(') {
        const extracted = extractCommandSubstitution(input, i + 2);
        if (extracted) {
          nestedScripts.push(extracted.content);
          currentToken += input.slice(i, extracted.endIndex + 1);
          hasToken = true;
          i = extracted.endIndex;
          continue;
        }
      }
      if (ch === '`') {
        const extracted = extractBacktickSubstitution(input, i + 1);
        if (extracted) {
          nestedScripts.push(extracted.content);
          currentToken += input.slice(i, extracted.endIndex + 1);
          hasToken = true;
          i = extracted.endIndex;
          continue;
        }
      }
      currentToken += ch;
      hasToken = true;
      continue;
    }

    // Unquoted mode
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next !== '\n') {
        currentToken += next;
        hasToken = true;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === '$' && input[i + 1] === '(') {
      const extracted = extractCommandSubstitution(input, i + 2);
      if (extracted) {
        nestedScripts.push(extracted.content);
        currentToken += input.slice(i, extracted.endIndex + 1);
        hasToken = true;
        i = extracted.endIndex;
        continue;
      }
    }

    if (ch === '`') {
      const extracted = extractBacktickSubstitution(input, i + 1);
      if (extracted) {
        nestedScripts.push(extracted.content);
        currentToken += input.slice(i, extracted.endIndex + 1);
        hasToken = true;
        i = extracted.endIndex;
        continue;
      }
    }

    if (ch === '#' && !hasToken && currentTokens.length === 0) {
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '\n' || ch === ';') {
      flushCommand();
      continue;
    }

    if (ch === '&' || ch === '|') {
      if (input[i + 1] === ch || (ch === '|' && input[i + 1] === '&')) {
        i += 1;
      }
      flushCommand();
      continue;
    }

    if (ch === '(' || ch === ')') {
      flushCommand();
      continue;
    }

    if ((ch === '{' || ch === '}') && !hasToken) {
      if (ch === '}') {
        flushCommand();
      }
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    currentToken += ch;
    hasToken = true;
  }

  flushCommand();
  return { commands, nestedScripts };
}

function extractCommandSubstitution(input, startIndex) {
  let depth = 1;
  let quote = null;
  for (let i = startIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { content: input.slice(startIndex, i), endIndex: i };
      }
    }
  }
  return null;
}

function extractBacktickSubstitution(input, startIndex) {
  for (let i = startIndex; i < input.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] === '`') {
      return { content: input.slice(startIndex, i), endIndex: i };
    }
  }
  return null;
}

function findFirstSubcommand(args, valueFlags) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      return { subcommand: args[i + 1] ?? null, index: i + 1 };
    }
    if (arg.startsWith('-')) {
      if (valueFlags.has(arg) && !arg.includes('=')) {
        i += 1;
      }
      continue;
    }
    return { subcommand: arg, index: i };
  }
  return { subcommand: null, index: -1 };
}

function evaluateSingleCommandTokens(tokens, depth) {
  if (depth > 6 || tokens.length === 0) return null;

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (ENV_ASSIGNMENT_RE.test(token)) {
      i += 1;
      continue;
    }

    const bin = normalizeExecutableName(token);

    if (bin === 'env') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-u' || arg === '-C' || arg === '--unset' || arg === '--chdir') {
          i += 2;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          const splitArg = tokens[i + 1];
          if (splitArg) {
            const nested = findBlockedRule(splitArg, depth + 1);
            if (nested) return nested;
          }
          i += 2;
          continue;
        }
        if (arg.startsWith('--split-string=')) {
          const nested = findBlockedRule(arg.slice('--split-string='.length), depth + 1);
          if (nested) return nested;
          i += 1;
          continue;
        }
        if (arg.startsWith('-S') && arg.length > 2) {
          const splitArg = arg.startsWith('-S=') ? arg.slice(3) : arg.slice(2);
          const nested = findBlockedRule(splitArg, depth + 1);
          if (nested) return nested;
          i += 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (bin === 'sudo') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U'].includes(arg)) {
          i += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (bin === 'command') {
      i += 1;
      let inspectOnly = false;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (/^-[a-zA-Z]*[vV][a-zA-Z]*$/.test(arg)) {
          inspectOnly = true;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      if (inspectOnly) return null;
      continue;
    }

    if (bin === 'nohup' || bin === 'time') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (bin === 'exec') {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-a') {
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }

    if (bin === 'npx' || bin === 'pnpx' || bin === 'bunx') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-c' || arg === '--call') {
          const script = tokens[i + 1];
          if (script) {
            const nested = findBlockedRule(script, depth + 1);
            if (nested) return nested;
          }
          i += 2;
          continue;
        }
        if (arg.startsWith('--call=')) {
          const nested = findBlockedRule(arg.slice('--call='.length), depth + 1);
          if (nested) return nested;
          i += 1;
          continue;
        }
        if (arg.startsWith('-c') && arg.length > 2) {
          const script = arg.startsWith('-c=') ? arg.slice(3) : arg.slice(2);
          const nested = findBlockedRule(script, depth + 1);
          if (nested) return nested;
          i += 1;
          continue;
        }
        if (arg === '-p' || arg === '--package') {
          i += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (SHELL_BINARIES.has(bin)) {
      let sawC = false;
      let j = i + 1;
      while (j < tokens.length) {
        const arg = tokens[j];
        if (arg === '--') {
          j += 1;
          break;
        }
        if (arg === '-o' || arg === '+o') {
          j += 2;
          continue;
        }
        if ((arg.startsWith('-') || arg.startsWith('+')) && arg.length > 1) {
          if (arg.startsWith('-') && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
            sawC = true;
          }
          j += 1;
          continue;
        }
        break;
      }
      if (sawC && j < tokens.length) {
        const nested = findBlockedRule(tokens[j], depth + 1);
        if (nested) return nested;
      }
      return null;
    }

    break;
  }

  if (i >= tokens.length) return null;

  const cmd = normalizeExecutableName(tokens[i]);
  const rest = tokens.slice(i + 1);

  if (cmd === 'pm2') {
    const { subcommand } = findFirstSubcommand(rest, PM2_VALUE_FLAGS);
    if (subcommand && PM2_MUTATE_SUBCOMMANDS.has(subcommand.toLowerCase())) {
      return RULES.pm2Mutate;
    }
    return null;
  }

  if (PKG_MANAGERS.has(cmd)) {
    const { subcommand, index } = findFirstSubcommand(rest, PKG_VALUE_FLAGS);
    if (subcommand === 'deploy') {
      return RULES.pkgDeploy;
    }
    if (subcommand === 'run' || subcommand === 'run-script') {
      const afterRun = rest.slice(index + 1);
      const { subcommand: scriptName } = findFirstSubcommand(afterRun, PKG_VALUE_FLAGS);
      if (scriptName === 'deploy') {
        return RULES.pkgDeploy;
      }
    }
    if (cmd === 'bun') {
      return evaluateRuntimeArgs(rest, 'node');
    }
    return null;
  }

  if (JS_RUNTIMES.has(cmd)) {
    return evaluateRuntimeArgs(rest, 'node');
  }

  if (/^python3?(?:\.\d+)?$/.test(cmd)) {
    return evaluateRuntimeArgs(rest, 'python');
  }

  if (HTTP_CLIENTS.has(cmd)) {
    if (rest.some((arg) => UPDATE_API_RE.test(arg))) {
      return RULES.updateApi;
    }
    return null;
  }

  return null;
}

function evaluateRuntimeArgs(args, runtimeKind) {
  let hasInlineEval = false;
  for (const arg of args) {
    if (runtimeKind === 'node') {
      if (
        arg === '-e'
        || arg === '--eval'
        || arg === '-p'
        || arg === '--print'
        || arg.startsWith('--eval=')
        || arg.startsWith('--print=')
      ) {
        hasInlineEval = true;
      }
      if (DEPLOY_SCRIPT_RE.test(arg)) {
        return RULES.deployScript;
      }
    } else if (runtimeKind === 'python') {
      if (arg === '-c' || /^-[a-zA-Z]*c$/.test(arg)) {
        hasInlineEval = true;
      }
    }
  }

  if (hasInlineEval && args.some((arg) => UPDATE_API_RE.test(arg))) {
    return RULES.updateApi;
  }

  return null;
}

function findBlockedRule(command, depth = 0) {
  if (depth > 6 || !command || !command.trim()) return null;
  const { commands, nestedScripts } = parseShellCommands(command);
  for (const tokens of commands) {
    const matched = evaluateSingleCommandTokens(tokens, depth);
    if (matched) return matched;
  }
  for (const nested of nestedScripts) {
    const matched = findBlockedRule(nested, depth + 1);
    if (matched) return matched;
  }
  return null;
}

export function evaluateCommandGuard(rawInput) {
  if (!isObj(rawInput)) return {};

  let dialect = 'unknown';
  let command = '';

  if (isObj(rawInput.toolCall)) {
    dialect = 'antigravity';
    const args = isObj(rawInput.toolCall.args) ? rawInput.toolCall.args : {};
    if (typeof args.CommandLine === 'string') {
      command = args.CommandLine;
    }
  } else if (typeof rawInput.tool_name === 'string') {
    dialect = 'claude';
    const input = isObj(rawInput.tool_input) ? rawInput.tool_input : {};
    if (typeof input.command === 'string') {
      command = input.command;
    }
  }

  if (dialect === 'unknown' || !command.trim()) return {};

  const matched = findBlockedRule(command);
  if (!matched) return {};

  const reason =
    `[cloudcli-guard] 禁止 AI 代理${matched.detail}。` +
    '生产实例 PM2（cloudcli，端口 3030）的部署与重启只能由用户本人操作，禁止执行或绕过。';

  if (dialect === 'antigravity') {
    return { decision: 'deny', reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function readStdinJsonSafe() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const isDirectRun = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url),
);

if (isDirectRun) {
  const out = evaluateCommandGuard(readStdinJsonSafe());
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
