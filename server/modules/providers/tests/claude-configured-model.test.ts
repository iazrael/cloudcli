import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import { readClaudeConfiguredModel } from '@/modules/providers/list/claude/claude-configured-model.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

let configDirectory: string;
let projectDirectory: string;
let managedSettingsPath: string;
let savedConfigDirectory: string | undefined;
let savedEnvironmentModel: string | undefined;

const writeJson = async (filePath: string, value: unknown) => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value));
};
const writeRemoteSettings = (value: unknown) => writeJson(path.join(configDirectory, 'remote-settings.json'), value);
const writeManagedSettings = (value: unknown) => writeJson(managedSettingsPath, value);
const writeUserSettings = (value: unknown) => writeJson(path.join(configDirectory, 'settings.json'), value);
const writeProjectSettings = (value: unknown) => writeJson(path.join(projectDirectory, '.claude', 'settings.json'), value);
const writeLocalSettings = (value: unknown) => writeJson(path.join(projectDirectory, '.claude', 'settings.local.json'), value);

beforeEach(async () => {
  configDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-configured-model-home-'));
  projectDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-configured-model-project-'));
  managedSettingsPath = path.join(configDirectory, 'managed', 'managed-settings.json');
  savedConfigDirectory = process.env.CLAUDE_CONFIG_DIR;
  savedEnvironmentModel = process.env.ANTHROPIC_MODEL;
  process.env.CLAUDE_CONFIG_DIR = configDirectory;
  delete process.env.ANTHROPIC_MODEL;
});

afterEach(async () => {
  if (savedConfigDirectory === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDirectory;
  if (savedEnvironmentModel === undefined) delete process.env.ANTHROPIC_MODEL;
  else process.env.ANTHROPIC_MODEL = savedEnvironmentModel;
  await rm(configDirectory, { recursive: true, force: true });
  await rm(projectDirectory, { recursive: true, force: true });
});

test('nothing configured means no model of the user\'s own', async () => {
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), undefined);

  await writeUserSettings({ permissions: { allow: [] } });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), undefined);
});

test('the model of the user settings file is the configured one', async () => {
  await writeUserSettings({ model: 'my-gateway-model' });

  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), 'my-gateway-model');
  assert.equal(await readClaudeConfiguredModel(undefined, {}, managedSettingsPath), 'my-gateway-model');
});

test('a project\'s settings win over the user\'s, and its local file over its shared one', async () => {
  await writeUserSettings({ model: 'user-model' });
  await writeProjectSettings({ model: 'project-model' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), 'project-model');

  await writeLocalSettings({ model: 'local-model' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), 'local-model');
});

test('managed and remote settings take precedence over project and user settings', async () => {
  await writeUserSettings({ model: 'user-model' });
  await writeProjectSettings({ model: 'project-model' });
  await writeLocalSettings({ model: 'local-model' });
  await writeManagedSettings({ model: 'managed-model' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), 'managed-model');

  await writeRemoteSettings({ model: 'remote-model' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), 'remote-model');

  await writeLocalSettings({ env: { ANTHROPIC_MODEL: 'local-env-model' } });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }, managedSettingsPath),
    'local-env-model',
  );

  await writeManagedSettings({ model: 'managed-model', env: { ANTHROPIC_MODEL: 'managed-env-model' } });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }, managedSettingsPath),
    'managed-env-model',
  );

  await writeRemoteSettings({ model: 'remote-model', env: { ANTHROPIC_MODEL: 'remote-env-model' } });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }, managedSettingsPath),
    'remote-env-model',
  );
});

test('ANTHROPIC_MODEL wins over a settings model, and the settings env block over the inherited one', async () => {
  await writeUserSettings({ model: 'settings-model' });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }, managedSettingsPath),
    'inherited-model',
  );

  await writeUserSettings({ model: 'settings-model', env: { ANTHROPIC_MODEL: 'settings-env-model' } });
  assert.equal(
    await readClaudeConfiguredModel(projectDirectory, { ANTHROPIC_MODEL: 'inherited-model' }, managedSettingsPath),
    'settings-env-model',
  );
});

test('a file that cannot be read as settings configures nothing', async () => {
  await mkdir(configDirectory, { recursive: true });
  await writeFile(path.join(configDirectory, 'settings.json'), '{ not json');
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), undefined);

  await writeUserSettings({ model: 42, env: 'nope' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), undefined);

  await writeUserSettings({ model: ' default ' });
  assert.equal(await readClaudeConfiguredModel(projectDirectory, {}, managedSettingsPath), undefined);
});

async function startTurn(
  model: string | undefined,
  extraOptions: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  let started: Record<string, unknown> | null = null;
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    started = options as Record<string, unknown>;
    void (async () => {
      for await (const _message of prompt) { /* drain stdin */ }
    })();
    const iterator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'native-configured-model' };
      yield {
        type: 'result', subtype: 'success', session_id: 'native-configured-model', is_error: false, result: 'ok',
      };
    })();
    return Object.assign(iterator, { interrupt: async () => {}, stopTask: async () => {} }) as never;
  };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  const writer = { send: (_message: NormalizedMessage) => {}, userId: null };

  await queryClaudeSDK(
    'hello',
    { sessionId: `app-configured-model-${model}-${String(extraOptions.effort ?? 'none')}`, cwd: projectDirectory, model, ...extraOptions },
    writer as never,
    context,
  );
  assert.ok(started, 'the SDK was never started');
  return started;
}

test('a chat turn on "Default" starts the CLI with the model from the user\'s settings and keeps effort', async () => {
  await writeUserSettings({ model: 'my-gateway-model' });

  assert.equal((await startTurn('default')).model, 'my-gateway-model');
  assert.equal((await startTurn(undefined)).model, 'my-gateway-model');
  assert.equal((await startTurn('sonnet')).model, 'sonnet');

  const withEffort = await startTurn('default', { effort: 'low' });
  assert.equal(withEffort.model, 'my-gateway-model');
  assert.equal(withEffort.effort, 'low');
});

test('a chat turn on "Default" with nothing configured still asks for the default', async () => {
  assert.equal((await startTurn('default')).model, 'default');
  assert.equal((await startTurn(undefined)).model, 'default');
});
