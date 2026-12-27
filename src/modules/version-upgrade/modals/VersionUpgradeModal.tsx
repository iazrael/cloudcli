import { ArrowRight, ExternalLink, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { UpdateDialogFrame } from '@/modules/version-upgrade/modals/UpdateDialogFrame';
import { SelfUpdateDialog } from '@/modules/version-upgrade/modals/SelfUpdateDialog';
import { BUILD_INFO } from '@/shared/constants';
import type { ReleaseInfo, SystemUpdateController } from '@/shared/types';
import { formatBuildVersion } from '@/shared/utils';

type VersionUpgradeModalProps = {
    isOpen: boolean;
    onClose: () => void;
    releaseInfo: ReleaseInfo | null;
    currentVersion: string;
    latestVersion: string | null;
    updateAvailable: boolean;
    /** Present when the host wires self-update; installs that cannot update themselves still see the release notice. */
    selfUpdate?: SystemUpdateController;
};

/** Used by the sidebar to show GitHub release notes, or the self-update dialog on a PM2-supervised install (git checkout or configured deploy source). */
export function VersionUpgradeModal({
    isOpen, onClose, releaseInfo, currentVersion, latestVersion, updateAvailable, selfUpdate,
}: VersionUpgradeModalProps) {
    const { t } = useTranslation('common');
    // Id of the update job this page started. Kept above the dialog because a finished
    // job clears the "update available" flags that would otherwise keep it on screen.
    const [startedJobId, setStartedJobId] = useState<string | null>(null);
    // Report clipboard failure on browsers that block copying over LAN HTTP.
    const [copyStatus, setCopyStatus] = useState<string | null>(null);
    if (!isOpen) return null;
    const close = () => {
        setStartedJobId(null);
        setCopyStatus(null);
        onClose();
    };
    const manual = selfUpdate?.status?.manualInstall;
    const unavailable = selfUpdate?.status?.reason === 'registry-unavailable';
    const pending = updateAvailable && Boolean(selfUpdate?.status?.npmVersion) && !selfUpdate?.updateAvailable;
    const command = manual === 'npx' ? 'npx @azrael/cloudcli@latest' : 'npm install -g @azrael/cloudcli@latest';
    const copyCommand = async () => {
        try {
            await navigator.clipboard.writeText(command);
            setCopyStatus('versionUpdate.copied');
        } catch (error) {
            console.warn('[SystemUpdate] Clipboard unavailable', error);
            setCopyStatus('versionUpdate.selectCommand');
        }
    };

    const hasUpdate = updateAvailable && Boolean(latestVersion);
    // A local build can be ahead of GitHub. Only show notes for the versions named here.
    const release = hasUpdate || latestVersion === currentVersion ? releaseInfo : null;
    const title = hasUpdate ? t('versionUpdate.title')
        : latestVersion === currentVersion ? t('versionUpdate.upToDate') : t('versionUpdate.currentVersion');
    // The footer links to the release, which already contains the full comparison.
    const notes = release?.body
        .replace(/^\s*\*\*Full Changelog\*\*:.*$/gim, '')
        .replace(/^\s*(?:\[[^\]]+\]\()?https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/compare\/\S+\s*$/gim, '')
        .trim();

    const changelog = notes && (
        <div className="prose prose-sm mt-4 max-w-none border-t border-gray-200 pt-4 dark:prose-invert dark:border-gray-700">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={changelogComponents}>{notes}</ReactMarkdown>
        </div>
    );
    if (selfUpdate && (selfUpdate.deployConfigured || selfUpdate.updateAvailable || selfUpdate.isUpdating || startedJobId)) {
        const matches = latestVersion === selfUpdate.status?.npmVersion;
        return (
            <SelfUpdateDialog onClose={close} selfUpdate={selfUpdate} currentVersion={currentVersion}
                releaseUrl={matches ? release?.htmlUrl : undefined} changelog={matches ? changelog : null}
                startedJobId={startedJobId} onJobStarted={setStartedJobId} />
        );
    }

    return (
        <UpdateDialogFrame title={title} onClose={close}>
                <div className="overflow-y-auto overscroll-contain p-5 [overflow-wrap:anywhere]">
                    <header className="flex items-start justify-between gap-2">
                        <div>
                            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h2>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                                CloudCLI {formatBuildVersion(currentVersion, BUILD_INFO.commit)}
                                {BUILD_INFO.buildTime && (
                                    <span className="text-xs text-gray-500 dark:text-gray-400">{BUILD_INFO.buildTime}</span>
                                )}
                                {hasUpdate && <>
                                    <ArrowRight size={16} aria-hidden />
                                    <strong className="text-blue-600 dark:text-blue-400">{latestVersion}</strong>
                                </>}
                            </div>
                        </div>
                        <button onClick={close} aria-label={t('versionUpdate.buttons.close')}
                            className="-mr-2 -mt-2 rounded-lg p-2 text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700">
                            <X size={20} />
                        </button>
                    </header>
                    {changelog}
                    {hasUpdate && manual && (
                        <div className="mt-4 space-y-2 text-sm">
                            <p>{t(manual === 'npx' ? 'versionUpdate.npxHint' : 'versionUpdate.npmHint')}</p>
                            <code className="block select-all rounded bg-gray-100 p-3 dark:bg-gray-900">{command}</code>
                            <button className="text-blue-600 dark:text-blue-400" onClick={copyCommand}>
                                {t(copyStatus ?? 'versionUpdate.copyCommand')}
                            </button>
                        </div>
                    )}
                    {hasUpdate && selfUpdate && (pending || unavailable) && (
                        <div className="mt-4 space-y-2 text-sm">
                            <p>{t(unavailable ? 'versionUpdate.registryUnavailable' : 'versionUpdate.npmPending')}</p>
                            <button onClick={() => void selfUpdate.checkNow()} disabled={selfUpdate.isChecking}
                                className="text-blue-600 disabled:opacity-50 dark:text-blue-400">
                                {t(selfUpdate.isChecking ? 'versionUpdate.buttons.checking' : 'versionUpdate.buttons.checkNow')}
                            </button>
                        </div>
                    )}
                    {hasUpdate && !manual && !pending && !unavailable && <p className="mt-5 text-sm text-gray-600 dark:text-gray-300">{t('versionUpdate.serverHint')}</p>}
                </div>
                <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-200 p-3 text-sm font-medium dark:border-gray-700">
                    <button onClick={close} className="rounded-lg px-4 py-3 text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700">
                        {t(hasUpdate ? 'versionUpdate.buttons.later' : 'versionUpdate.buttons.close')}
                    </button>
                    {release?.htmlUrl && (
                        <a href={release.htmlUrl} target="_blank" rel="noopener noreferrer"
                            className="flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-3 text-white hover:bg-blue-700">
                            {t('versionUpdate.viewFullRelease')} <ExternalLink size={15} aria-hidden />
                        </a>
                    )}
                </footer>
        </UpdateDialogFrame>
    );
}

const changelogComponents = {
    a: ({ href, children }: { href?: string; children?: ReactNode }) => (
        <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline dark:text-blue-400">
            {children}
        </a>
    ),
};
