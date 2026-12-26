import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { VersionUpgradeModal } from '@/modules/version-upgrade';
import { api } from '@/shared/api';
import type { SystemUpdateController, SystemUpdateStatus } from '@/shared/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/context/SessionProtectionContext', () => ({ useBusySessionIdSet: () => new Set(['s1']) }));
vi.mock('@/shared/api', () => ({ api: { system: { update: vi.fn() } } }));

const release = {
    title: 'CloudCLI 2.38.0',
    body: '- release note',
    htmlUrl: 'https://github.com/iazrael/cloudcli/releases/tag/v2.38.0',
    publishedAt: '',
};

function makeStatus(overrides: Partial<SystemUpdateStatus> = {}): SystemUpdateStatus {
    return {
        supported: true, reason: null, branch: 'main', upstream: 'origin/main',
        headCommit: 'aaaaaaa1', builtCommit: 'aaaaaaa1', remoteCommit: 'bbbbbbb2',
        ahead: 0, behind: 1, diverged: false, dirtyFiles: [], availableMode: 'pull',
        commits: [{ hash: 'bbbbbbb', subject: 'fix: incoming commit' }],
        lastFetchedAt: null, fetchError: null, deployConfigured: false, repoVersion: null, job: null,
        ...overrides,
    };
}

function makeController(status: SystemUpdateStatus | null): SystemUpdateController {
    return {
        status,
        updateAvailable: Boolean(status?.supported && status.availableMode),
        deployConfigured: Boolean(status?.deployConfigured),
        isUpdating: status?.job?.state === 'running' || status?.job?.state === 'restarting',
        isChecking: false,
        checkNow: vi.fn(async () => status),
        reload: vi.fn(async () => status),
    };
}

function modal(selfUpdate: SystemUpdateController) {
    return (
        <VersionUpgradeModal isOpen onClose={vi.fn()} currentVersion="2.37.0" latestVersion="2.38.0"
            updateAvailable releaseInfo={release} selfUpdate={selfUpdate} />
    );
}

beforeEach(() => vi.mocked(api.system.update).mockReset());

it('keeps the read-only release notice when the install cannot update itself', () => {
    render(modal(makeController(makeStatus({ supported: false, availableMode: null }))));
    expect(screen.getByText('release note')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.buttons.pullAndRestart')).toBeNull();
});

it('starts an update, follows the job, and stays open once it succeeds', async () => {
    vi.mocked(api.system.update).mockResolvedValue(new Response(JSON.stringify({ jobId: 'job-1' }), { status: 202 }));
    const { rerender } = render(modal(makeController(makeStatus())));
    expect(screen.getByText('fix: incoming commit')).toBeTruthy();
    expect(screen.getByText('versionUpdate.runningSessionsWarning')).toBeTruthy();

    fireEvent.click(screen.getByText('versionUpdate.buttons.pullAndRestart'));
    await waitFor(() => expect(api.system.update).toHaveBeenCalledOnce());

    const job: NonNullable<SystemUpdateStatus['job']> = {
        id: 'job-1', mode: 'pull', state: 'running', step: 'install', error: null, logTail: ['added 3 packages'],
        startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, fromCommit: 'aaaaaaa1', targetCommit: 'bbbbbbb2',
    };
    rerender(modal(makeController(makeStatus({ job }))));
    expect(screen.getByText('added 3 packages')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.buttons.pullAndRestart')).toBeNull();

    // A finished job leaves nothing to update, yet the outcome must stay on screen.
    rerender(modal(makeController(makeStatus({
        availableMode: null, behind: 0, commits: [], job: { ...job, state: 'succeeded' },
    }))));
    expect(screen.getByText('versionUpdate.updateSucceeded')).toBeTruthy();
});

it('blocks the update while the checkout has uncommitted changes', () => {
    render(modal(makeController(makeStatus({ dirtyFiles: ['src/local.ts'] }))));
    expect(screen.getByText('src/local.ts')).toBeTruthy();
    expect((screen.getByText('versionUpdate.buttons.pullAndRestart') as HTMLButtonElement).disabled).toBe(true);
});

it('shows why the server refused to start', async () => {
    vi.mocked(api.system.update).mockResolvedValue(new Response(
        JSON.stringify({ error: { code: 'already-running', message: 'busy' } }), { status: 409 },
    ));
    render(modal(makeController(makeStatus())));
    fireEvent.click(screen.getByText('versionUpdate.buttons.pullAndRestart'));
    expect(await screen.findByText('versionUpdate.refusal.already-running')).toBeTruthy();
});

it('offers deploy for an npm install with a newer source repository', () => {
    render(modal(makeController(makeStatus({
        branch: 'main', upstream: null, remoteCommit: null, behind: 0, commits: [],
        headCommit: 'eeeeeee4', repoVersion: '2.40.0', availableMode: 'deploy', deployConfigured: true,
    }))));
    expect(screen.getByText('versionUpdate.deployHint')).toBeTruthy();
    expect(screen.getByText('main @ eeeeeee · v2.40.0')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.remote')).toBeNull();
    expect(screen.getByText('versionUpdate.buttons.deploy')).toBeTruthy();
});

it('warns about dirty files without blocking a deploy', () => {
    render(modal(makeController(makeStatus({
        branch: 'main', upstream: null, remoteCommit: null, behind: 0, commits: [],
        headCommit: 'eeeeeee4', availableMode: 'deploy', deployConfigured: true,
        dirtyFiles: ['src/local.ts'],
    }))));
    expect(screen.getByText('versionUpdate.deploy.dirtyHint')).toBeTruthy();
    expect((screen.getByText('versionUpdate.buttons.deploy') as HTMLButtonElement).disabled).toBe(false);
});

it('tells a configured deploy install when it already runs the source HEAD', () => {
    render(modal(makeController(makeStatus({
        supported: true, availableMode: null, behind: 0, commits: [],
        deployConfigured: true, repoVersion: '2.39.0',
    }))));
    expect(screen.getByText('versionUpdate.deployUpToDate')).toBeTruthy();
    expect(screen.queryByText('release note')).toBeNull();
});
