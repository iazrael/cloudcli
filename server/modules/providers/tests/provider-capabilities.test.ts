/**
 * Provider capability matrix tests.
 *
 * The matrix is DERIVED (provider facets + static catalog), so these tests
 * pin the three things derivation cannot self-check:
 * 1. the derived matrix equals an explicit baseline — a facet added or
 *    removed must surface as a reviewed delta here, not as a silent
 *    capability flip for every frontend consumer;
 * 2. the catalog covers exactly the registered providers, with a valid
 *    default permission mode;
 * 3. the catalog's static default model equals each provider's predefined
 *    models definition's DEFAULT — the fallback default shown before the
 *    model catalog loads must never drift from the catalog's own answer.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';

import type { ProviderCapabilities } from '../services/provider-capabilities.service.js';
import { providerCapabilitiesService } from '../services/provider-capabilities.service.js';
import { PROVIDER_CATALOG } from '../services/provider-capabilities.catalog.js';
import { providerRegistry } from '../provider.registry.js';

// The suite's shell may export DATABASE_PATH for the real install; keep the
// migrations and reads on a throwaway file.
const previousDatabasePath = process.env.DATABASE_PATH;
let tempDirectory = '';

before(async () => {
  tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-capabilities-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) {
    delete process.env.DATABASE_PATH;
  } else {
    process.env.DATABASE_PATH = previousDatabasePath;
  }
  await rm(tempDirectory, { recursive: true, force: true });
});

const BASELINE: Record<string, Omit<ProviderCapabilities, 'provider'>> = {
  claude: {
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsSteering: true,
    supportsContextClearing: true,
    supportsSideQuestions: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsQuota: true,
    supportsQuotaReset: true,
    supportsEffort: true,
    // Runtime levels; a custom model may only declare from this list.
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsCompaction: true,
    supportsNativeScheduling: true,
    mcp: {
      scopes: ['user', 'local', 'project'],
      transports: ['stdio', 'http', 'sse'],
      supportsWorkingDirectory: false,
      supportsEnvVarIndirection: false,
    },
  },
  cursor: {
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsSteering: false,
    supportsContextClearing: false,
    supportsSideQuestions: false,
    supportsPermissionRequests: false,
    supportsTokenUsage: false,
    supportsQuota: false,
    supportsQuotaReset: false,
    supportsEffort: false,
    // Runtime levels; a custom model may only declare from this list.
    effortLevels: [],
    supportsMessageEditing: false,
    supportsSessionForking: false,
    supportsCompaction: false,
    supportsNativeScheduling: false,
    mcp: {
      scopes: ['user', 'project'],
      transports: ['stdio', 'http'],
      supportsWorkingDirectory: true,
      supportsEnvVarIndirection: false,
    },
  },
  codex: {
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    // The runtime writes into the running turn with `turn/steer`, which is
    // how the answer to an async question reaches the turn that asked it.
    supportsSteering: true,
    supportsContextClearing: true,
    supportsSideQuestions: true,
    // `app-server` asks for sandbox escalations as JSON-RPC requests and
    // blocks the turn until one is answered, so they reach the same approval
    // card Claude's `canUseTool` callback raises.
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsQuota: true,
    supportsQuotaReset: true,
    supportsEffort: true,
    // Runtime levels; a custom model may only declare from this list.
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    // `thread/fork` copies a thread up to a chosen turn; editing is that fork
    // plus a new prompt, which is how Codex's own IDE clients do it.
    supportsMessageEditing: true,
    supportsSessionForking: true,
    supportsCompaction: true,
    supportsNativeScheduling: false,
    mcp: {
      scopes: ['user', 'project'],
      transports: ['stdio', 'http'],
      supportsWorkingDirectory: true,
      supportsEnvVarIndirection: true,
    },
  },
  opencode: {
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsSteering: false,
    supportsContextClearing: false,
    // The runtime answers on an ephemeral, read-only fork of the session
    // (opencode-side-question.ts), taken back off disk once it is done.
    supportsSideQuestions: true,
    // The runtime mounts the permissions facet: permission asks and question
    // forms surface as cards answered through the service API.
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    // The auth facet reads the OpenCode Go plan usage meters (5h/weekly/monthly).
    supportsQuota: true,
    supportsQuotaReset: false,
    supportsEffort: true,
    // Runtime levels; a custom model may only declare from this list.
    effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'],
    supportsMessageEditing: false,
    // POST /api/session/:id/fork; the fork facet rides the service client.
    supportsSessionForking: true,
    supportsCompaction: true,
    supportsNativeScheduling: false,
    mcp: {
      scopes: ['user', 'project'],
      transports: ['stdio', 'http'],
      supportsWorkingDirectory: false,
      supportsEnvVarIndirection: false,
    },
  },
  zcode: {
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    // Native session/send attachment items, mapped by the runtime from app
    // descriptors (verified on engine 0.16.5).
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsSteering: false,
    supportsContextClearing: false,
    // The runtime answers on a disposable selection_side_chat branch resumed
    // with a read-only toolAllowlist and empty mcpServers, then purged on exit.
    supportsSideQuestions: true,
    // The zcode runtime carries the engine permission bridge (interaction/
    // requestPermission → chat cards), so its runtime.permissions facet is
    // present even though permission MODES are the primary gate.
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsQuota: true,
    supportsQuotaReset: true,
    supportsEffort: true,
    // Runtime levels; a custom model may only declare from this list.
    effortLevels: ['low', 'high', 'max'],
    // No resolveEditAnchor facet: transcripts are append-only for this
    // provider today, so editing stays unavailable even though forking
    // (session/fork over the app-server, after a resume) works.
    supportsMessageEditing: false,
    supportsSessionForking: true,
    supportsCompaction: true,
    supportsNativeScheduling: false,
    mcp: {
      scopes: ['user', 'project'],
      transports: ['stdio', 'http'],
      supportsWorkingDirectory: false,
      supportsEnvVarIndirection: false,
    },
  },
  antigravity: {
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    supportsFiles: true,
    supportsAbort: true,
    supportsSteering: false,
    supportsContextClearing: true,
    supportsSideQuestions: true,
    // ACP runtime bridges session/request_permission onto the pending-card
    // gateway (the print path still cannot ask); the facet is live behind the
    // ACP runtime is the sole Antigravity runtime.
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsQuota: true,
    supportsQuotaReset: false,
    supportsEffort: true,
    // Runtime levels; a custom model may only declare from this list.
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsMessageEditing: false,
    supportsSessionForking: true,
    supportsCompaction: true,
    supportsNativeScheduling: false,
    mcp: {
      scopes: ['user', 'project'],
      transports: ['stdio', 'http', 'sse'],
      supportsWorkingDirectory: false,
      supportsEnvVarIndirection: false,
    },
  },
};

test('the derived matrix matches the reviewed baseline', () => {
  const matrix = providerCapabilitiesService.listAllProviderCapabilities();
  // Comparing entries alone misses a provider that vanished from both registry and catalog.
  assert.deepEqual(matrix.map(({ provider }) => provider).sort(), Object.keys(BASELINE).sort());
  for (const capabilities of matrix) {
    const expected = BASELINE[capabilities.provider];
    assert.ok(expected, `unexpected provider in the derived matrix: ${capabilities.provider}`);
    assert.deepEqual(capabilities, { provider: capabilities.provider, ...expected });
  }
});

test('the catalog covers exactly the registered providers with valid mode tables', () => {
  const registered = providerRegistry.listProviders().map((provider) => provider.id).sort();
  const catalogued = Object.keys(PROVIDER_CATALOG).sort();
  assert.deepEqual(catalogued, registered, 'catalog and registry must cover the same provider set');

  for (const [provider, entry] of Object.entries(PROVIDER_CATALOG)) {
    assert.ok(
      entry.permissionModes.includes(entry.defaultPermissionMode),
      `${provider}: defaultPermissionMode must be one of permissionModes`,
    );
    assert.ok(entry.permissionModes.length > 0, `${provider}: permissionModes must not be empty`);
    assert.ok(entry.defaultModel.length > 0, `${provider}: defaultModel must be declared`);
  }
});

test('the catalog fallback default matches each static provider models definition DEFAULT', async () => {
  const { CLAUDE_PREDEFINED_MODELS } = await import('../list/claude/claude-models.provider.js');
  const { CURSOR_PREDEFINED_MODELS } = await import('../list/cursor/cursor-models.provider.js');
  const { OPENCODE_PREDEFINED_MODELS } = await import('../list/opencode/opencode-models.provider.js');
  const { ZCODE_BUILTIN_MODELS } = await import('../list/zcode/zcode-models.provider.js');
  const { ANTIGRAVITY_BUILTIN_MODELS } = await import('../list/antigravity/antigravity-models.provider.js');

  const defaults = {
    claude: CLAUDE_PREDEFINED_MODELS.DEFAULT,
    cursor: CURSOR_PREDEFINED_MODELS.DEFAULT,
    opencode: OPENCODE_PREDEFINED_MODELS.DEFAULT,
    zcode: ZCODE_BUILTIN_MODELS.DEFAULT,
    antigravity: ANTIGRAVITY_BUILTIN_MODELS.DEFAULT,
  };

  for (const [provider, defaultModel] of Object.entries(defaults)) {
    assert.equal(
      PROVIDER_CATALOG[provider as keyof typeof PROVIDER_CATALOG].defaultModel,
      defaultModel,
      `${provider}: catalog defaultModel drifted from the models definition`,
    );
  }
});
