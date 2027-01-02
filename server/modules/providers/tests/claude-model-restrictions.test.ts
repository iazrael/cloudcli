import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeProviderModels } from '@/modules/providers/list/claude/claude-models.provider.js';
import { claudeModelRestrictionsService } from '@/modules/providers/services/claude-model-restrictions.service.js';
import type { ClaudeModelRestrictions, ProviderModelOption } from '@/shared/types.js';

const CATALOG_OPTIONS: ProviderModelOption[] = [
  { value: 'default', label: 'Default' },
  { value: 'best', label: 'Best' },
  { value: 'fable', label: 'Fable' },
  { value: 'opus', label: 'Opus' },
  { value: 'opus[1m]', label: 'Opus 1M' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'sonnet[1m]', label: 'Sonnet 1M' },
  { value: 'haiku', label: 'Haiku' },
  { value: 'opusplan', label: 'Opus Plan' },
  { value: 'claude-fable-5-2', label: 'Fable 5.2' },
  { value: 'claude-opus-5-5', label: 'Opus 5.5' },
  { value: 'claude-opus-5', label: 'Opus 5' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8' },
  { value: 'claude-opus-4-6', label: 'Opus 4.6' },
  { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5' },
  { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
];

const allowedValues = (restrictions: Partial<ClaudeModelRestrictions> | null): string[] =>
  claudeModelRestrictionsService
    .filterOptions(
      CATALOG_OPTIONS,
      restrictions ? { match: 'prefix', denied: [], ...restrictions } : null,
    )
    .map((option) => option.value);

const allValues = CATALOG_OPTIONS.map((option) => option.value);

async function readRestrictionsFrom(files: { remote?: unknown; managed?: unknown; user?: unknown }) {
  const directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'claude-model-restrictions-'));
  const paths = {
    managed: [path.join(directory, 'remote-settings.json'), path.join(directory, 'managed-settings.json')],
    user: path.join(directory, 'settings.json'),
  };
  try {
    if (files.remote !== undefined) await fsPromises.writeFile(paths.managed[0], JSON.stringify(files.remote));
    if (files.managed !== undefined) await fsPromises.writeFile(paths.managed[1], JSON.stringify(files.managed));
    if (files.user !== undefined) await fsPromises.writeFile(paths.user, JSON.stringify(files.user));
    return await claudeModelRestrictionsService.read(paths);
  } finally {
    await fsPromises.rm(directory, { recursive: true, force: true });
  }
}

test('without restrictions the picker keeps every model', () => {
  assert.deepEqual(allowedValues(null), allValues);
});

test('an allowlist of families hides excluded families and best', () => {
  const values = allowedValues({ available: ['opus', 'sonnet', 'haiku'] });

  assert.ok(values.includes('default'));
  assert.deepEqual(values.filter((value) => value.includes('fable')), []);
  assert.ok(!values.includes('best'));
  for (const kept of ['opus', 'sonnet', 'sonnet[1m]', 'haiku', 'opusplan', 'claude-opus-5-5', 'claude-opus-4-6',
    'claude-sonnet-5', 'claude-haiku-4-5-20251001']) {
    assert.ok(values.includes(kept), kept);
  }
});

test('prefix vs exact version matching and denied versions', () => {
  const prefix = allowedValues({ available: ['claude-opus-5', 'claude-haiku-4-5'] });
  assert.ok(prefix.includes('claude-opus-5-5'));
  assert.ok(prefix.includes('opus'));
  assert.ok(!prefix.includes('claude-opus-4-6'));

  const exact = allowedValues({ available: ['claude-opus-5', 'opus-4-6'], match: 'exact' });
  assert.ok(exact.includes('claude-opus-5'));
  assert.ok(exact.includes('claude-opus-4-6'));
  assert.ok(!exact.includes('claude-opus-5-5'));

  assert.deepEqual(allowedValues({ available: [] }), ['default']);

  const denied = allowedValues({ available: ['opus', 'fable'], denied: ['claude-opus-5', 'fable'] });
  assert.ok(!denied.includes('claude-opus-5'));
  assert.ok(!denied.includes('claude-opus-5-5'));
  assert.ok(denied.includes('claude-opus-4-8'));
  assert.ok(denied.includes('opus'));
  assert.ok(!denied.includes('opusplan'));

  const zeroDenied = allowedValues({ available: ['claude-opus-5'], denied: ['claude-opus-5-0'] });
  assert.ok(zeroDenied.includes('claude-opus-5-5'));
  assert.ok(!zeroDenied.includes('claude-opus-5'));
  assert.ok(zeroDenied.includes('opus'));
  assert.deepEqual(allowedValues({ available: ['claude-opus-5'], denied: ['claude-opus-5-0'], match: 'exact' }), ['default']);
});

test('version entry switches off family entry and custom names stay visible', () => {
  const values = allowedValues({ available: ['opus', 'claude-opus-4-6', 'haiku'] });
  assert.ok(values.includes('claude-opus-4-6'));
  assert.ok(!values.includes('claude-opus-5-5'));
  assert.ok(values.includes('opus'));

  const custom = [{ value: 'route/claude-opus-5', label: 'Gateway Opus' }, { value: 'Claude Sonnet 5.5', label: 'Gateway' }];
  assert.deepEqual(
    claudeModelRestrictionsService.filterOptions(custom, { available: ['haiku'], match: 'prefix', denied: [] }),
    custom,
  );
});

test('managed precedence, merge behavior, and invalid values follow CLI rules', async () => {
  assert.equal(await readRestrictionsFrom({}), null);
  assert.equal(await readRestrictionsFrom({ remote: {}, managed: { permissions: {} }, user: { model: 'opus' } }), null);
  assert.deepEqual(
    await readRestrictionsFrom({ managed: { availableModels: ['sonnet'] }, user: { availableModels: ['opus'] } }),
    { available: ['sonnet'], match: 'prefix', denied: [] },
  );
  assert.deepEqual(
    await readRestrictionsFrom({
      remote: { availableModels: ['haiku'], availableModelsMatch: 'exact' },
      managed: { availableModels: ['sonnet'], deniedModels: ['claude-haiku-4-5'] },
    }),
    { available: ['haiku'], match: 'exact', denied: [] },
  );
  assert.deepEqual(
    await readRestrictionsFrom({
      remote: { managedSourcesBehavior: 'merge', availableModels: ['haiku', 'opus'], deniedModels: ['claude-opus-5-5'] },
      managed: { availableModels: ['sonnet'], deniedModels: ['claude-opus-4-6'], availableModelsMatch: 'exact' },
    }),
    { available: ['haiku', 'opus'], match: 'exact', denied: ['claude-opus-5-5', 'claude-opus-4-6'] },
  );
  assert.deepEqual(
    await readRestrictionsFrom({ managed: { permissions: { deny: ['WebFetch'] } }, user: { availableModels: ['opus'] } }),
    { available: ['opus'], match: 'prefix', denied: [] },
  );
  for (const availableModels of ['opus', { opus: true }, null]) {
    assert.deepEqual(
      await readRestrictionsFrom({ managed: { availableModels }, user: { availableModels: ['opus'] } }),
      { available: [], match: 'prefix', denied: [] },
    );
  }
  assert.deepEqual(
    await readRestrictionsFrom({ managed: { availableModels: ['claude-opus-5'], availableModelsMatch: 'bogus' } }),
    { available: ['claude-opus-5'], match: 'exact', denied: [] },
  );
  assert.equal(await readRestrictionsFrom({ managed: { deniedModels: 'claude-sonnet-5-5' } }), null);
  assert.deepEqual(
    await readRestrictionsFrom({ user: { availableModels: ['opus'], deniedModels: ['sonnet'], availableModelsMatch: 'exact' } }),
    { available: ['opus'], match: 'prefix', denied: [] },
  );
});

test('ClaudeProviderModels applies restrictions without mutating cached catalog', async () => {
  const models = new ClaudeProviderModels(
    async () => [
      { value: 'default', displayName: 'Default', description: '' },
      { value: 'opus', displayName: 'Opus', description: '' },
      { value: 'sonnet', displayName: 'Sonnet', description: '' },
    ],
    async () => ({ available: ['sonnet'], match: 'prefix', denied: [] }),
  );

  const restricted = await models.getSupportedModels();
  assert.deepEqual(restricted.OPTIONS.map((option) => option.value), ['default', 'sonnet']);

  const filter = await models.readModelFilter();
  assert.deepEqual(
    filter([{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }]).map((option) => option.value),
    ['sonnet'],
  );
});

test('Claude 3.x model ids honor family allowlists, denylists, and version matching', () => {
  const legacyOptions: ProviderModelOption[] = [
    { value: 'default', label: 'Default' },
    { value: 'claude-3-5-sonnet-20241022', label: 'Sonnet 3.5' },
    { value: 'claude-3-7-sonnet-20250219', label: 'Sonnet 3.7' },
    { value: 'claude-3-sonnet-20240229', label: 'Sonnet 3' },
    { value: 'us.anthropic.claude-3-5-haiku-20241022-v1:0', label: 'Haiku 3.5 Bedrock' },
    { value: 'claude-3-opus-20240229', label: 'Opus 3' },
  ];
  const filterLegacy = (restrictions: Partial<ClaudeModelRestrictions>) => claudeModelRestrictionsService
    .filterOptions(legacyOptions, { match: 'prefix', denied: [], ...restrictions })
    .map((option) => option.value);

  assert.deepEqual(filterLegacy({ denied: ['sonnet'] }), [
    'default',
    'us.anthropic.claude-3-5-haiku-20241022-v1:0',
    'claude-3-opus-20240229',
  ]);

  assert.deepEqual(filterLegacy({ available: ['opus'] }), [
    'default',
    'claude-3-opus-20240229',
  ]);

  assert.deepEqual(filterLegacy({ available: ['claude-3-5-sonnet'] }), [
    'default',
    'claude-3-5-sonnet-20241022',
  ]);

  assert.deepEqual(filterLegacy({ available: ['claude-3-5-sonnet'], match: 'exact' }), [
    'default',
    'claude-3-5-sonnet-20241022',
  ]);

  assert.deepEqual(filterLegacy({ available: ['claude-3-sonnet'], match: 'prefix' }), [
    'default',
    'claude-3-5-sonnet-20241022',
    'claude-3-7-sonnet-20250219',
    'claude-3-sonnet-20240229',
  ]);

  assert.deepEqual(filterLegacy({ available: ['claude-3-sonnet'], match: 'exact' }), [
    'default',
    'claude-3-sonnet-20240229',
  ]);

  assert.deepEqual(filterLegacy({ denied: ['claude-3-5-haiku'] }), [
    'default',
    'claude-3-5-sonnet-20241022',
    'claude-3-7-sonnet-20250219',
    'claude-3-sonnet-20240229',
    'claude-3-opus-20240229',
  ]);
});
