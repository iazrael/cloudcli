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

const BLOCK_RULES = [
  {
    name: 'pm2-mutate',
    pattern: /^pm2\s+(?:restart|reload|stop|delete|kill|scale|reset)\b/,
    detail: '变更生产 PM2 进程状态',
  },
  {
    name: 'pkg-deploy',
    pattern: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?deploy\b/,
    detail: '执行生产部署命令',
  },
  {
    name: 'deploy-script',
    pattern: /^node\s+[^\n]*scripts\/(?:deploy|self-update)\.mjs\b/,
    detail: '直接运行部署/自更新脚本',
  },
  {
    name: 'update-api',
    pattern: /^(?:curl|wget|http|xh|node\s+-e|python3?\s+-c)\b[\s\S]*\/api\/system\/update\b/,
    detail: '调用 /api/system/update 触发线上更新',
  },
];

function isObj(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripLeadingPrefixes(segment) {
  let current = segment.trim().replace(/^[({]+\s*/, '');
  for (;;) {
    const envMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(current);
    if (envMatch) {
      current = current.slice(envMatch[0].length);
      continue;
    }
    const wrapperMatch = /^(?:env|sudo)\s+(?:-\S+\s+)*/.exec(current);
    if (wrapperMatch) {
      current = current.slice(wrapperMatch[0].length);
      continue;
    }
    break;
  }
  return current;
}

function findBlockedRule(command) {
  const segments = command.split(/&&|\|\||[;|\n`]|\$\(/);
  for (const rawSegment of segments) {
    const normalized = stripLeadingPrefixes(rawSegment);
    if (!normalized) continue;
    for (const rule of BLOCK_RULES) {
      if (rule.pattern.test(normalized)) {
        return rule;
      }
    }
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
