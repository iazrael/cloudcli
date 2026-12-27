import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const utilsState = vi.hoisted(() => ({ isPlatform: false }));

vi.mock('@/shared/utils', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    get IS_PLATFORM() {
      return utilsState.isPlatform;
    },
  };
});

vi.mock('@/modules/sidebar/GitHubStarBadge', () => ({ default: () => null }));

import SidebarHeader from '@/modules/sidebar/SidebarHeader';

const identityT = ((key: string) => key) as unknown as TFunction;

function renderHeader(onShowVersionModal?: () => void) {
  return render(
    <SidebarHeader
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projectsCount={0}
      runningSessionsCount={0}
      archivedSessionsCount={0}
      isArchivedSessionsLoading={false}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      searchMode="projects"
      onSearchModeChange={vi.fn()}
      onRefresh={vi.fn()}
      isRefreshing={false}
      onCreateProject={vi.fn()}
      onCollapseSidebar={vi.fn()}
      onShowVersionModal={onShowVersionModal}
      currentVersion="2.40.0"
      t={identityT}
    />,
  );
}

describe('SidebarHeader version entry', () => {
  beforeEach(() => {
    utilsState.isPlatform = false;
  });

  it('opens the version modal from both desktop and mobile logo buttons', () => {
    const onShowVersionModal = vi.fn();
    renderHeader(onShowVersionModal);

    const buttons = screen.getAllByRole('button', { name: 'tooltips.viewVersion' });
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute('aria-haspopup')).toBe('dialog');
    expect(buttons[0].textContent).toContain('(v2.40.0)');

    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(onShowVersionModal).toHaveBeenCalledTimes(2);
  });

  it('renders static branding when no version modal handler is provided', () => {
    renderHeader(undefined);
    expect(screen.queryByRole('button', { name: 'tooltips.viewVersion' })).toBeNull();
    expect(screen.getAllByText('(v2.40.0)')).toHaveLength(2);
  });

  it('keeps dashboard links on platform builds instead of opening the version modal', () => {
    utilsState.isPlatform = true;
    const onShowVersionModal = vi.fn();
    renderHeader(onShowVersionModal);

    expect(screen.queryByRole('button', { name: 'tooltips.viewVersion' })).toBeNull();
    const links = screen.getAllByRole('link', { name: 'app.title' });
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('href')).toBe('https://cloudcli.ai/dashboard');
  });
});
