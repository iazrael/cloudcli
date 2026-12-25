import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  OpenCodeProviderModels,
  OPENCODE_PREDEFINED_MODELS,
  readOpenCodeModelContextLimit,
} from '@/modules/providers/list/opencode/opencode-models.provider.js';

const OPENCODE_ENV_KEYS = [
  'OPENCODE_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  // The config lookups follow XDG; a developer's own XDG_CONFIG_HOME would
  // otherwise leak their real opencode.jsonc into the fixture.
  'XDG_CONFIG_HOME',
];

/**
 * Runs one case against a throwaway OpenCode home, so the catalog the adapter
 * reports depends on the fixture rather than on the providers the machine
 * running the suite happens to be logged into.
 *
 * The CLI executable override points at a missing path unless a case installs
 * its own fake, so the dynamic `opencode models` probe fails fast and the
 * assertions exercise the declared fallback instead of the real machine's
 * account.
 */
const withOpenCodeHome = async (
  setUp: (homeDir: string) => Promise<void>,
  runTest: (adapter: OpenCodeProviderModels) => Promise<void>,
): Promise<void> => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'opencode-catalog-'));
  const originalHomedir = os.homedir;
  const envKeys = [...OPENCODE_ENV_KEYS, 'CLOUDCLI_OPENCODE_CLI', 'NODE_OPTIONS', 'FAKE_OPENCODE_OUTPUT'];
  const originalEnv = envKeys.map((key) => [key, process.env[key]] as const);

  (os as any).homedir = () => homeDir;
  for (const key of envKeys) {
    if (key === 'CLOUDCLI_OPENCODE_CLI') {
      process.env[key] = path.join(homeDir, 'no-such-opencode');
    } else {
      delete process.env[key];
    }
  }

  try {
    await setUp(homeDir);
    await runTest(new OpenCodeProviderModels());
  } finally {
    (os as any).homedir = originalHomedir;
    for (const [key, value] of originalEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(homeDir, { recursive: true, force: true });
  }
};

/** Installs a fake `opencode` executable whose stdout stands in for `opencode models`. */
const writeFakeOpenCodeCli = async (homeDir: string, stdout: string): Promise<string> => {
  const heredocBody = stdout.endsWith('\n') ? stdout : `${stdout}\n`;
  if (process.platform === 'win32') {
    // Windows has no POSIX shell to run the shebang stub, and Node refuses to
    // execFile a `.cmd` shim outright (EINVAL since the 2024 spawn hardening).
    // Run the real `node` executable instead with a `--require` preload that
    // prints the fixture and exits before node looks at the `models` argument.
    const outputPath = path.join(homeDir, 'fake-opencode-output.txt');
    const hookPath = path.join(homeDir, 'fake-opencode-hook.cjs');
    await writeFile(outputPath, heredocBody, 'utf8');
    await writeFile(
      hookPath,
      'process.stdout.write(require(\'node:fs\').readFileSync(process.env.FAKE_OPENCODE_OUTPUT, \'utf8\'));\nprocess.exit(0);\n',
      'utf8',
    );
    process.env.FAKE_OPENCODE_OUTPUT = outputPath;
    // NODE_OPTIONS treats backslashes as escapes, so the preload path must use
    // forward slashes.
    process.env.NODE_OPTIONS = `--require "${hookPath.replace(/\\/g, '/')}"`;
    return process.execPath;
  }
  const cliPath = path.join(homeDir, 'fake-opencode');
  await writeFile(cliPath, `#!/bin/sh\ncat <<'EOF'\n${heredocBody}EOF\n`, 'utf8');
  await chmod(cliPath, 0o755);
  return cliPath;
};

const writeOpenCodeAuth = async (homeDir: string, auth: Record<string, unknown>): Promise<void> => {
  const authDir = path.join(homeDir, '.local', 'share', 'opencode');
  await mkdir(authDir, { recursive: true });
  await writeFile(path.join(authDir, 'auth.json'), JSON.stringify(auth), 'utf8');
};

test('OpenCode falls back to the anchor catalog when nothing dynamic is readable', async () => {
  await withOpenCodeHome(async () => {}, async (adapter) => {
    // Nothing readable about this install, so the picker keeps the anchor
    // entries rather than coming up empty.
    assert.deepEqual(await adapter.getSupportedModels(), OPENCODE_PREDEFINED_MODELS);
    assert.equal(
      (await adapter.getCurrentActiveModel()).model,
      OPENCODE_PREDEFINED_MODELS.DEFAULT,
    );
  });
  // OpenCode routes by `<providerID>/<modelID>`, so every anchor has to carry
  // a provider prefix the CLI would report.
  const providerIds = new Set(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value.split('/')[0]),
  );
  assert.deepEqual([...providerIds].sort(), ['opencode', 'opencode-go']);
  assert.equal(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.every((option) => /^[a-z0-9-]+\/.+/.test(option.value)),
    true,
  );
  assert.equal(
    new Set(OPENCODE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value)).size,
    OPENCODE_PREDEFINED_MODELS.OPTIONS.length,
  );
  // The anchors deliberately stay tiny: the dynamic CLI listing is the real
  // catalog, so every hardcoded id is a maintenance liability that will churn
  // with OpenCode's console lineup. They only stand in when the probe fails,
  // anchor the shared capability catalogs' default model, and carry the Go
  // effort variants a synthesized option cannot know.
  assert.equal(OPENCODE_PREDEFINED_MODELS.DEFAULT, 'opencode/gpt-5.6-terra');
  assert.deepEqual(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value),
    ['opencode/gpt-5.6-terra', 'opencode-go/glm-5.3'],
  );
  // Effort choices come from `opencode models --verbose` variants; the runtime
  // turns a selected value into `--variant`, so the values have to match the
  // CLI's exactly.
  const goAnchor = OPENCODE_PREDEFINED_MODELS.OPTIONS.find(
    (option) => option.value === 'opencode-go/glm-5.3',
  );
  assert.ok(goAnchor);
  assert.deepEqual(
    goAnchor?.effort?.values.map((value) => value.value),
    ['low', 'high', 'max'],
  );
});

test('OpenCode offers only models the install can route to', async () => {
  // With the dynamic probe unavailable the anchor list stands in, and it only
  // covers the opencode/opencode-go families. A connected provider without an
  // anchor entry (anthropic here) empties the narrowing, and the empty-filter
  // guard keeps the anchors visible rather than handing the picker an empty
  // list — the dynamic probe is what surfaces direct-connect families.
  await withOpenCodeHome(
    (homeDir) => writeOpenCodeAuth(homeDir, { anthropic: { type: 'api', key: 'test' } }),
    async (adapter) => {
      assert.deepEqual(await adapter.getSupportedModels(), OPENCODE_PREDEFINED_MODELS);
    },
  );

  // A Go subscriber's auth store holds only `opencode-go`, so the anchor list
  // narrows to the Go entry and the default moves onto it instead of the
  // unreachable Zen default.
  await withOpenCodeHome(
    (homeDir) => writeOpenCodeAuth(homeDir, { 'opencode-go': { type: 'api', key: 'test' } }),
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      assert.deepEqual(
        catalog.OPTIONS,
        OPENCODE_PREDEFINED_MODELS.OPTIONS.filter((option) => option.value.startsWith('opencode-go/')),
      );
      assert.equal(catalog.DEFAULT, 'opencode-go/glm-5.3');
      assert.ok(catalog.OPTIONS.some((option) => option.value === catalog.DEFAULT));
      assert.equal((await adapter.getCurrentActiveModel()).model, catalog.DEFAULT);
    },
  );

  // Zen credentials keep the anchor default, which its own family covers.
  await withOpenCodeHome(
    (homeDir) => writeOpenCodeAuth(homeDir, { opencode: { type: 'api', key: 'test' } }),
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      assert.equal(catalog.DEFAULT, OPENCODE_PREDEFINED_MODELS.DEFAULT);
    },
  );
});

const writeOpenCodeCredentialDatabase = async (
  homeDir: string,
  rows: Array<{ integrationId: string; label: string; active: number }>,
) => {
  const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE credential (
        id text PRIMARY KEY,
        integration_id text,
        label text NOT NULL,
        value text NOT NULL,
        connector_id text,
        method_id text,
        active integer,
        time_created integer NOT NULL,
        time_updated integer NOT NULL
      );
    `);
    const insert = db.prepare(
      'INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const [index, row] of rows.entries()) {
      insert.run(`cred_${index}`, row.integrationId, row.label, 'secret', row.active, 1000 + index, 2000 + index);
    }
  } finally {
    db.close();
  }
};

test('OpenCode reads connected providers from the v2 credential database', async () => {
  // OpenCode v2 no longer writes auth.json; `opencode auth login` stores one
  // row per connected integration in opencode.db, so a Console-only install
  // must narrow the catalog to Zen models instead of offering every provider.
  await withOpenCodeHome(
    (homeDir) => writeOpenCodeCredentialDatabase(homeDir, [
      { integrationId: 'opencode', label: 'Personal', active: 0 },
      { integrationId: 'opencode', label: 'Azrael', active: 1 },
    ]),
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();
      const providerIds = new Set(catalog.OPTIONS.map((option) => option.value.split('/')[0]));

      assert.deepEqual([...providerIds], ['opencode']);
      assert.equal(catalog.DEFAULT, OPENCODE_PREDEFINED_MODELS.DEFAULT);
      assert.ok(catalog.OPTIONS.some((option) => option.value === catalog.DEFAULT));
    },
  );
});

test('OpenCode reads display names and effort variants from the cached catalog', async () => {
  // v2's `opencode models` prints ids only; the models.dev catalog the CLI
  // caches in opencode.db carries the official display names and the
  // reasoning-effort values each model accepts.
  await withOpenCodeHome(
    async (homeDir) => {
      const cliPath = await writeFakeOpenCodeCli(
        homeDir,
        ['opencode/beam-free', 'opencode/glm-5.3-flash-free'].join('\n'),
      );
      process.env.CLOUDCLI_OPENCODE_CLI = cliPath;

      const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
      await mkdir(path.dirname(dbPath), { recursive: true });
      const db = new Database(dbPath);
      try {
        db.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL);');
        db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
          'models-dev:catalog',
          JSON.stringify({
            updatedAt: 1,
            digest: 'd',
            body: JSON.stringify({
              opencode: {
                models: {
                  'beam-free': {
                    name: 'Beam Free',
                    reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
                  },
                  'glm-5.3-flash-free': { name: 'GLM 5.3 Flash Free', reasoning_options: [] },
                },
              },
            }),
          }),
        );
      } finally {
        db.close();
      }
    },
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      assert.deepEqual(catalog.OPTIONS, [
        {
          value: 'opencode/beam-free',
          label: 'Beam Free',
          description: 'OpenCode Zen · Free',
          effort: {
            values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }],
          },
        },
        // Empty reasoning_options mean no effort picker, and the -free suffix
        // keeps its gateway annotation.
        { value: 'opencode/glm-5.3-flash-free', label: 'GLM 5.3 Flash Free', description: 'OpenCode Zen · Free' },
      ]);
    },
  );
});

test('OpenCode reads effort tiers from the v2.2 catalog key and layout', async () => {
  // OpenCode v2.2 renamed the kv key to `models-dev:v2:catalog` and moved the
  // tiers to `capabilities.reasoning.effort`; the new key wins over a stale old one.
  await withOpenCodeHome(
    async (homeDir) => {
      const cliPath = await writeFakeOpenCodeCli(
        homeDir,
        ['opencode-go/deepseek-v4.1-flash', 'opencode-go/plain'].join('\n'),
      );
      process.env.CLOUDCLI_OPENCODE_CLI = cliPath;

      const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
      await mkdir(path.dirname(dbPath), { recursive: true });
      const db = new Database(dbPath);
      try {
        db.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL);');
        const insert = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)');
        insert.run('models-dev:catalog', JSON.stringify({ body: { 'opencode-go': { models: {} } } }));
        insert.run(
          'models-dev:v2:catalog',
          JSON.stringify({
            updatedAt: 1,
            digest: 'd',
            body: JSON.stringify({
              'opencode-go': {
                models: {
                  'deepseek-v4.1-flash': {
                    name: 'DeepSeek V4.1 Flash',
                    capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
                  },
                  plain: { name: 'Plain', capabilities: { reasoning: { supported: false, effort: ['low'] } } },
                },
              },
            }),
          }),
        );
      } finally {
        db.close();
      }
    },
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      assert.deepEqual(catalog.OPTIONS, [
        {
          value: 'opencode-go/deepseek-v4.1-flash',
          label: 'DeepSeek V4.1 Flash',
          description: 'OpenCode Go',
          effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
        },
        { value: 'opencode-go/plain', label: 'Plain', description: 'OpenCode Go' },
      ]);
    },
  );
});

test('OpenCode reads effort tiers from the v7 catalog key and gzip array layout', async () => {
  // OpenCode v2.5.1 writes `models-dev:v7:catalog`: a gzip+base64 `base`
  // holding an array of providers whose models carry `variants`.
  await withOpenCodeHome(
    async (homeDir) => {
      const cliPath = await writeFakeOpenCodeCli(
        homeDir,
        ['opencode-go/deepseek-v4.1-flash', 'opencode-go/plain', 'opencode/gpt-5.6-terra'].join('\n'),
      );
      process.env.CLOUDCLI_OPENCODE_CLI = cliPath;

      const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
      await mkdir(path.dirname(dbPath), { recursive: true });
      const db = new Database(dbPath);
      try {
        db.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL);');
        const insert = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)');
        insert.run(
          'models-dev:v2:catalog',
          JSON.stringify({ body: { 'opencode-go': { models: {} } } }),
        );
        insert.run(
          'models-dev:v7:catalog',
          JSON.stringify({
            updatedAt: 1,
            digest: 'd',
            version: '2.5.1',
            base: gzipSync(Buffer.from(JSON.stringify([
              {
                info: { id: 'opencode-go' },
                models: [
                  {
                    id: 'deepseek-v4.1-flash',
                    modelID: 'deepseek-v4.1-flash',
                    name: 'DeepSeek V4.1 Flash',
                    variants: [
                      { id: 'low', settings: { reasoningEffort: 'low' } },
                      { id: 'high', settings: { reasoningEffort: 'high' } },
                      { id: 'max', settings: { reasoningEffort: 'max' } },
                    ],
                    limit: { context: 1_000_000 },
                  },
                  { id: 'plain', name: 'Plain', variants: [] },
                ],
              },
              {
                info: { id: 'opencode' },
                models: [
                  {
                    id: 'gpt-5.6-terra',
                    modelID: 'gpt-5.6-terra',
                    name: 'GPT 5.6 Terra',
                    variants: [{ id: 'none' }, { id: 'low' }, { id: 'high' }],
                    limit: { context: 400_000 },
                  },
                ],
              },
            ]))).toString('base64'),
          }),
        );
      } finally {
        db.close();
      }
    },
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      assert.deepEqual(catalog.OPTIONS, [
        {
          value: 'opencode-go/deepseek-v4.1-flash',
          label: 'DeepSeek V4.1 Flash',
          description: 'OpenCode Go',
          effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
        },
        { value: 'opencode-go/plain', label: 'Plain', description: 'OpenCode Go' },
        {
          value: 'opencode/gpt-5.6-terra',
          label: 'GPT 5.6 Terra',
          description: 'OpenCode Zen',
          effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }] },
        },
      ]);
      assert.equal(
        readOpenCodeModelContextLimit({ providerID: 'opencode-go', id: 'deepseek-v4.1-flash' }),
        1_000_000,
      );
    },
  );
});

test('OpenCode does not run `opencode models` again for every turn', async () => {
  // Every turn reads the catalog before it starts, and the CLI query takes a
  // second or more; within the fresh window the catalog comes from memory.
  // The loader is injected so the cache is exercised without a CLI process.
  let reads = 0;
  const cliCatalog = {
    OPTIONS: [{ value: 'opencode/beam-free', label: 'Beam Free' }],
    DEFAULT: 'opencode/beam-free',
  };
  const models = new OpenCodeProviderModels(async () => {
    reads += 1;
    return { models: cliCatalog, fromCli: true };
  });

  const first = await models.getSupportedModels();
  const second = await models.getSupportedModels();
  await models.getCurrentActiveModel();

  assert.deepEqual(second, first);
  assert.equal(reads, 1);
});

test('OpenCode lists only the models the CLI reports for the account', async () => {
  // `opencode models` answers with the models the logged-in account can
  // actually route, so the picker must mirror it instead of the curated
  // catalog — a model the console never enabled fails the run outright.
  await withOpenCodeHome(
    async (homeDir) => {
      const cliPath = await writeFakeOpenCodeCli(
        homeDir,
        [
          'opencode/gpt-5.6-terra',
          '',
          'garbage-without-slash',
          'opencode/claude-fable-5',
          'opencode/gpt-5.6-terra',
          'opencode/beam-free',
          'opencode-go/glm-5.3',
          'anthropic/claude-sonnet-9',
        ].join('\n'),
      );
      process.env.CLOUDCLI_OPENCODE_CLI = cliPath;
    },
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      // Deduplicated, malformed lines dropped; anchor entries keep their
      // label and description; unknown ids get synthesized display text, and
      // direct-connect families are labeled with their own name rather than
      // the OpenCode gateways. claude-fable-5 used to be an anchor and now
      // pins the synthesis path for formerly hardcoded ids.
      assert.deepEqual(catalog.OPTIONS, [
        OPENCODE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === 'opencode/gpt-5.6-terra'),
        { value: 'opencode/claude-fable-5', label: 'Claude Fable 5', description: 'OpenCode Zen' },
        { value: 'opencode/beam-free', label: 'Beam Free', description: 'OpenCode Zen · Free' },
        OPENCODE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === 'opencode-go/glm-5.3'),
        { value: 'anthropic/claude-sonnet-9', label: 'Claude Sonnet 9', description: 'Anthropic' },
      ]);
      // The curated default stays when the account has it enabled.
      assert.equal(catalog.DEFAULT, OPENCODE_PREDEFINED_MODELS.DEFAULT);
    },
  );

  // Without the curated default the first reported model takes over, so the
  // picker never opens on a model the account cannot route.
  await withOpenCodeHome(
    async (homeDir) => {
      const cliPath = await writeFakeOpenCodeCli(
        homeDir,
        ['opencode/gemini-4-argon', 'opencode/space-bunny-free'].join('\n'),
      );
      process.env.CLOUDCLI_OPENCODE_CLI = cliPath;
    },
    async (adapter) => {
      const catalog = await adapter.getSupportedModels();

      assert.deepEqual(catalog.OPTIONS, [
        { value: 'opencode/gemini-4-argon', label: 'Gemini 4 Argon', description: 'OpenCode Zen' },
        { value: 'opencode/space-bunny-free', label: 'Space Bunny Free', description: 'OpenCode Zen · Free' },
      ]);
      assert.equal(catalog.DEFAULT, 'opencode/gemini-4-argon');
    },
  );
});

const writeOpenCodeSessionDatabase = async (homeDir: string, rows: Array<Record<string, unknown>>) => {
  const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (
        id text PRIMARY KEY,
        parent_id text,
        model text,
        agent text,
        directory text,
        time_created integer NOT NULL,
        time_updated integer NOT NULL
      );
    `);
    const insert = db.prepare(
      'INSERT INTO session (id, parent_id, model, agent, directory, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const [index, row] of rows.entries()) {
      insert.run(
        row.id,
        row.parentId ?? null,
        row.model,
        row.agent ?? null,
        row.directory ?? '/tmp/project',
        row.timeCreated ?? 1700000000000,
        row.timeUpdated ?? 1700000001000 + index,
      );
    }
  } finally {
    db.close();
  }
};

test('OpenCode defaults to the model the user configured or last used', async (t) => {
  // Sorted by name, as the CLI prints them: the first entry is no coding model.
  const reported = [
    'google/deep-research-preview',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
    'opencode/gpt-5.6-terra',
  ];
  const session = (id: string, providerID: string, modelId: string, parentId?: string) => ({
    id,
    parentId,
    model: JSON.stringify({ id: modelId, providerID, variant: 'max' }),
  });
  // Rows are inserted oldest first.
  const history = [
    session('ses_old', 'opencode-go', 'glm-5.3'),
    session('ses_latest', 'opencode-go', 'deepseek-v4.1-flash'),
    // Neither a subagent's model nor one the account lost may become the default.
    session('ses_subagent', 'opencode-go', 'glm-5.3', 'ses_latest'),
    session('ses_removed_model', 'opencode', 'retired-model'),
  ];
  const cases: Array<{
    name: string;
    config?: unknown;
    sessions?: Array<Record<string, unknown>>;
    models?: string[];
    expected: string;
  }> = [
    { name: 'latest usable session', sessions: history, expected: 'opencode-go/deepseek-v4.1-flash' },
    { name: 'config beats history', config: 'opencode-go/glm-5.3', sessions: history, expected: 'opencode-go/glm-5.3' },
    { name: 'config with a variant', config: 'opencode-go/glm-5.3#high', sessions: history, expected: 'opencode-go/glm-5.3' },
    {
      name: 'config object form',
      config: { providerID: 'opencode-go', model: 'glm-5.3', variant: 'high' },
      sessions: history,
      expected: 'opencode-go/glm-5.3',
    },
    { name: 'config from the environment', config: '{env:TEST_OPENCODE_MODEL}', sessions: history, expected: 'opencode-go/glm-5.3' },
    {
      name: 'config composed from the environment',
      config: '{env:TEST_OPENCODE_PROVIDER}/glm-5.3#high',
      sessions: history,
      expected: 'opencode-go/glm-5.3',
    },
    {
      name: 'config from an unset variable',
      config: '{env:TEST_OPENCODE_UNSET}',
      sessions: history,
      expected: 'opencode-go/deepseek-v4.1-flash',
    },
    {
      name: 'config partly from an unset variable',
      config: 'opencode-go/glm-5.3{env:TEST_OPENCODE_UNSET}',
      sessions: history,
      expected: 'opencode-go/deepseek-v4.1-flash',
    },
    { name: 'unavailable config model', config: 'openai/not-connected', sessions: history, expected: 'opencode-go/deepseek-v4.1-flash' },
    { name: 'no config and no history', expected: 'opencode/gpt-5.6-terra' },
    { name: 'nothing usable at all', models: reported.slice(0, 2), expected: 'google/deep-research-preview' },
  ];

  process.env.TEST_OPENCODE_MODEL = 'opencode-go/glm-5.3#high';
  process.env.TEST_OPENCODE_PROVIDER = 'opencode-go';
  t.after(() => {
    delete process.env.TEST_OPENCODE_MODEL;
    delete process.env.TEST_OPENCODE_PROVIDER;
  });
  for (const { name, config, sessions, models = reported, expected } of cases) {
    await withOpenCodeHome(
      async (homeDir) => {
        process.env.CLOUDCLI_OPENCODE_CLI = await writeFakeOpenCodeCli(homeDir, models.join('\n'));
        if (config) {
          process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: config });
        }
        if (sessions) {
          await writeOpenCodeSessionDatabase(homeDir, sessions);
        }
      },
      async (adapter) => {
        assert.equal((await adapter.getSupportedModels()).DEFAULT, expected, name);
      },
    );
  }
});

test('OpenCode composes the provider prefix into session model ids', async () => {
  // The lookup translates the app session id through the sessions database,
  // so point it at a throwaway file rather than the developer's real one.
  const tempSessionsDirectory = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-model-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  try {
    closeConnection();
    process.env.DATABASE_PATH = path.join(tempSessionsDirectory, 'auth.db');
    await initializeDatabase();
    // OpenCode stores the provider and model id in separate fields of the
    // session row ({"id":"z-ai/glm-5.3-flash","providerID":"openrouter"}), but
    // the CLI's `--model` flag only resolves the composed
    // `<providerID>/<modelID>` form. Resuming such a session without the prefix
    // fails with an unknown-model server error, which hits OpenRouter users
    // hardest because their model ids carry a slash themselves.
    await withOpenCodeHome(
      (homeDir) => writeOpenCodeSessionDatabase(homeDir, [
        {
          id: 'ses_openrouter',
          model: JSON.stringify({
            id: 'z-ai/glm-5.3-flash',
            providerID: 'openrouter',
            variant: 'default',
          }),
        },
        {
          id: 'ses_qualified',
          // An id that already carries the provider prefix must survive as-is.
          model: JSON.stringify({
            id: 'openrouter/z-ai/glm-5.3-flash',
            providerID: 'openrouter',
          }),
        },
        {
          id: 'ses_plain_string',
          model: 'opencode/gpt-5.6-terra',
        },
        {
          id: 'ses_github_copilot',
          model: JSON.stringify({
            id: 'gpt-5.6-terra',
            providerID: 'github-copilot',
          }),
        },
      ]),
      async (adapter) => {
        const prefixed = await adapter.getCurrentActiveModel('ses_openrouter');
        assert.equal(prefixed.model, 'openrouter/z-ai/glm-5.3-flash');
        // The engine's stored variant is the session's reasoning effort even
        // when the app row predates effort tracking.
        assert.equal(prefixed.effort, 'default');
        assert.equal(
          (await adapter.getCurrentActiveModel('ses_qualified')).model,
          'openrouter/z-ai/glm-5.3-flash',
        );
        assert.equal(
          (await adapter.getCurrentActiveModel('ses_plain_string')).model,
          'opencode/gpt-5.6-terra',
        );
        assert.equal(
          (await adapter.getCurrentActiveModel('ses_github_copilot')).model,
          'github-copilot/gpt-5.6-terra',
        );
      },
    );
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempSessionsDirectory, { recursive: true, force: true });
  }
});

test('readOpenCodeModelContextLimit reads limit.context from the cached catalog', async () => {
  await withOpenCodeHome(
    async (homeDir) => {
      const cliPath = await writeFakeOpenCodeCli(homeDir, ['opencode/beam-free'].join('\n'));
      process.env.CLOUDCLI_OPENCODE_CLI = cliPath;

      const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
      await mkdir(path.dirname(dbPath), { recursive: true });
      const db = new Database(dbPath);
      try {
        db.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL);');
        db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
          'models-dev:catalog',
          JSON.stringify({
            updatedAt: 1,
            digest: 'd',
            body: JSON.stringify({
              opencode: {
                models: {
                  'beam-free': {
                    name: 'Beam Free',
                    limit: { context: 1_000_000, output: 64_000 },
                  },
                },
              },
            }),
          }),
        );
      } finally {
        db.close();
      }
    },
    async () => {
      assert.equal(readOpenCodeModelContextLimit({ providerID: 'opencode', id: 'beam-free' }), 1_000_000);
      assert.equal(readOpenCodeModelContextLimit({ providerID: 'opencode', id: 'unknown-model' }), null);
    },
  );
});

test('OpenCode back-fills an app session effort from the engine variant', async () => {
  // Sessions created through the Agent API never persisted an effort, so the
  // app row reads NULL while the engine kept `variant: max`. The active-model
  // lookup must return that variant and write it back, or the composer opens
  // on the browser's per-provider default.
  const tempSessionsDirectory = await mkdtemp(path.join(os.tmpdir(), 'opencode-session-effort-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  try {
    closeConnection();
    process.env.DATABASE_PATH = path.join(tempSessionsDirectory, 'auth.db');
    await initializeDatabase();
    sessionsDb.createAppSession('app-session-effort', 'opencode', '/tmp/project', 'Effort');
    sessionsDb.assignProviderSessionId('app-session-effort', 'ses_effort');

    await withOpenCodeHome(
      (homeDir) => writeOpenCodeSessionDatabase(homeDir, [
        {
          id: 'ses_effort',
          model: JSON.stringify({
            id: 'deepseek-v4.1-flash',
            providerID: 'opencode-go',
            variant: 'max',
          }),
        },
      ]),
      async (adapter) => {
        const active = await adapter.getCurrentActiveModel('app-session-effort');

        assert.equal(active.model, 'opencode-go/deepseek-v4.1-flash');
        assert.equal(active.effort, 'max');
        assert.equal(sessionsDb.getSessionById('app-session-effort')?.effort, 'max');
      },
    );
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempSessionsDirectory, { recursive: true, force: true });
  }
});

/** Seeds OpenCode's cached models.dev catalog (the `kv` row the CLI refreshes). */
const writeOpenCodeModelsDevCatalog = async (
  homeDir: string,
  catalog: Record<string, unknown>,
): Promise<void> => {
  const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL);');
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
      'models-dev:catalog',
      JSON.stringify({ updatedAt: 1, digest: 'd', body: JSON.stringify(catalog) }),
    );
  } finally {
    db.close();
  }
};

test('OpenCode reads custom model name, variants and context limit from the user config', async () => {
  await withOpenCodeHome(
    async (homeDir) => {
      process.env.CLOUDCLI_OPENCODE_CLI = await writeFakeOpenCodeCli(
        homeDir,
        ['local/qwen3-coder', 'lab/glm-air', 'opencode/beam-free', 'opencode/terra-mini', 'local/plain'].join('\n'),
      );
      await writeOpenCodeModelsDevCatalog(homeDir, {
        opencode: {
          models: {
            'beam-free': {
              name: 'Beam Free',
              limit: { context: 1_000_000 },
              capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
            },
            'terra-mini': {
              name: 'Terra Mini',
              limit: { context: 400_000 },
              capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high'] } },
            },
          },
        },
      });

      const configDir = path.join(homeDir, '.config', 'opencode');
      await mkdir(configDir, { recursive: true });
      // JSONC with comments and trailing commas, as users actually write it.
      await writeFile(path.join(configDir, 'opencode.jsonc'), `{
        // v1 layout: variants keyed by id, \`disabled: true\` switches one off.
        "provider": {
          "local": {
            "npm": "@ai-sdk/openai-compatible",
            "models": {
              "qwen3-coder": {
                "name": "Qwen3 Coder (local)",
                "limit": { "context": 131072, "output": 8192 },
                "variants": {
                  "off": { "reasoningEffort": "none" },
                  "medium": { "reasoningEffort": "medium" },
                  "high": {},
                  "xhigh": { "disabled": true },
                },
              },
              "plain": {},
            },
          },
          // A models.dev model the user tweaks: the config drops a catalog
          // tier and adds one of its own.
          "opencode": {
            "models": {
              "beam-free": { "variants": { "low": { "disabled": true }, "max": {} } },
            },
          },
        },
        // v2 layout: variants as an array of { id }.
        "providers": {
          "lab": {
            "models": {
              "glm-air": {
                "name": "GLM Air",
                "limit": { "context": 65536 },
                "variants": [{ "id": "medium" }, { "id": "high" }, { "id": "max", "disabled": true }],
              },
            },
          },
        },
      }`, 'utf8');
    },
    async (adapter) => {
      const options = new Map((await adapter.getSupportedModels()).OPTIONS.map((option) => [option.value, option]));

      assert.deepEqual(options.get('local/qwen3-coder'), {
        value: 'local/qwen3-coder',
        label: 'Qwen3 Coder (local)',
        description: 'Local',
        effort: { values: [{ value: 'off' }, { value: 'medium' }, { value: 'high' }] },
      });
      assert.deepEqual(options.get('lab/glm-air'), {
        value: 'lab/glm-air',
        label: 'GLM Air',
        description: 'Lab',
        effort: { values: [{ value: 'medium' }, { value: 'high' }] },
      });
      // Catalog tiers merge with the config: `low` is disabled, `max` added.
      assert.deepEqual(options.get('opencode/beam-free')?.effort, {
        values: [{ value: 'high' }, { value: 'max' }],
      });
      assert.equal(options.get('opencode/beam-free')?.label, 'Beam Free');
      // A models.dev model the config never mentions keeps its catalog data.
      assert.deepEqual(options.get('opencode/terra-mini'), {
        value: 'opencode/terra-mini',
        label: 'Terra Mini',
        description: 'OpenCode Zen',
        effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
      });
      // A declared model without metadata falls back to the humanized id.
      assert.deepEqual(options.get('local/plain'), {
        value: 'local/plain',
        label: 'Plain',
        description: 'Local',
      });

      assert.equal(readOpenCodeModelContextLimit({ providerID: 'local', id: 'qwen3-coder' }), 131_072);
      assert.equal(readOpenCodeModelContextLimit({ providerID: 'lab', id: 'glm-air' }), 65_536);
      assert.equal(readOpenCodeModelContextLimit({ providerID: 'opencode', id: 'terra-mini' }), 400_000);
      assert.equal(readOpenCodeModelContextLimit({ providerID: 'local', id: 'plain' }), null);
    },
  );
});

test("OpenCode reads effort tiers from a config model's capabilities.reasoning", async () => {
  await withOpenCodeHome(
    async (homeDir) => {
      process.env.CLOUDCLI_OPENCODE_CLI = await writeFakeOpenCodeCli(
        homeDir,
        ['local/zeal-35b', 'local/tuned', 'opencode/terra-mini'].join('\n'),
      );
      await writeOpenCodeModelsDevCatalog(homeDir, {
        opencode: {
          models: {
            'terra-mini': {
              name: 'Terra Mini',
              capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high'] } },
            },
          },
        },
      });
      const configDir = path.join(homeDir, '.config', 'opencode');
      await mkdir(configDir, { recursive: true });
      await writeFile(path.join(configDir, 'opencode.jsonc'), `{
        // v2.2+ layout: a custom model declares its tiers under capabilities.
        "providers": {
          "local": {
            "models": {
              "zeal-35b": {
                "name": "Zeal 35B",
                "capabilities": { "reasoning": { "supported": true, "effort": ["off", "low", "high", "xhigh"] } },
              },
              // Declared tiers combine with variants like catalog tiers do.
              "tuned": {
                "capabilities": { "reasoning": { "effort": ["low", "high"] } },
                "variants": { "low": { "disabled": true }, "max": {} },
              },
            },
          },
          // Turning reasoning off in the config hides the catalog's tiers.
          "opencode": {
            "models": { "terra-mini": { "capabilities": { "reasoning": { "supported": false } } } },
          },
        },
      }`, 'utf8');
    },
    async (adapter) => {
      const options = new Map((await adapter.getSupportedModels()).OPTIONS.map((option) => [option.value, option]));
      assert.deepEqual(options.get('local/zeal-35b')?.effort, {
        values: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'xhigh' }],
      });
      assert.deepEqual(options.get('local/tuned')?.effort, { values: [{ value: 'high' }, { value: 'max' }] });
      assert.equal(options.get('opencode/terra-mini')?.effort, undefined);
    },
  );
});

test('OpenCode config sources merge in load order for custom models', async () => {
  await withOpenCodeHome(
    async (homeDir) => {
      process.env.CLOUDCLI_OPENCODE_CLI = await writeFakeOpenCodeCli(homeDir, 'local/qwen3-coder');
      const configDir = path.join(homeDir, '.config', 'opencode');
      await mkdir(configDir, { recursive: true });
      await writeFile(path.join(configDir, 'opencode.json'), JSON.stringify({
        provider: {
          local: {
            models: {
              'qwen3-coder': {
                name: 'Qwen Global',
                limit: { context: 32_768 },
                variants: { low: {}, high: {} },
              },
            },
          },
        },
      }), 'utf8');
      // Inline config loads last: it renames, widens the window, disables
      // `low` and adds `max`, while `high` survives from the file.
      process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        provider: {
          local: {
            models: {
              'qwen3-coder': {
                name: 'Qwen Inline',
                limit: { context: 262_144 },
                variants: { low: { disabled: true }, max: {} },
              },
            },
          },
        },
      });
    },
    async (adapter) => {
      const [option] = (await adapter.getSupportedModels()).OPTIONS;
      assert.equal(option.label, 'Qwen Inline');
      assert.deepEqual(option.effort, { values: [{ value: 'high' }, { value: 'max' }] });
      assert.equal(readOpenCodeModelContextLimit({ providerID: 'local', id: 'qwen3-coder' }), 262_144);
    },
  );
});
