import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const buildInfoState = vi.hoisted(() => ({ commit: '', buildTime: '', describe: '' }));

vi.mock('@/shared/constants', async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, BUILD_INFO: buildInfoState };
});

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
    const base: SystemUpdateStatus = {
        supported: true, reason: null, installStrategy: 'git-checkout', versionSource: 'upstream',
        canStart: true, blockReason: null, statusError: null,
        branch: 'main', upstream: 'origin/main',
        headCommit: 'aaaaaaa1', builtCommit: 'aaaaaaa1', remoteCommit: 'bbbbbbb2',
        ahead: 0, behind: 1, diverged: false, dirtyFiles: [], availableMode: 'pull',
        commits: [{ hash: 'bbbbbbb', subject: 'fix: incoming commit' }],
        lastFetchedAt: null, fetchError: null, deployConfigured: false, repoVersion: null, job: null,
        ...overrides,
    };
    if (overrides.installStrategy === undefined && (base.deployConfigured || base.availableMode === 'deploy')) {
        base.installStrategy = 'fixed-runtime';
    }
    if (overrides.blockReason === undefined) {
        base.blockReason = !base.supported
            ? (base.reason ?? 'not-configured')
            : base.job && (base.job.state === 'running' || base.job.state === 'restarting')
                ? 'already-running'
                : base.installStrategy === 'git-checkout' && base.diverged
                    ? 'diverged'
                    : base.installStrategy === 'git-checkout' && base.availableMode && base.dirtyFiles.length > 0
                        ? 'dirty'
                        : !base.availableMode
                            ? 'up-to-date'
                            : null;
    }
    if (overrides.canStart === undefined) {
        base.canStart = base.blockReason === null;
    }
    return base;
}

function makeController(
    status: SystemUpdateStatus | null,
    overrides: Partial<SystemUpdateController> = {},
): SystemUpdateController {
    return {
        status,
        updateAvailable: Boolean(status?.supported && status.availableMode),
        deployConfigured: Boolean(status?.deployConfigured),
        isUpdating: status?.job?.state === 'running' || status?.job?.state === 'restarting',
        reloadAvailable: false,
        isChecking: false,
        checkNow: vi.fn(async () => status),
        reload: vi.fn(async () => status),
        ...overrides,
    };
}

function modal(selfUpdate: SystemUpdateController) {
    return (
        <VersionUpgradeModal isOpen onClose={vi.fn()} currentVersion="2.37.0" latestVersion="2.38.0"
            updateAvailable releaseInfo={release} selfUpdate={selfUpdate} />
    );
}

beforeEach(() => {
    vi.mocked(api.system.update).mockReset();
    buildInfoState.commit = '';
    buildInfoState.buildTime = '';
    buildInfoState.describe = '';
});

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
        id: 'job-1', mode: 'pull', installStrategy: 'git-checkout', state: 'running', step: 'install',
        error: null, logTail: ['added 3 packages'],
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
    expect(screen.getByText('main@eeeeeee·v2.40.0')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.remote')).toBeNull();
    expect(screen.getByText('versionUpdate.buttons.deploy')).toBeTruthy();
});

it('lists the commits a deploy brings, with the total and a truncation hint', () => {
    render(modal(makeController(makeStatus({
        branch: 'main', upstream: null, remoteCommit: null,
        headCommit: 'eeeeeee4', availableMode: 'deploy', deployConfigured: true,
        behind: 3, commits: [
            { hash: 'eeeeeee', subject: 'fix: newest' },
            { hash: 'ddddddd', subject: 'feat: older' },
        ],
        compareUrl: 'https://github.com/iazrael/cloudcli/compare/aaaaaaa1...eeeeeee4',
    }))));
    expect(screen.getByText('versionUpdate.incomingDeployCommits')).toBeTruthy();
    expect(screen.getByText('fix: newest')).toBeTruthy();
    expect(screen.getByText('feat: older')).toBeTruthy();
    expect(screen.getByText('versionUpdate.moreCommits')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.incomingCommits')).toBeNull();
    const compareLink = screen.getByRole('link', { name: /viewFullCompare/ }) as HTMLAnchorElement;
    expect(compareLink.href).toBe('https://github.com/iazrael/cloudcli/compare/aaaaaaa1...eeeeeee4');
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

it('tells a configured deploy install when it already runs the source HEAD, keeping the source repo view even when dirty', () => {
    render(modal(makeController(makeStatus({
        supported: true, installStrategy: 'fixed-runtime', availableMode: null, behind: 0, commits: [],
        deployConfigured: true, repoVersion: '2.39.0', dirtyFiles: ['src/wip.ts'],
    }))));
    expect(screen.getByText('versionUpdate.deployUpToDate')).toBeTruthy();
    expect(screen.getByText('versionUpdate.sourceRepo')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.remote')).toBeNull();
    expect(screen.getByText('versionUpdate.deploy.dirtyHint')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.blocked.dirty')).toBeNull();
    expect(screen.queryByText('release note')).toBeNull();
});

it('surfaces an invalid source repository error instead of claiming the build is up to date', () => {
    render(modal(makeController(makeStatus({
        supported: false, reason: 'repo-invalid', installStrategy: 'fixed-runtime',
        availableMode: null, behind: 0, commits: [], deployConfigured: true,
        statusError: 'Source repository /bad/repo is missing .git, package.json.',
    }))));
    expect(screen.getByText('versionUpdate.refusal.repo-invalid')).toBeTruthy();
    expect(screen.getByText('Source repository /bad/repo is missing .git, package.json.')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.deployUpToDate')).toBeNull();
    expect(screen.queryByText('versionUpdate.buttons.deploy')).toBeNull();
});

it('hides the deploy action button when the server is not supervised by PM2', () => {
    render(modal(makeController(makeStatus({
        supported: false, reason: 'not-pm2', installStrategy: 'fixed-runtime',
        headCommit: 'eeeeeee4', availableMode: 'deploy', behind: 0, commits: [],
        deployConfigured: true, repoVersion: '2.40.0',
    }))));
    expect(screen.getByText('versionUpdate.refusal.not-pm2')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.buttons.deploy')).toBeNull();
});

it('shows matching notes and submits the exact npm version', async () => {
    vi.mocked(api.system.update).mockResolvedValue(new Response(JSON.stringify({ jobId: 'npm-1' }), { status: 202 }));
    const status = makeStatus({ availableMode: 'npm', installStrategy: 'npm-global', npmVersion: '2.38.0' });
    render(modal(makeController(status)));
    expect(screen.getByText('release note')).toBeTruthy();
    expect(screen.getByText('versionUpdate.npmRestart')).toBeTruthy();
    fireEvent.click(screen.getByText('versionUpdate.buttons.upgrade'));
    await waitFor(() => expect(api.system.update).toHaveBeenCalledWith('2.38.0'));
});

it('does not mix GitHub notes with another npm release', () => {
    render(modal(makeController(makeStatus({ availableMode: 'npm', npmVersion: '2.39.0' }))));
    expect(screen.queryByText('release note')).toBeNull();
    expect(screen.getByText('2.39.0')).toBeTruthy();
});

it('keeps npx manual and offers a copyable command', () => {
    render(modal(makeController(makeStatus({ supported: false, availableMode: null, manualInstall: 'npx' }))));
    expect(screen.getByText('npx @azrael/cloudcli@latest')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.buttons.upgrade')).toBeNull();
});

it('allows another attempt after closing a failed npm job', async () => {
    vi.mocked(api.system.update).mockResolvedValue(new Response(JSON.stringify({ jobId: 'npm-2' }), { status: 202 }));
    const status = makeStatus({ availableMode: 'npm', installStrategy: 'npm-global', npmVersion: '2.38.0' });
    const controller = makeController(status);
    const { rerender } = render(modal(controller));
    fireEvent.click(screen.getByText('versionUpdate.buttons.upgrade'));
    await waitFor(() => expect(controller.reload).toHaveBeenCalledOnce());
    const failed = makeController({ ...status, job: {
        id: 'npm-2', mode: 'npm', installStrategy: 'npm-global', state: 'failed', step: null,
        error: 'failed', logTail: [], startedAt: '', finishedAt: '', fromCommit: 'abc', targetCommit: null,
    } });
    rerender(modal(failed));
    expect(screen.getByText('versionUpdate.failedTitle')).toBeTruthy();
    fireEvent.click(screen.getByText('versionUpdate.buttons.close'));
    rerender(modal(failed));
    expect(screen.getByText('versionUpdate.buttons.upgrade')).toBeTruthy();
});

it('keeps the release notes and rechecks npm when GitHub publishes first', () => {
    const controller = makeController(makeStatus({
        installStrategy: 'npm-global', availableMode: null, npmVersion: '2.37.0',
    }));
    render(modal(controller));
    expect(screen.getByText('release note')).toBeTruthy();
    expect(screen.getByText('versionUpdate.npmPending')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.buttons.upgrade')).toBeNull();
    fireEvent.click(screen.getByText('versionUpdate.buttons.checkNow'));
    expect(controller.checkNow).toHaveBeenCalledOnce();
});

it('shows build time in self-update info rows and npm mode when available', () => {
    buildInfoState.commit = 'v2.40.0-3-gabc1234';
    buildInfoState.buildTime = '2026-12-27 11:20';
    buildInfoState.describe = 'v2.40.0-3-gabc1234';

    const { rerender } = render(modal(makeController(makeStatus({
        deployConfigured: true, availableMode: null, builtCommit: 'aaaaaaa1',
    }))));
    expect(screen.getByText('versionUpdate.buildTime')).toBeTruthy();
    expect(screen.getByText('2026-12-27 11:20')).toBeTruthy();
    expect(screen.getByText('v2.40.0-3-gabc1234')).toBeTruthy();

    rerender(modal(makeController(makeStatus({
        availableMode: 'npm', installStrategy: 'npm-global', npmVersion: '2.38.0',
    }))));
    expect(screen.getByText(/v2\.40\.0-3-gabc1234/)).toBeTruthy();
    expect(screen.getByText(/versionUpdate\.buildTime.*2026-12-27 11:20/)).toBeTruthy();
});

it('highlights the source repo target version only while an update is pending or running', () => {
    const { rerender } = render(modal(makeController(makeStatus({
        branch: 'main', upstream: null, remoteCommit: null, behind: 1, commits: [],
        headCommit: '56d78425a', builtCommit: '38de75b50', repoVersion: '2.41.0',
        availableMode: 'deploy', deployConfigured: true,
    }))));
    const highlighted = screen.getByText('main@56d7842·v2.41.0');
    expect(highlighted.className).toContain('text-blue-700');

    rerender(modal(makeController(makeStatus({
        branch: 'main', upstream: null, remoteCommit: null, behind: 0, commits: [],
        headCommit: '38de75b50', builtCommit: '38de75b50', repoVersion: '2.41.0',
        availableMode: null, deployConfigured: true,
    }))));
    const calm = screen.getByText('main@38de75b·v2.41.0');
    expect(calm.className).not.toContain('text-blue-700');
});

it('shows a manual reload action when reopened after a newer build is live', () => {
    render(modal(makeController(
        makeStatus({
            branch: 'main', upstream: null, remoteCommit: null, behind: 0, commits: [],
            headCommit: '56d78425a', builtCommit: '56d78425a', repoVersion: '2.41.0',
            availableMode: null, deployConfigured: true,
        }),
        { reloadAvailable: true },
    )));
    expect(screen.getByText('versionUpdate.reloadBanner')).toBeTruthy();
    expect(screen.getByText('versionUpdate.buttons.reloadNow')).toBeTruthy();
});
