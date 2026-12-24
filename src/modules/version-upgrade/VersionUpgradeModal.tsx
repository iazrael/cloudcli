import { ArrowRight, ExternalLink, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { SelfUpdateDialog } from '@/modules/version-upgrade/SelfUpdateDialog';
import type { ReleaseInfo, SystemUpdateController } from '@/shared/types';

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

/** Used by the sidebar to show GitHub release notes, or the self-update dialog on a PM2-supervised git checkout. */
export function VersionUpgradeModal({
    isOpen, onClose, releaseInfo, currentVersion, latestVersion, updateAvailable, selfUpdate,
}: VersionUpgradeModalProps) {
    const { t } = useTranslation('common');
    // Id of the update job this page started. Kept above the dialog because a finished
    // job clears the "update available" flags that would otherwise keep it on screen.
    const [startedJobId, setStartedJobId] = useState<string | null>(null);
    if (!isOpen) return null;

    if (selfUpdate && (selfUpdate.updateAvailable || selfUpdate.isUpdating || startedJobId)) {
        return (
            <SelfUpdateDialog onClose={onClose} selfUpdate={selfUpdate}
                startedJobId={startedJobId} onJobStarted={setStartedJobId} />
        );
    }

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

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <button className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose}
                aria-label={t('versionUpdate.ariaLabels.closeModal')} tabIndex={-1} />
            <section role="dialog" aria-modal="true" aria-label={title}
                className="relative flex max-h-[90dvh] w-full min-w-0 max-w-xl flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-800">
                <div className="overflow-y-auto overscroll-contain p-5 [overflow-wrap:anywhere]">
                    <header className="flex items-start justify-between gap-2">
                        <div>
                            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h2>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                                CloudCLI {currentVersion}
                                {hasUpdate && <>
                                    <ArrowRight size={16} aria-hidden />
                                    <strong className="text-blue-600 dark:text-blue-400">{latestVersion}</strong>
                                </>}
                            </div>
                        </div>
                        <button onClick={onClose} aria-label={t('versionUpdate.buttons.close')}
                            className="-mr-2 -mt-2 rounded-lg p-2 text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700">
                            <X size={20} />
                        </button>
                    </header>
                    {notes && (
                        <div className="prose prose-sm mt-4 max-w-none border-t border-gray-200 pt-4 dark:prose-invert dark:border-gray-700">
                            <ReactMarkdown remarkPlugins={[remarkGfm]} components={changelogComponents}>{notes}</ReactMarkdown>
                        </div>
                    )}
                    {hasUpdate && <p className="mt-5 text-sm text-gray-600 dark:text-gray-300">{t('versionUpdate.serverHint')}</p>}
                </div>
                <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-200 p-3 text-sm font-medium dark:border-gray-700">
                    <button onClick={onClose} className="rounded-lg px-4 py-3 text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700">
                        {t(hasUpdate ? 'versionUpdate.buttons.later' : 'versionUpdate.buttons.close')}
                    </button>
                    {release?.htmlUrl && (
                        <a href={release.htmlUrl} target="_blank" rel="noopener noreferrer"
                            className="flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-3 text-white hover:bg-blue-700">
                            {t('versionUpdate.viewFullRelease')} <ExternalLink size={15} aria-hidden />
                        </a>
                    )}
                </footer>
            </section>
        </div>
    );
}

const changelogComponents = {
    a: ({ href, children }: { href?: string; children?: ReactNode }) => (
        <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline dark:text-blue-400">
            {children}
        </a>
    ),
};
