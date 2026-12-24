/**
 * Unit tests for `im-command-router.service.ts` (§4 Slash & Skills routing).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createImCommandRouter,
  preprocessImCommandInput,
} from '../im-command-router.service.js';

const router = createImCommandRouter({
  listProviderSkills: async () => [
    { name: 'commit', command: '/commit', description: 'Commit staged changes' },
    { name: 'code-review', command: '/code-review', description: 'Review diff' },
    { name: 'my-plugin:deploy', command: '/my-plugin:deploy', description: 'Deploy plugin' },
  ],
  getProviderCapabilities: (provider) => ({
    supportsCompaction: provider !== 'cursor',
    supportsContextClearing: provider === 'claude' || provider === 'codex',
  }),
});

test('preprocessImCommandInput strips leading spaces, tabs, NBSP, fullwidth spaces, and optional @Bot mentions', () => {
  assert.equal(preprocessImCommandInput('   /new'), '/new');
  assert.equal(preprocessImCommandInput('\u00a0\u3000/commit fix bug'), '/commit fix bug');
  assert.equal(preprocessImCommandInput('\t !stop'), '!stop');
  assert.equal(
    preprocessImCommandInput('  <@U12345>   /code-review HEAD~1', { stripLeadingMention: true }),
    '/code-review HEAD~1',
  );
});

test('L1 control commands work with leading-space slash (Slack workaround), ! prefix, and native / prefix', async () => {
  for (const input of [' /new', '\u3000/new', '!new', '/new']) {
    const res = await router.route({ rawText: input, provider: 'claude', workspacePath: '/tmp/ws' });
    assert.deepEqual(res, { kind: 'control', command: 'new', args: '' });
  }
  const stopRes = await router.route({ rawText: '  /stop', provider: 'claude', workspacePath: '/tmp/ws' });
  assert.deepEqual(stopRes, { kind: 'control', command: 'stop', args: '' });

  const helpRes = await router.route({ rawText: '!help', provider: 'claude', workspacePath: '/tmp/ws' });
  assert.deepEqual(helpRes, { kind: 'control', command: 'help', args: '' });

  const skillsRes = await router.route({ rawText: ' /skills', provider: 'claude', workspacePath: '/tmp/ws' });
  assert.deepEqual(skillsRes, { kind: 'control', command: 'skills', args: '' });
});

test('L2 /compact normalizes to canonical /compact with allowSlashPassthrough=true when supported', async () => {
  const res = await router.route({
    rawText: '  /compact focus on auth',
    provider: 'claude',
    workspacePath: '/tmp/ws',
  });
  assert.deepEqual(res, {
    kind: 'engine_passthrough',
    canonicalPrompt: '/compact focus on auth',
    allowSlashPassthrough: true,
    commandName: 'compact',
  });

  const unsupported = await router.route({
    rawText: '!compact',
    provider: 'cursor',
    workspacePath: '/tmp/ws',
  });
  assert.equal(unsupported.kind, 'web_only');
});

test('L3 registered Provider Skills normalize to canonical leading / with allowSlashPassthrough=true', async () => {
  const res = await router.route({
    rawText: ' /commit --amend',
    provider: 'claude',
    workspacePath: '/tmp/ws',
  });
  assert.deepEqual(res, {
    kind: 'skill_passthrough',
    canonicalPrompt: '/commit --amend',
    allowSlashPassthrough: true,
    skillCommand: '/commit',
  });

  const pluginSkill = await router.route({
    rawText: '!my-plugin:deploy prod',
    provider: 'claude',
    workspacePath: '/tmp/ws',
  });
  assert.deepEqual(pluginSkill, {
    kind: 'skill_passthrough',
    canonicalPrompt: '/my-plugin:deploy prod',
    allowSlashPassthrough: true,
    skillCommand: '/my-plugin:deploy',
  });
});

test('unmatched explicit commands are rejected while Unix/API paths remain ordinary prompts', async () => {
  const login = await router.route({ rawText: ' /login', provider: 'claude', workspacePath: '/tmp/ws' });
  assert.equal(login.kind, 'unknown_command');

  const bogus = await router.route({ rawText: '!nonexistent', provider: 'claude', workspacePath: '/tmp/ws' });
  assert.equal(bogus.kind, 'unknown_command');

  const webOnly = await router.route({ rawText: ' /config', provider: 'claude', workspacePath: '/tmp/ws' });
  assert.equal(webOnly.kind, 'web_only');

  const apiPath = await router.route({
    rawText: '/api/bots 返回 500 怎么查',
    provider: 'claude',
    workspacePath: '/tmp/ws',
  });
  assert.equal(apiPath.kind, 'plain_prompt');

  const unixPath = await router.route({
    rawText: '/Users/azrael/workspaces/cloudcli 看下这个目录',
    provider: 'claude',
    workspacePath: '/tmp/ws',
  });
  assert.equal(unixPath.kind, 'plain_prompt');
});
