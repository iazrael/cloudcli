import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** Shared backdrop and accessible dialog for release notes and self-update. */
export function UpdateDialogFrame({ title, onClose, children }: {
    title: string;
    onClose: () => void;
    children: ReactNode;
}) {
    const { t } = useTranslation('common');
    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <button className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose}
                aria-label={t('versionUpdate.ariaLabels.closeModal')} tabIndex={-1} />
            <section role="dialog" aria-modal="true" aria-label={title}
                className="relative flex max-h-[90dvh] w-full min-w-0 max-w-xl flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-800">
                {children}
            </section>
        </div>
    );
}
