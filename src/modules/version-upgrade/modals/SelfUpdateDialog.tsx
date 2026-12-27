import { X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { UpdateDialogFrame } from '@/modules/version-upgrade/modals/UpdateDialogFrame';
import { api } from '@/shared/api';
import { BUILD_INFO } from '@/shared/constants';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import type { SystemUpdateController, SystemUpdateRefusal } from '@/shared/types';
import { hardReloadPage, isDifferentBuildCommit, formatBuildVersion } from '@/shared/utils';

type SelfUpdateDialogProps = {
    onClose: () => void;
    currentVersion: string;
    changelog: ReactNode;
    releaseUrl?: string;
    selfUpdate: SystemUpdateController;
    /** Id of the job this page started; only its outcome reloads the page. */
    startedJobId: string | null;
    onJobStarted: (jobId: string) => void;
};

/** Fast enough to follow build steps, slow enough to stay cheap while the server is down. */
const JOB_POLL_MS = 2000;

const shortHash = (hash: string | null | undefined) => (hash ? hash.slice(0, 7) : '—');

/** Used by VersionUpgradeModal on PM2-supervised installs to run "update and restart" (git checkouts: pull/rebuild; npm runtime installs: deploy) and follow its progress. */
export function SelfUpdateDialog({ onClose, selfUpdate, startedJobId, onJobStarted, currentVersion, changelog, releaseUrl }: SelfUpdateDialogProps) {
    const { t } = useTranslation('common');
    const { status, isUpdating: jobActive, reloadAvailable, isChecking, checkNow, reload } = selfUpdate;
    const runningSessionCount = useBusySessionIdSet().size;
    // The POST is refused synchronously for reasons the status may not show yet.
    const [startError, setStartError] = useState<string | null>(null);
    // Disables the action between the click and the POST's answer.
    const [isStarting, setIsStarting] = useState(false);

    const job = status?.job ?? null;
    const ownJob = job && startedJobId === job.id ? job : null;
    const showJob = jobActive || ownJob !== null;
    const mode = status?.availableMode ?? null;
    const npm = mode === 'npm' || (showJob && job?.mode === 'npm');
    const target = mode === 'npm' ? status?.npmVersion : mode === 'pull' ? status?.remoteCommit : status?.headCommit;
    const isFixedRuntime = (job?.installStrategy ?? status?.installStrategy) === 'fixed-runtime'
        || Boolean(status?.deployConfigured);
    const isDirty = Boolean(status?.dirtyFiles.length);
    // Eligibility (`canStart`) and refusal codes (`blockReason`) are resolved by
    // the backend planner so the UI never re-derives PM2 or dirty-tree policy.
    const canStart = Boolean(status?.canStart) && !jobActive && !isStarting;

    // `useSystemUpdate` already polls at job speed while `jobActive` is true;
    // keep this fallback interval only for the brief window after POST returns
    // `jobId` before the server snapshot includes that job.
    useEffect(() => {
        if (jobActive || !startedJobId || ownJob) return;
        const interval = window.setInterval(() => void reload(), JOB_POLL_MS);
        return () => window.clearInterval(interval);
    }, [jobActive, startedJobId, ownJob, reload]);

    // The new server settled our job as succeeded: load the new bundle,
    // bypassing any cached assets from the previous build.
    useEffect(() => {
        if (ownJob?.state !== 'succeeded') return;
        const timeout = window.setTimeout(hardReloadPage, 1500);
        return () => window.clearTimeout(timeout);
    }, [ownJob?.state]);

    const handleStart = useCallback(async () => {
        setIsStarting(true);
        setStartError(null);
        try {
            const response = await api.system.update(target ?? undefined);
            const body = await response.json() as
                | { jobId?: string; error?: string | { code?: SystemUpdateRefusal; message?: string } }
                | null;
            if (response.ok && body?.jobId) {
                onJobStarted(body.jobId);
            } else {
                const errorPayload = body?.error;
                const code = typeof errorPayload === 'object' && errorPayload ? errorPayload.code : undefined;
                const fallbackMessage = typeof errorPayload === 'string'
                    ? errorPayload
                    : errorPayload?.message;
                setStartError(code
                    ? t(`versionUpdate.refusal.${code}`, { defaultValue: fallbackMessage ?? code })
                    : fallbackMessage ?? t('versionUpdate.refusal.unknown', { status: response.status }));
            }
            await reload();
        } catch (error) {
            setStartError(error instanceof Error ? error.message : String(error));
        } finally {
            setIsStarting(false);
        }
    }, [onJobStarted, reload, t, target]);

    const title = showJob
        ? job?.state === 'failed'
            ? t('versionUpdate.failedTitle')
            : job?.state === 'succeeded'
                ? t('versionUpdate.succeededTitle')
                : t('versionUpdate.updatingTitle')
        : npm ? t('versionUpdate.title')
        : isFixedRuntime
            ? (mode === 'deploy' && status?.supported ? t('versionUpdate.deployTitle') : t('versionUpdate.deployStatusTitle'))
            : mode === 'rebuild' ? t('versionUpdate.rebuildTitle') : t('versionUpdate.title');
    const subtitle = showJob || !status?.supported
        ? null
        : mode === 'pull'
            ? t('versionUpdate.commitsBehind', { count: status?.behind ?? 0, upstream: status?.upstream ?? '' })
            : mode === 'rebuild'
                ? t('versionUpdate.rebuildHint')
                : mode === 'deploy' ? t('versionUpdate.deployHint') : null;

    return (
        <UpdateDialogFrame title={title} onClose={onClose}>
                <div className="space-y-4 overflow-y-auto overscroll-contain p-5 [overflow-wrap:anywhere]">
                    <header className="flex items-start justify-between gap-2">
                        <div>
                            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h2>
                            {subtitle && <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{subtitle}</p>}
                        </div>
                        <button onClick={onClose} aria-label={t('versionUpdate.buttons.close')}
                            className="-mr-2 -mt-2 rounded-lg p-2 text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700">
                            <X size={20} />
                        </button>
                    </header>

                    {npm ? (
                        <>
                            <p className="text-sm text-gray-600 dark:text-gray-300">
                                CloudCLI {formatBuildVersion(currentVersion, BUILD_INFO.commit)} → <strong className="text-blue-600 dark:text-blue-400">{showJob ? job?.targetVersion : status?.npmVersion}</strong>
                            </p>
                            {BUILD_INFO.buildTime && (
                                <p className="text-xs text-gray-500 dark:text-gray-400">
                                    {t('versionUpdate.buildTime')}: {BUILD_INFO.buildTime}
                                </p>
                            )}
                            {!showJob && changelog}
                            {!showJob && releaseUrl && (
                                <a className="inline-block text-sm text-blue-600 dark:text-blue-400" href={releaseUrl} target="_blank" rel="noopener noreferrer">
                                    {t('versionUpdate.viewFullRelease')} ↗
                                </a>
                            )}
                        </>
                    ) : (() => {
                        const targetDiffersFromRunning = isDifferentBuildCommit(status?.headCommit, status?.builtCommit);
                        const highlightSourceRepo = isFixedRuntime && (
                            mode === 'deploy'
                            || (showJob && job?.state !== 'failed' && job?.state !== 'succeeded')
                            || targetDiffersFromRunning
                        );
                        const highlightLocalHead = !isFixedRuntime && mode === 'rebuild';
                        const highlightRemote = !isFixedRuntime && mode === 'pull';
                        return (
                            <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-sm text-gray-700 dark:text-gray-300">
                                <InfoRow label={t('versionUpdate.runningBuild')} value={BUILD_INFO.describe || shortHash(status?.builtCommit)} />
                                {BUILD_INFO.buildTime && (
                                    <InfoRow label={t('versionUpdate.buildTime')} value={BUILD_INFO.buildTime} />
                                )}
                                <InfoRow
                                    label={t(isFixedRuntime ? 'versionUpdate.sourceRepo' : 'versionUpdate.localHead')}
                                    // Compact "branch@hash·v1.2.3" (no spaces) so 20 mono chars still fit the value column on narrow phones.
                                    value={`${status?.branch ?? '—'}@${shortHash(status?.headCommit)}${isFixedRuntime && status?.repoVersion ? `·v${status.repoVersion}` : ''}`}
                                    highlight={highlightSourceRepo || highlightLocalHead}
                                />
                                {!isFixedRuntime && (
                                    <InfoRow
                                        label={t('versionUpdate.remote')}
                                        value={`${status?.upstream ?? '—'}@${shortHash(status?.remoteCommit)}`}
                                        highlight={highlightRemote}
                                    />
                                )}
                            </dl>
                        );
                    })()}
                    {!showJob && reloadAvailable && (
                        <Notice tone="blue">
                            <div className="flex items-center justify-between gap-2">
                                <span>{t('versionUpdate.reloadBanner')}</span>
                                <button
                                    type="button"
                                    onClick={hardReloadPage}
                                    className="shrink-0 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700"
                                >
                                    {t('versionUpdate.buttons.reloadNow')}
                                </button>
                            </div>
                        </Notice>
                    )}
                    {!showJob && status && !status.supported && (
                        <Notice tone="red">
                            <p>{t(`versionUpdate.refusal.${status.reason ?? 'unknown'}`, { status: 410 })}</p>
                            {status.statusError && <p className="font-mono text-[11px] opacity-90">{status.statusError}</p>}
                        </Notice>
                    )}
                    {!showJob && status?.supported && status.blockReason === 'diverged' && (
                        <Notice tone="red">{t('versionUpdate.refusal.diverged')}</Notice>
                    )}
                    {!showJob && status?.supported && isFixedRuntime && status.blockReason === 'up-to-date' && (
                        <Notice tone="blue">{t('versionUpdate.deployUpToDate')}</Notice>
                    )}
                    {status?.lastFetchedAt && (
                        <p className="text-right text-[11px] text-gray-400">
                            {t('versionUpdate.lastChecked', { time: new Date(status.lastFetchedAt).toLocaleString() })}
                        </p>
                    )}
                    {status?.fetchError && (
                        <Notice tone="amber">{t('versionUpdate.fetchFailed', { error: status.fetchError })}</Notice>
                    )}

                    {(mode === 'pull' || mode === 'deploy') && status && status.commits.length > 0 && !showJob && (
                        <div className="space-y-2">
                            <h3 className="text-sm font-medium text-gray-900 dark:text-white">
                                {mode === 'deploy' && status.behind > 0
                                    ? t('versionUpdate.incomingDeployCommits', { count: status.behind })
                                    : t('versionUpdate.incomingCommits')}
                            </h3>
                            <ul className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-gray-600 dark:bg-gray-700/50">
                                {status.commits.map((commit) => (
                                    <li key={commit.hash} className="flex gap-2 text-sm text-gray-700 dark:text-gray-300">
                                        <code className="flex-shrink-0 font-mono text-xs text-gray-400">{commit.hash}</code>
                                        <span className="min-w-0">{commit.subject}</span>
                                    </li>
                                ))}
                                {status.behind > status.commits.length && (
                                    <li className="text-xs text-gray-400">
                                        {t('versionUpdate.moreCommits', { count: status.behind - status.commits.length })}
                                    </li>
                                )}
                            </ul>
                        </div>
                    )}

                    {status?.compareUrl && !showJob && (
                        <a className="inline-block text-sm text-blue-600 dark:text-blue-400" href={status.compareUrl} target="_blank" rel="noopener noreferrer">
                            {t('versionUpdate.viewFullCompare')} ↗
                        </a>
                    )}

                    {isDirty && status?.supported && !showJob && (
                        <Notice tone={isFixedRuntime ? 'amber' : 'red'}>
                            <p>{t(isFixedRuntime ? 'versionUpdate.deploy.dirtyHint' : 'versionUpdate.blocked.dirty')}</p>
                            <ul className="mt-1 list-inside list-disc font-mono text-[11px]">
                                {status?.dirtyFiles.map((file) => <li key={file}>{file}</li>)}
                            </ul>
                        </Notice>
                    )}

                    {/* What pressing the button will do to live work */}
                    {canStart && !showJob && (
                        <Notice tone={runningSessionCount > 0 ? 'amber' : 'blue'}>
                            {runningSessionCount > 0 && (
                                <p className="font-medium">{t('versionUpdate.runningSessionsWarning', { count: runningSessionCount })}</p>
                            )}
                            <p>{t(npm ? 'versionUpdate.npmRestart' : 'versionUpdate.restartWarning')}</p>
                        </Notice>
                    )}

                    {startError && <Notice tone="red">{startError}</Notice>}

                    {showJob && job && (
                        <div className="space-y-2">
                            <h3 className="text-sm font-medium text-gray-900 dark:text-white">
                                {job.state === 'failed'
                                    ? t('versionUpdate.failedWith', { error: job.error ?? '' })
                                    : job.state === 'succeeded'
                                        ? t('versionUpdate.updateSucceeded')
                                        : job.state === 'restarting'
                                            ? t('versionUpdate.waitingForServer')
                                            : t(`versionUpdate.steps.${job.step ?? 'queued'}`, { defaultValue: job.step ?? '' })}
                            </h3>
                            <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded-lg border border-gray-700 bg-gray-900 p-3 font-mono text-[11px] text-green-400 dark:bg-gray-950">
                                {job.logTail.join('\n') || '…'}
                            </pre>
                        </div>
                    )}
                </div>
                <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-200 p-3 text-sm font-medium dark:border-gray-700">
                    <button onClick={onClose} className="rounded-lg px-4 py-3 text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700">
                        {t(showJob || !mode || !status?.supported ? 'versionUpdate.buttons.close' : 'versionUpdate.buttons.later')}
                    </button>
                    {!jobActive && !npm && (
                        <button onClick={() => void checkNow()} disabled={isChecking}
                            className="rounded-lg px-4 py-3 text-gray-700 hover:bg-gray-100 disabled:opacity-60 dark:text-gray-200 dark:hover:bg-gray-700">
                            {t(isChecking ? 'versionUpdate.buttons.checking' : 'versionUpdate.buttons.checkNow')}
                        </button>
                    )}
                    {Boolean(status?.supported && mode) && !showJob && (
                        <button onClick={() => void handleStart()} disabled={!canStart}
                            className="rounded-lg bg-blue-600 px-4 py-3 text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-400">
                            {t(npm ? 'versionUpdate.buttons.upgrade' : isFixedRuntime ? 'versionUpdate.buttons.deploy' : mode === 'pull' ? 'versionUpdate.buttons.pullAndRestart' : 'versionUpdate.buttons.rebuildAndRestart')}
                        </button>
                    )}
                </footer>
        </UpdateDialogFrame>
    );
}

function InfoRow({ label, value, highlight = false }: { label: string; value: string; highlight?: boolean }) {
    return (
        <>
            {/* Labels stay on one line so narrow screens shrink the value column, never the label ("源仓库" → "源仓/库"). */}
            <dt className="whitespace-nowrap font-medium">{label}</dt>
            <dd className="min-w-0 font-mono text-gray-900 dark:text-white">
                {highlight ? (
                    <span className="inline-block max-w-full rounded bg-blue-50 px-1.5 py-0.5 font-semibold text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
                        {value}
                    </span>
                ) : value}
            </dd>
        </>
    );
}

const NOTICE_TONES = {
    red: 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-200',
    amber: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-200',
    blue: 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900/40 dark:bg-blue-900/20 dark:text-blue-200',
} as const;

function Notice({ tone, children }: { tone: keyof typeof NOTICE_TONES; children: ReactNode }) {
    return <div className={`space-y-1 rounded-md border px-3 py-2 text-xs ${NOTICE_TONES[tone]}`}>{children}</div>;
}
