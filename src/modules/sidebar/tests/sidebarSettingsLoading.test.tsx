import { fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { expect, it, vi } from 'vitest';

import SidebarModals from '@/modules/sidebar/SidebarModals';
import type { SettingsProps } from '@/shared/types';

const settings = vi.hoisted(() => ({ loaded: false }));

vi.mock('@/modules/settings', () => {
  settings.loaded = true;
  return {
    Settings: ({ initialTab, onClose }: SettingsProps) => <button onClick={onClose}>{initialTab}</button>,
  };
});
vi.mock('@/modules/version-upgrade', () => ({ VersionUpgradeModal: () => null }));

it('defers the settings module until first open and forwards the requested tab and close action', async () => {
  const close = vi.fn();
  const noop = () => {};
  const modals = (open: boolean) => (
    <SidebarModals
      projects={[]} showSettings={open} settingsInitialTab="plugins" onCloseSettings={close}
      showNewProject={false} onCloseNewProject={noop} onProjectCreated={noop}
      pendingDeletion={null} onCancelDeletion={noop} onConfirmDeleteProject={noop}
      onConfirmDeleteSession={noop} onArchiveSession={noop} onConfirmDeleteSessions={noop}
      showVersionModal={false} onCloseVersionModal={noop} releaseInfo={null}
      currentVersion="" latestVersion={null} updateAvailable={false}
      selfUpdate={{ status: null, updateAvailable: false, deployConfigured: false, isUpdating: false, reloadAvailable: false, isChecking: false, checkNow: async () => null, reload: async () => null }}
      t={i18next.t}
    />
  );

  const { rerender } = render(modals(false));
  expect(settings.loaded).toBe(false);
  rerender(modals(true));
  fireEvent.click(await screen.findByRole('button', { name: 'plugins' }));
  expect(close).toHaveBeenCalledOnce();
  rerender(modals(false));
  expect(screen.queryByRole('button', { name: 'plugins' })).toBeNull();
});
