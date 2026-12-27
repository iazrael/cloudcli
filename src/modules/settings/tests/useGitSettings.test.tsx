import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { useGitSettings } from '@/modules/settings/hooks/useGitSettings';
import { api } from '@/shared/api';

afterEach(() => { vi.restoreAllMocks(); });

test('apply reloads the backup and a rejected restore keeps it available', async () => {
  const identity = { gitName: 'Example', gitEmail: 'example@example.invalid' };
  const backup = { ...identity, savedAt: '2026-12-27' };
  const load = vi.spyOn(api.user, 'gitConfig')
    .mockResolvedValueOnce(Response.json(identity))
    .mockResolvedValueOnce(Response.json({ ...identity, globalBackup: backup }));
  vi.spyOn(api.user, 'applyGitConfigGlobal').mockResolvedValue(Response.json({}));
  vi.spyOn(api.user, 'restoreGitConfigGlobal').mockResolvedValue(Response.json({ error: 'Failed' }, { status: 400 }));
  const { result } = renderHook(() => useGitSettings());
  await waitFor(() => expect(result.current.gitName).toBe(identity.gitName));
  await act(async () => { await result.current.applyGlobal(); });
  expect(result.current.saveStatus).toBe('success');
  expect(result.current.globalBackup).toEqual(backup);
  await act(async () => { await result.current.restoreGlobal(); });
  expect(result.current.saveStatus).toBe('error');
  expect(result.current.globalBackup).toEqual(backup);
  expect(load).toHaveBeenCalledTimes(2);
});
