import { render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { expect, it, vi } from 'vitest';

import SidebarModals from '@/modules/sidebar/SidebarModals';

vi.mock('react-i18next', async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});

const noop = () => {};

// The mobile sidebar sits inside the drawer, whose `transform` makes it the containing
// block for every `fixed` descendant. The version dialog must portal to document.body
// or the drawer's box hijacks its `fixed inset-0` centering and dims only the drawer.
it('portals the version modal to document.body, out of any transformed sidebar ancestor', () => {
    const host = document.createElement('div');
    host.style.transform = 'translateX(0)';
    document.body.appendChild(host);
    const { unmount } = render(
        <SidebarModals
            projects={[]} showSettings={false} settingsInitialTab="" onCloseSettings={noop}
            showNewProject={false} onCloseNewProject={noop} onProjectCreated={noop}
            pendingDeletion={null} onCancelDeletion={noop} onConfirmDeleteProject={noop}
            onConfirmDeleteSession={noop} onArchiveSession={noop} onConfirmDeleteSessions={noop}
            showVersionModal={true} onCloseVersionModal={noop} releaseInfo={null}
            currentVersion="2.40.0" latestVersion={null} updateAvailable={false}
            selfUpdate={{ status: null, updateAvailable: false, deployConfigured: false, isUpdating: false, reloadAvailable: false, isChecking: false, checkNow: async () => null, reload: async () => null }}
            t={i18next.t}
        />,
        { container: host },
    );
    const dialog = screen.getByRole('dialog');
    expect(host.contains(dialog)).toBe(false);
    unmount();
    host.remove();
});
