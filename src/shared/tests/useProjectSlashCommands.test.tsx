import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * The composer's `/` menu and the quick settings Commands tab must offer the
 * same list, so both read it from this hook. It assembles the server's
 * built-in and custom commands with the provider's skills — each skill once,
 * however many plugin folders expose it — and reports loading and failure so a
 * list can tell "nothing yet" from "nothing" from "broken".
 */

const listCommands = vi.fn();
const listSkills = vi.fn();
const capabilityMap = vi.fn();

// The capability matrix decides which engine commands the provider offers.
vi.mock('@/shared/hooks/useProviderCapabilities', () => ({
  useProviderCapabilitiesMap: () => capabilityMap(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    commands: { list: (...args: unknown[]) => listCommands(...args) },
    providers: { skills: (...args: unknown[]) => listSkills(...args) },
  },
}));

const project: Project = {
  projectId: 'p1',
  displayName: 'Triage',
  fullPath: '/work/triage-repo',
};

const jsonResponse = (body: unknown, ok = true) => ({ ok, json: async () => body });

beforeEach(() => {
  listCommands.mockReset();
  listSkills.mockReset();
  capabilityMap.mockReset();
  capabilityMap.mockReturnValue({ capabilities: null, loaded: false });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

test('assembles built-in, deduped skills and custom commands in that order', async () => {
  listCommands.mockResolvedValue(jsonResponse({
    builtIn: [{ name: '/help', description: 'Show help' }],
    custom: [{ name: '/deploy', description: 'Deploy it' }],
  }));
  listSkills.mockResolvedValue(jsonResponse({
    success: true,
    data: {
      skills: [
        { name: 'review', command: '/review', scope: 'plugin', description: 'Review code', pluginName: 'a', sourcePath: '/a' },
        { name: 'review', command: '/review', scope: 'plugin', description: 'Review code', pluginName: 'b', sourcePath: '/b' },
        { name: 'commit', command: '/commit', scope: 'user', description: 'Write a commit' },
      ],
    },
  }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type]),
    [['/help', 'built-in'], ['/review', 'skill'], ['/commit', 'skill'], ['/deploy', 'custom']],
  );
  const review = result.current.commands[1];
  assert.equal(review.namespace, 'skill');
  assert.equal(review.path, '/a');
  assert.deepEqual(review.metadata, {
    type: 'plugin',
    scope: 'plugin',
    sourcePath: '/a',
    pluginName: 'a',
    pluginId: undefined,
    skillName: 'review',
  });
  assert.equal(result.current.error, false);
  assert.deepEqual(listCommands.mock.calls[0], ['/work/triage-repo']);
  assert.deepEqual(listSkills.mock.calls[0], ['claude', { workspacePath: '/work/triage-repo' }]);
});

test('no project yields an empty list without a request', async () => {
  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(null, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(result.current.commands, []);
  assert.equal(result.current.error, false);
  assert.equal(listCommands.mock.calls.length, 0);
});

test('a failed command request yields an empty list and the error flag', async () => {
  listCommands.mockResolvedValue(jsonResponse({}, false));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.error, true));
  assert.deepEqual(result.current.commands, []);
  assert.equal(result.current.isLoading, false);
});

test('a failed skills request keeps the server commands', async () => {
  capabilityMap.mockReturnValue({ capabilities: { claude: { supportsContextClearing: true } }, loaded: true });
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/clear' }], custom: [] }));
  listSkills.mockResolvedValue(jsonResponse({}, false));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(result.current.commands.map((command) => command.name), ['/clear']);
  assert.equal(result.current.error, false);
});

test('a disabled consumer does not request until it is enabled', async () => {
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/help' }], custom: [] }));
  listSkills.mockResolvedValue(jsonResponse({ data: { skills: [] } }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result, rerender } = renderHook(
    ({ enabled }: { enabled: boolean }) => useProjectSlashCommands(project, 'claude', { enabled }),
    { initialProps: { enabled: false } },
  );

  assert.equal(listCommands.mock.calls.length, 0);
  assert.deepEqual(result.current.commands, []);

  rerender({ enabled: true });
  await waitFor(() => assert.equal(result.current.commands.length, 1));
  assert.equal(listCommands.mock.calls.length, 1);
});

test('a provider that compacts offers /compact after the built-ins, as text for the engine', async () => {
  capabilityMap.mockReturnValue({ capabilities: { zcode: { supportsCompaction: true } }, loaded: true });
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/help' }], custom: [{ name: '/deploy' }] }));
  listSkills.mockResolvedValue(jsonResponse({ data: { skills: [{ name: 'review', command: '/review', scope: 'user' }] } }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { isEnginePromptCommand } = await import('@/shared/utils');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'zcode'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(
    result.current.commands.map((command) => [command.name, command.type]),
    [['/help', 'built-in'], ['/compact', 'engine'], ['/review', 'skill'], ['/deploy', 'custom']],
  );
  assert.equal(isEnginePromptCommand(result.current.commands[1]), true);
  assert.equal(isEnginePromptCommand(result.current.commands[2]), true);
  assert.equal(isEnginePromptCommand(result.current.commands[0]), false);
});

test('/compact is not offered before the matrix loads, nor by a provider that cannot compact', async () => {
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/help' }], custom: [] }));
  listSkills.mockResolvedValue(jsonResponse({ data: { skills: [] } }));
  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');

  const loading = renderHook(() => useProjectSlashCommands(project, 'zcode'));
  await waitFor(() => assert.equal(loading.result.current.isLoading, false));
  assert.deepEqual(loading.result.current.commands.map((command) => command.name), ['/help']);

  capabilityMap.mockReturnValue({ capabilities: { cursor: { supportsCompaction: false } }, loaded: true });
  const cursor = renderHook(() => useProjectSlashCommands(project, 'cursor'));
  await waitFor(() => assert.equal(cursor.result.current.isLoading, false));
  assert.deepEqual(cursor.result.current.commands, []);
  assert.equal(listSkills.mock.calls.length, 1, 'retired session does not probe its CLI skills');
});

test('a project command of the same name keeps /compact and the engine entry is not added twice', async () => {
  capabilityMap.mockReturnValue({ capabilities: { claude: { supportsCompaction: true } }, loaded: true });
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [], custom: [{ name: '/compact', description: 'Mine' }] }));
  listSkills.mockResolvedValue(jsonResponse({ data: { skills: [] } }));

  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  const { result } = renderHook(() => useProjectSlashCommands(project, 'claude'));

  await waitFor(() => assert.equal(result.current.isLoading, false));
  assert.deepEqual(result.current.commands.map((command) => [command.name, command.type]), [['/compact', 'custom']]);
});

test('shows the built-in /clear only when the provider supports it', async () => {
  const { useProjectSlashCommands } = await import('@/shared/hooks/useProjectSlashCommands');
  listCommands.mockResolvedValue(jsonResponse({ builtIn: [{ name: '/clear' }, { name: '/help' }] }));
  listSkills.mockResolvedValue(jsonResponse({ data: { skills: [] } }));
  const { result, rerender } = renderHook(() => useProjectSlashCommands(project, 'antigravity'));
  await waitFor(() => assert.ok(result.current.commands.length));
  assert.deepEqual(result.current.commands.map((command) => command.name), ['/help']);
  capabilityMap.mockReturnValue({ capabilities: { antigravity: { supportsContextClearing: true } } });
  rerender();
  assert.deepEqual(result.current.commands.map((command) => command.name), ['/clear', '/help']);
});
