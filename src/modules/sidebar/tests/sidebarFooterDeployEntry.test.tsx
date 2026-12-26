import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import type { SystemUpdateController, SystemUpdateStatus } from '@/shared/types';

/**
 * Pins the standing deploy entry of the sidebar footer: an install with a
 * deployable source repository (`deployConfigured`) always shows the row so
 * "merge to main, then deploy" has a place to click, highlighting only while
 * there is something to deploy or a job runs. Installs without one keep the
 * old availability-gated banner.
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
    it('keeps the entry visible and neutral while the build is up to date', () => {
        renderFooter(makeController(makeStatus()));
        // The footer renders desktop and mobile variants; both appear in the DOM.
        expect(screen.getAllByText('version.deployUpToDate').length).toBeGreaterThan(0);
        expect(screen.getAllByText('version.deployOpenHint').length).toBeGreaterThan(0);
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
});
