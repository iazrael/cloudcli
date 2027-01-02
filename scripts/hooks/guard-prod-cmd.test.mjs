import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateCommandGuard } from './guard-prod-cmd.mjs';

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'guard-prod-cmd.mjs');

function agyPayload(CommandLine) {
  return { toolCall: { name: 'run_command', args: { CommandLine } } };
}

function claudePayload(command) {
  return { tool_name: 'Bash', tool_input: { command } };
}

test('blocks dangerous production PM2, deploy, and update commands for Antigravity', () => {
  const blocked = [
    'pm2 restart cloudcli',
    'cd /tmp && pm2 reload cloudcli',
    'PATH="$HOME/bin:$PATH" pm2 stop cloudcli',
    '/opt/homebrew/bin/pm2 restart cloudcli',
    'npx pm2 restart cloudcli',
    'command pm2 reload cloudcli',
    'nohup pm2 stop cloudcli',
    'exec pm2 restart cloudcli',
    'env NODE_ENV=production pm2 restart cloudcli',
    'bash -c "pm2 restart cloudcli"',
    'bash +e -c "pm2 restart cloudcli"',
    '(pm2 kill)',
    '(pnpm run deploy)',
    'env --split-string="pm2 restart cloudcli"',
    'env -S"pm2 restart cloudcli"',
    'npx --call="pm2 restart cloudcli"',
    'npx -c"pm2 restart cloudcli"',
    'sh -lc "/opt/homebrew/bin/pm2 gracefulReload cloudcli"',
    'pm2 --silent restart cloudcli',
    'pm2 --namespace prod startOrRestart ecosystem.config.cjs',
    'pm2 startOrReload ecosystem.config.cjs',
    'pnpm run deploy',
    'npm run deploy',
    'npm --prefix . run deploy',
    'pnpm -C /tmp/app deploy',
    'node scripts/deploy.mjs --bump',
    'node --experimental-strip-types scripts/self-update.mjs',
    'node --input-type=module -e "fetch(\'http://localhost:3030/api/system/update\', { method: \'POST\' })"',
    'python3 -u -c "import urllib.request; urllib.request.urlopen(\'http://127.0.0.1:3030/api/system/update\')"',
    'curl -X POST http://localhost:3030/api/system/update',
    'echo "$(pm2 restart cloudcli)"',
  ];

  for (const cmd of blocked) {
    const out = evaluateCommandGuard(agyPayload(cmd));
    assert.equal(out.decision, 'deny', `Expected deny for: ${cmd}`);
    assert.match(out.reason, /cloudcli-guard/);
  }
});

test('blocks dangerous production commands for Claude Code with hookSpecificOutput', () => {
  const blocked = [
    'pm2 restart cloudcli',
    'pnpm run deploy',
    'curl http://127.0.0.1:3030/api/system/update',
  ];

  for (const cmd of blocked) {
    const out = evaluateCommandGuard(claudePayload(cmd));
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', `Expected deny for: ${cmd}`);
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /cloudcli-guard/);
  }
});

test('allows read-only pm2 inspection, searches, tests, and normal curls', () => {
  const allowed = [
    'pm2 status',
    'pm2 logs cloudcli --lines 20',
    'pm2 jlist',
    'command -v pm2',
    'git grep "pm2 restart"',
    'git commit -m "fix docs\npm2 restart cloudcli"',
    'git commit -m "docs; pnpm run deploy"',
    "echo '$(pm2 restart cloudcli)'",
    'npm test',
    'curl http://localhost:3030/',
    'cat scripts/deploy.mjs',
  ];

  for (const cmd of allowed) {
    assert.deepEqual(evaluateCommandGuard(agyPayload(cmd)), {}, `Expected allow (agy) for: ${cmd}`);
    assert.deepEqual(evaluateCommandGuard(claudePayload(cmd)), {}, `Expected allow (claude) for: ${cmd}`);
  }
});

test('handles empty, unknown, and invalid inputs gracefully', () => {
  assert.deepEqual(evaluateCommandGuard(null), {});
  assert.deepEqual(evaluateCommandGuard({}), {});
  assert.deepEqual(evaluateCommandGuard({ toolCall: { name: 'run_command', args: {} } }), {});
});

test('CLI mode exits 0 and emits valid JSON for deny and invalid stdin', () => {
  const denyRun = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(agyPayload('pm2 restart cloudcli')),
    encoding: 'utf8',
  });
  assert.equal(denyRun.status, 0);
  const parsedDeny = JSON.parse(denyRun.stdout);
  assert.equal(parsedDeny.decision, 'deny');

  const badRun = spawnSync(process.execPath, [scriptPath], {
    input: '{not-json',
    encoding: 'utf8',
  });
  assert.equal(badRun.status, 0);
  assert.deepEqual(JSON.parse(badRun.stdout), {});
});
