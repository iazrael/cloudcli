import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: [] }),
  PluginIcon: () => null,
}));

/** The tab names in strip order; labels are the untranslated keys. */
const tabNames = () => screen.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'));

function strip(props: Partial<Parameters<typeof WorkspaceTabs>[0]>) {
  return (
    <WorkspaceTabs
      activeTab="chat"
      setActiveTab={() => undefined}
      shouldShowBrowserTab={false}
      shouldShowScheduledTab={false}
      {...props}
    />
  );
}

test('the orchestration tab is listed only while the server switch is on', () => {
  const view = render(strip({ shouldShowExecutionTab: true }));
  assert.deepEqual(tabNames(), ['tabs.chat', 'tabs.files', 'tabs.git', 'tabs.shell', 'tabs.executions']);

  view.rerender(strip({ shouldShowExecutionTab: false }));
  assert.deepEqual(tabNames(), ['tabs.chat', 'tabs.files', 'tabs.git', 'tabs.shell']);

  view.rerender(strip({}));
  assert.deepEqual(tabNames(), ['tabs.chat', 'tabs.files', 'tabs.git', 'tabs.shell']);
});

test('the orchestration tab switches to the executions view', () => {
  const setActiveTab = vi.fn();
  render(strip({ shouldShowExecutionTab: true, setActiveTab }));

  fireEvent.click(screen.getByRole('tab', { name: 'tabs.executions' }));

  assert.deepEqual(setActiveTab.mock.calls, [['executions']]);
});
