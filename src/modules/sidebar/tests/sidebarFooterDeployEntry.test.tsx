import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import type { SystemUpdateController, SystemUpdateStatus } from '@/shared/types';

/**
 * Pins the deploy entry of the sidebar footer: an install with a deployable
 * source repository (`deployConfigured`) shows the row only while there is
 * something to do — a deployable build, a running job, or a broken deploy
 * configuration — and stays hidden when the build is up to date. Installs
 * without one keep the old availability-gated banner.
 */

const identityT = ((key: string) => key) as unknown as TFunction;

function makeStatus(overrides: Partial<SystemUpdateStatus> = {}): SystemUpdateStatus {
    return {
        supported: true, reason: null, installStrategy: 'fixed-runtime', versionSource: null,
        canStart: false, blockReason: 'up-to-date', statusError: null,
        branch: 'main', upstream: null,
        headCommit: 'aaaaaaa1', builtCommit: 'aaaaaaa1', remoteCommit: null,
        ahead: 0, behind: 0, diverged: false, dirtyFiles: [], availableMode: null,
        commits: [], lastFetchedAt: null, fetchError: null,
        deployConfigured: true, repoVersion: '2.39.0', job: null,
        ...overrides,
    };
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

function renderFooter(selfUpdate: SystemUpdateController, updateAvailable = false) {
    return render(
        <SidebarFooter
            updateAvailable={updateAvailable}
            selfUpdate={selfUpdate}
            restartRequired={false}
            releaseInfo={null}
            latestVersion={null}
            onShowVersionModal={vi.fn()}
            onShowSettings={vi.fn()}
            t={identityT}
        />,
    );
}

describe('SidebarFooter deploy entry', () => {
    it('hides the entry entirely while the build is up to date', () => {
        renderFooter(makeController(makeStatus()));
        // Neither the neutral build row nor the deploy-status hint renders.
        expect(screen.queryByText('version.deployUpToDate')).toBeNull();
        expect(screen.queryByText('version.deployOpenHint')).toBeNull();
    });

    it('highlights a deployable source repository and opens the version modal', () => {
        const onShowVersionModal = vi.fn();
        render(
            <SidebarFooter
                updateAvailable={false}
                selfUpdate={makeController(makeStatus({
                    headCommit: 'eeeeeee4', builtCommit: 'aaaaaaa1', availableMode: 'deploy', repoVersion: '2.40.0',
                }))}
                restartRequired={false}
                releaseInfo={null}
                latestVersion={null}
                onShowVersionModal={onShowVersionModal}
                onShowSettings={vi.fn()}
                t={identityT}
            />,
        );
        expect(screen.getAllByText('version.deployAvailable').length).toBeGreaterThan(0);
        expect(screen.getAllByText('version.deployActionHint').length).toBeGreaterThan(0);
        fireEvent.click(screen.getAllByText('version.deployAvailable')[0]);
        expect(onShowVersionModal).toHaveBeenCalledOnce();
    });

    it('points at the running job while a deploy updates', () => {
        renderFooter(makeController(makeStatus({
            availableMode: null,
            blockReason: 'already-running',
            job: {
                id: 'job-1', mode: 'deploy', installStrategy: 'fixed-runtime', state: 'running', step: 'stage-install',
                error: null, logTail: ['$ pnpm build'],
                startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, fromCommit: 'aaaaaaa1', targetCommit: 'eeeeeee4',
            },
        })));
        expect(screen.getAllByText('version.updating').length).toBeGreaterThan(0);
        expect(screen.getAllByText('version.viewProgress').length).toBeGreaterThan(0);
    });

    it('labels an invalid or unsupervised deploy configuration as unavailable rather than up to date', () => {
        renderFooter(makeController(makeStatus({
            supported: false,
            reason: 'repo-invalid',
            blockReason: 'repo-invalid',
            statusError: 'missing package.json',
            repoVersion: null,
        })));
        expect(screen.getAllByText('version.deployUnavailable').length).toBeGreaterThan(0);
        expect(screen.queryByText('version.deployUpToDate')).toBeNull();
    });

    it('renders no entry for installs without a deployable source repository', () => {
        renderFooter(makeController(makeStatus({ deployConfigured: false })));
        expect(screen.queryByText('version.deployUpToDate')).toBeNull();
        expect(screen.queryByText('version.deployAvailable')).toBeNull();
    });

    it('offers a reload entry when a newer build is already live', () => {
        const replaceSpy = vi.fn();
        const originalLocation = window.location;
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, href: 'http://localhost:3030/session/s1', replace: replaceSpy },
        });
        try {
            renderFooter(makeController(makeStatus(), { reloadAvailable: true }));
            expect(screen.getAllByText('version.reloadReady').length).toBeGreaterThan(0);
            expect(screen.getAllByText('version.reloadHint').length).toBeGreaterThan(0);
            fireEvent.click(screen.getAllByText('version.reloadReady')[0]);
            expect(replaceSpy).toHaveBeenCalledOnce();
            expect(replaceSpy.mock.calls[0][0]).toContain('_hardReload=');
        } finally {
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
        }
    });
});
