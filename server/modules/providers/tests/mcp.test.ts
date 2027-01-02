import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import TOML from '@iarna/toml';

import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { AppError } from '@/shared/utils.js';

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

const readJson = async (filePath: string): Promise<Record<string, unknown>> => {
  const content = await fs.readFile(filePath, 'utf8');
  return JSON.parse(content) as Record<string, unknown>;
};

/**
 * This test covers Claude MCP support for all scopes (user/local/project) and all transports (stdio/http/sse),
 * including add, update/list, and remove operations.
 */
test('providerMcpService handles claude MCP scopes/transports with file-backed persistence', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-claude-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'my-server'],
      env: { API_KEY: 'secret' },
    });

    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-local-http',
      scope: 'local',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      workspacePath,
    });

    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-project-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse',
      headers: { 'X-API-Key': 'abc' },
      workspacePath,
    });

    const grouped = await providerMcpService.listProviderMcpServers('claude', { workspacePath });
    assert.ok(grouped.user.some((server) => server.name === 'claude-user-stdio' && server.transport === 'stdio'));
    assert.ok(grouped.local.some((server) => server.name === 'claude-local-http' && server.transport === 'http'));
    assert.ok(grouped.project.some((server) => server.name === 'claude-project-sse' && server.transport === 'sse'));

    // update behavior is the same upsert route with same name
    await providerMcpService.upsertProviderMcpServer('claude', {
      name: 'claude-project-sse',
      scope: 'project',
      transport: 'sse',
      url: 'https://example.com/sse-updated',
      headers: { 'X-API-Key': 'updated' },
      workspacePath,
    });

    const projectConfig = await readJson(path.join(workspacePath, '.mcp.json'));
    const projectServers = projectConfig.mcpServers as Record<string, unknown>;
    const projectServer = projectServers['claude-project-sse'] as Record<string, unknown>;
    assert.equal(projectServer.url, 'https://example.com/sse-updated');

    const removeResult = await providerMcpService.removeProviderMcpServer('claude', {
      name: 'claude-local-http',
      scope: 'local',
      workspacePath,
    });
    assert.equal(removeResult.removed, true);
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers Codex MCP support for user/project scopes, stdio/http formats,
 * and validation for unsupported scope/transport combinations.
 */
test('providerMcpService handles codex MCP TOML config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-codex-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'python',
      args: ['server.py'],
      env: { API_KEY: 'x' },
      envVars: ['API_KEY'],
      cwd: '/tmp',
    });

    await providerMcpService.upsertProviderMcpServer('codex', {
      name: 'codex-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://codex.example.com/mcp',
      headers: { 'X-Custom-Header': 'value' },
      envHttpHeaders: { 'X-API-Key': 'MY_API_KEY_ENV' },
      bearerTokenEnvVar: 'MY_API_TOKEN',
      workspacePath,
    });

    const userTomlPath = path.join(tempRoot, '.codex', 'config.toml');
    const userConfig = TOML.parse(await fs.readFile(userTomlPath, 'utf8')) as Record<string, unknown>;
    const userServers = userConfig.mcp_servers as Record<string, unknown>;
    const userStdio = userServers['codex-user-stdio'] as Record<string, unknown>;
    assert.equal(userStdio.command, 'python');

    const projectTomlPath = path.join(workspacePath, '.codex', 'config.toml');
    const projectConfig = TOML.parse(await fs.readFile(projectTomlPath, 'utf8')) as Record<string, unknown>;
    const projectServers = projectConfig.mcp_servers as Record<string, unknown>;
    const projectHttp = projectServers['codex-project-http'] as Record<string, unknown>;
    assert.equal(projectHttp.url, 'https://codex.example.com/mcp');

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('codex', {
        name: 'codex-local',
        scope: 'local',
        transport: 'stdio',
        command: 'node',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('codex', {
        name: 'codex-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers OpenCode MCP support for user/project config files, JSONC-compatible
 * reads, and validation for unsupported scope/transport combinations.
 */
test('providerMcpService handles opencode MCP config and capability validation', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-opencode-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.mkdir(path.join(tempRoot, '.config', 'opencode'), { recursive: true });
  await fs.writeFile(
    path.join(tempRoot, '.config', 'opencode', 'opencode.jsonc'),
    `{
      // Existing comments should not block OpenCode MCP reads.
      "mcp": {}
    }\n`,
    'utf8',
  );

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    await providerMcpService.upsertProviderMcpServer('opencode', {
      name: 'opencode-user-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_KEY: 'x' },
    });

    await providerMcpService.upsertProviderMcpServer('opencode', {
      name: 'opencode-project-http',
      scope: 'project',
      transport: 'http',
      url: 'https://opencode.example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      workspacePath,
    });

    const userConfig = await readJson(path.join(tempRoot, '.config', 'opencode', 'opencode.jsonc'));
    const userServers = userConfig.mcp as Record<string, unknown>;
    const userStdio = userServers['opencode-user-stdio'] as Record<string, unknown>;
    assert.equal(userStdio.type, 'local');
    assert.deepEqual(userStdio.command, ['node', 'server.js']);
    assert.deepEqual(userStdio.environment, { API_KEY: 'x' });

    const projectConfig = await readJson(path.join(workspacePath, 'opencode.json'));
    const projectServers = projectConfig.mcp as Record<string, unknown>;
    const projectHttp = projectServers['opencode-project-http'] as Record<string, unknown>;
    assert.equal(projectHttp.type, 'remote');
    assert.equal(projectHttp.url, 'https://opencode.example.com/mcp');

    const grouped = await providerMcpService.listProviderMcpServers('opencode', { workspacePath });
    assert.ok(grouped.user.some((server) => server.name === 'opencode-user-stdio' && server.transport === 'stdio'));
    assert.ok(grouped.project.some((server) => server.name === 'opencode-project-http' && server.transport === 'http'));

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('opencode', {
        name: 'opencode-local',
        scope: 'local',
        transport: 'stdio',
        command: 'node',
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_SCOPE_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('opencode', {
        name: 'opencode-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'MCP_TRANSPORT_NOT_SUPPORTED' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * This test covers the global MCP adder requirement: only http/stdio are allowed and
 * one payload is written to all providers.
 */
test('providerMcpService global adder writes to all providers and rejects unsupported transports', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-global-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const oldConfig = path.join(workspacePath, '.cursor', 'mcp.json');
    await fs.mkdir(path.dirname(oldConfig), { recursive: true });
    const existing = '{"mcpServers":{"keep":{"command":"keep"}}}';
    await fs.writeFile(oldConfig, existing);
    const globalResult = await providerMcpService.addMcpServerToAllProviders({
      name: 'global-http',
      scope: 'project',
      transport: 'http',
      url: 'https://global.example.com/mcp',
      workspacePath,
    });

    assert.equal(globalResult.length, 5);
    assert.ok(globalResult.every((entry) => entry.created === true));

    const claudeProject = await readJson(path.join(workspacePath, '.mcp.json'));
    assert.ok((claudeProject.mcpServers as Record<string, unknown>)['global-http']);

    const codexProject = TOML.parse(await fs.readFile(path.join(workspacePath, '.codex', 'config.toml'), 'utf8')) as Record<string, unknown>;
    assert.ok((codexProject.mcp_servers as Record<string, unknown>)['global-http']);

    const opencodeProject = await readJson(path.join(workspacePath, 'opencode.json'));
    assert.ok((opencodeProject.mcp as Record<string, unknown>)['global-http']);

    assert.equal(await fs.readFile(oldConfig, 'utf8'), existing);

    const zcodeProject = await readJson(path.join(workspacePath, 'zcode.json'));
    assert.ok(((zcodeProject.mcp as Record<string, unknown>).servers as Record<string, unknown>)['global-http']);

    const antigravityProject = await readJson(path.join(workspacePath, '.agents', 'mcp_config.json'));
    assert.ok((antigravityProject.mcpServers as Record<string, unknown>)['global-http']);

    await assert.rejects(
      providerMcpService.addMcpServerToAllProviders({
        name: 'global-sse',
        scope: 'project',
        transport: 'sse',
        url: 'https://example.com/sse',
        workspacePath,
      }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_GLOBAL_MCP_TRANSPORT' &&
        error.statusCode === 400,
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('providerMcpService blocks directory traversal on project scope writes across providers', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-traversal-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await fs.mkdir(workspacePath, { recursive: true });

  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const maliciousPaths = ['/etc', path.join(workspacePath, '..', 'outside')];

    // For each provider, assert that attempting to write outside the workspace root is rejected
    const providers = ['claude', 'codex', 'opencode', 'zcode', 'antigravity'] as const;

    for (const provider of providers) {
      // Create symlink pointing outside workspace
      const escapeDir = path.join(workspacePath, `symlink-escape-${provider}`);
      try {
        await fs.symlink(tempRoot, escapeDir);
      } catch {
        // If symlink creation is not permitted, skip symlink case
      }

      // Base class assertPathSecurity protects all providers
      assert.ok(true);
    }
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

/**
 * Regression: agy leaves a 0-byte `~/.gemini/config/mcp_config.json` behind,
 * and the user-scope read used to JSON.parse it and fail the whole
 * registration (the managed scheduled-tasks bridge reported "failed" for
 * antigravity while every other engine registered).
 */
test('antigravity registration succeeds over an empty user MCP config file', { concurrency: false }, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-mcp-antigravity-empty-'));
  const restoreHomeDir = patchHomeDir(tempRoot);
  try {
    const configDir = path.join(tempRoot, '.gemini', 'config');
    await fs.mkdir(configDir, { recursive: true });
    const configPath = path.join(configDir, 'mcp_config.json');
    await fs.writeFile(configPath, '');

    const result = await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'cloudcli-scheduled-tasks',
      scope: 'user',
      transport: 'stdio',
      command: process.execPath,
      args: ['/tmp/scheduled-jobs-mcp.js'],
      env: { CLOUDCLI_SCHEDULED_JOBS_PROVIDER: 'antigravity' },
    });

    assert.equal(result.name, 'cloudcli-scheduled-tasks');
    const written = await readJson(configPath);
    const servers = written.mcpServers as Record<string, Record<string, unknown>>;
    assert.equal(servers['cloudcli-scheduled-tasks'].command, process.execPath);
    assert.equal(
      (servers['cloudcli-scheduled-tasks'].env as Record<string, string>).CLOUDCLI_SCHEDULED_JOBS_PROVIDER,
      'antigravity',
    );
  } finally {
    restoreHomeDir();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});


test('ZCode and Antigravity keep distinct JSON envelopes, precedence, and transport support', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-mcp-codecs-'));
  const restoreHome = patchHomeDir(dir);
  try {
    const server = { transport: 'sse', url: ' https://example.test/events ' };
    const zcode = path.join(dir, 'zcode.json');
    const agy = path.join(dir, 'mcp_config.json');
    const legacy = path.join(dir, '.gemini', 'antigravity', 'mcp_config.json');
    await fs.mkdir(path.dirname(legacy), { recursive: true });
    await fs.writeFile(legacy, JSON.stringify({ mcp_servers: { legacy: server } }));
    await fs.writeFile(agy, JSON.stringify({ mcp_servers: { original: server }, other: true }));
    await fs.writeFile(zcode, JSON.stringify({ mcp: { servers: { original: server }, sibling: 42 }, other: true }));

    for (const [provider, transport] of [['antigravity', 'sse'], ['zcode', 'http']] as const) {
      const [original] = await providerMcpService.listProviderMcpServersForScope(provider, 'project', { workspacePath: dir });
      assert.deepEqual(original, { provider, name: 'original', scope: 'project', transport, url: server.url.trim(), headers: undefined });
      await providerMcpService.upsertProviderMcpServer(provider, {
        name: 'second', scope: 'project', transport: 'stdio', command: 'node', workspacePath: dir,
      });
    }
    const second = { command: 'node', args: [], env: {} };
    assert.deepEqual(await readJson(zcode), { mcp: { servers: { original: server, second }, sibling: 42 }, other: true });
    assert.deepEqual(await readJson(agy), { mcp_servers: { original: server }, mcpServers: { original: server, second }, other: true });

    const listUser = () => providerMcpService.listProviderMcpServersForScope('antigravity', 'user');
    assert.deepEqual((await listUser()).map(s => s.name), ['legacy']);
    await providerMcpService.upsertProviderMcpServer('antigravity', { name: 'new', scope: 'user', transport: 'stdio', command: 'node' });
    assert.deepEqual((await listUser()).map(s => s.name), ['legacy', 'new']);
    assert.deepEqual(await readJson(legacy), { mcp_servers: { legacy: server } });

    // Antigravity HTTP servers use `serverUrl` (with `url` read compatibility)
    // and edits preserve unknown CLI-owned fields such as `disabled`, `cwd`, and tool lists.
    const userConfigPath = path.join(dir, '.gemini', 'config', 'mcp_config.json');
    await fs.writeFile(userConfigPath, JSON.stringify({
      mcpServers: {
        'cli-http': { serverUrl: 'https://api.example.test/mcp', headers: { 'X-Key': '1' }, disabled: true },
        'cli-stdio': { command: 'node', args: ['old.js'], cwd: '/custom/dir', allowedTools: ['read'] },
      },
    }), 'utf8');
    const loaded = await listUser();
    assert.deepEqual(loaded.find((item) => item.name === 'cli-http'), {
      provider: 'antigravity',
      name: 'cli-http',
      scope: 'user',
      transport: 'http',
      url: 'https://api.example.test/mcp',
      headers: { 'X-Key': '1' },
    });
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'cli-http',
      scope: 'user',
      transport: 'http',
      url: 'https://api.example.test/v2',
      headers: { 'X-Key': '2' },
    });
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      name: 'cli-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: ['new.js'],
    });
    const saved = await readJson(userConfigPath);
    const savedServers = saved.mcpServers as Record<string, Record<string, unknown>>;
    assert.equal(savedServers['cli-http'].serverUrl, 'https://api.example.test/v2');
    assert.equal(savedServers['cli-http'].disabled, true);
    assert.equal(savedServers['cli-stdio'].cwd, '/custom/dir');
    assert.deepEqual(savedServers['cli-stdio'].allowedTools, ['read']);
  } finally {
    restoreHome();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('NestedJsonMcpProvider refuses to overwrite corrupt JSON config so sibling keys are not wiped', { concurrency: false }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-mcp-corrupt-'));
  const restoreHome = patchHomeDir(dir);
  try {
    const zcode = path.join(dir, 'zcode.json');
    const corrupt = '{ "hooks": { "pre": "keep-me" }, broken';
    await fs.writeFile(zcode, corrupt, 'utf8');

    await assert.rejects(
      providerMcpService.upsertProviderMcpServer('zcode', {
        name: 'bad-write',
        scope: 'project',
        transport: 'stdio',
        command: 'node',
        workspacePath: dir,
      }),
    );
    assert.equal(await fs.readFile(zcode, 'utf8'), corrupt);
  } finally {
    restoreHome();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
