import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const buildInfoState = vi.hoisted(() => ({ commit: '', buildTime: '', describe: '' }));

vi.mock('@/shared/constants', async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, BUILD_INFO: buildInfoState };
});

import { VersionUpgradeModal } from '@/modules/version-upgrade';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => {
    buildInfoState.commit = '';
    buildInfoState.buildTime = '';
    buildInfoState.describe = '';
});

const release = {
    title: 'CloudCLI 2.37.0',
    body: '## 修复\n\n- 修复任务\n\n[查看全部变更](https://github.com/iazrael/cloudcli/compare/v1...v2)',
    htmlUrl: 'https://github.com/iazrael/cloudcli/releases/tag/v2.37.0',
    publishedAt: '',
};

it('shows one release link and dismisses without offering installation', () => {
    const close = vi.fn();
    render(<VersionUpgradeModal isOpen onClose={close} currentVersion="2.36.0" latestVersion="2.37.0" updateAvailable releaseInfo={release} />);
    expect(screen.getByText('修复任务')).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe(release.htmlUrl);
    expect(screen.queryByText(/npm|git checkout|updateNow|查看全部变更/)).toBeNull();
    fireEvent.click(screen.getByText('versionUpdate.buttons.later'));
    expect(close).toHaveBeenCalledOnce();
});

it('shows only the current version when the release check is unavailable', () => {
    render(<VersionUpgradeModal isOpen onClose={vi.fn()} currentVersion="2.36.0" latestVersion={null} updateAvailable={false} releaseInfo={null} />);
    expect(screen.getByText('versionUpdate.currentVersion')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('versionUpdate.serverHint')).toBeNull();
});

it('keeps release notes available when already on the published version', () => {
    render(<VersionUpgradeModal isOpen onClose={vi.fn()} currentVersion="2.37.0" latestVersion="2.37.0" updateAvailable={false} releaseInfo={release} />);
    expect(screen.getByText('versionUpdate.upToDate')).toBeTruthy();
    expect(screen.getByText('修复任务')).toBeTruthy();
    expect(screen.queryByText('versionUpdate.serverHint')).toBeNull();
});

it('does not attach older release notes to a newer local build', () => {
    render(<VersionUpgradeModal isOpen onClose={vi.fn()} currentVersion="2.38.0" latestVersion="2.37.0" updateAvailable={false} releaseInfo={release} />);
    expect(screen.getByText(/2\.38\.0/)).toBeTruthy();
    expect(screen.queryByText('修复任务')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
});

it('shows the git hash and build time when build metadata is present', () => {
    buildInfoState.commit = 'v2.40.0-3-gabc1234';
    buildInfoState.buildTime = '2026-12-27 11:20';
    buildInfoState.describe = 'v2.40.0-3-gabc1234';
    render(<VersionUpgradeModal isOpen onClose={vi.fn()} currentVersion="2.40.0" latestVersion={null} updateAvailable={false} releaseInfo={null} />);
    expect(screen.getByText(/v2\.40\.0-3-gabc1234/)).toBeTruthy();
    expect(screen.getByText('2026-12-27 11:20')).toBeTruthy();
});
