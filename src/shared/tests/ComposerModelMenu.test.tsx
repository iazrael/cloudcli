import assert from 'node:assert/strict';

import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderModelOption } from '@/shared/types';
import ComposerModelMenu from '@/shared/ui/ComposerModelMenu';
import {
  formatCompactModelLabel,
  partitionEffortOptions,
  resolveFallbackDepthEffort,
  stripModelProviderPrefix,
} from '@/shared/ui/composerModelPickerUtils';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string; count?: number }) => {
      const template = opts?.defaultValue || _key;
      return typeof opts?.count === 'number'
        ? template.replace('{{count}}', String(opts.count))
        : template;
    },
  }),
}));

const setViewportWidth = (width: number) => {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  window.dispatchEvent(new Event('resize'));
};

describe('ComposerModelMenu', () => {
  const groupedModelOptions: ProviderModelOption[] = [
    {
      value: 'GLM-5.3',
      label: 'GLM-5.3',
      group: 'BigModel (个人)',
    },
    {
      value: 'GLM-5.3-Flash',
      label: 'GLM-5.3-Flash',
      group: 'BigModel (个人)',
    },
    {
      value: 'custom-provider/GLM-5.3-Air',
      label: 'GLM-5.3-Air',
      group: 'Custom',
      isCustom: true,
    },
  ];

  const flatNineModels: ProviderModelOption[] = [
    { value: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', description: 'Flagship coding model' },
    { value: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', description: 'Previous flagship' },
    { value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', description: 'Fast balanced model' },
    { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { value: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
    { value: 'gpt-6-astra', label: 'GPT-6-Astra' },
    { value: 'gpt-6-sol', label: 'GPT-6-Sol' },
    { value: 'gpt-6-luna', label: 'GPT-6-Luna' },
    { value: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
  ];

  afterEach(() => {
    setViewportWidth(1024);
    document.body.style.overflow = '';
  });

  it('strips provider prefixes and abbreviates GPT labels on the trigger without leaking raw IDs', () => {
    assert.equal(
      stripModelProviderPrefix('account:bigmodel-individual-coding-plan/GLM-5.3-Flash'),
      'GLM-5.3-Flash',
    );
    assert.equal(formatCompactModelLabel('GPT-6.3-Astra'), '6.3-Astra');
    assert.equal(formatCompactModelLabel('GLM-5.3-Flash'), 'GLM-5.3-Flash');

    const { rerender } = render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="account:bigmodel-individual-coding-plan/GLM-5.3-Flash"
        modelOptions={groupedModelOptions}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button');
    assert.equal(trigger.textContent?.trim(), 'GLM-5.3-Flash');
    assert.equal(trigger.textContent?.includes('account:bigmodel-individual-coding-plan'), false);

    rerender(
      <ComposerModelMenu
        effort="medium"
        effortOptions={[{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'ultra' }]}
        onSelectEffort={vi.fn()}
        model="gpt-6.3-astra"
        modelOptions={flatNineModels}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={vi.fn()}
      />,
    );
    assert.equal(screen.getByRole('button').textContent?.replace(/\s+/g, ' ').trim(), '6.3-Astra · Med');

    rerender(
      <ComposerModelMenu
        effort="persistent"
        effortOptions={[{ value: 'low' }, { value: 'medium' }, { value: 'ultra' }, { value: 'persistent' }]}
        onSelectEffort={vi.fn()}
        model="gpt-6.3-astra"
        modelOptions={flatNineModels}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={vi.fn()}
      />,
    );
    assert.equal(screen.getByRole('button').textContent?.replace(/\s+/g, ' ').trim(), '6.3-Astra · Persist');
  });

  it('renders grouped headings and custom badges directly on open, and closes on model selection', () => {
    const onSelectModel = vi.fn();
    render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="GLM-5.3-Flash"
        modelOptions={groupedModelOptions}
        onSelectModel={onSelectModel}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button'));

    assert.ok(screen.getByText('BigModel (个人)'));
    // Both the 'Custom' group heading and the 'Custom' pill badge on the custom entry are rendered.
    assert.equal(screen.getAllByText('Custom').length, 2);

    const activeItem = screen.getByRole('menuitemradio', {
      name: /GLM-5.3-Flash/i,
      checked: true,
    });
    fireEvent.click(activeItem);
    expect(onSelectModel).toHaveBeenCalledWith('GLM-5.3-Flash');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('folds flat catalogs > 4 items to top 3 while keeping a selected tail model visible, and handles loading/error', () => {
    const onReloadModels = vi.fn();
    const { rerender } = render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="gpt-6.3-astra"
        modelOptions={flatNineModels}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={onReloadModels}
      />,
    );

    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('GPT-6.3-Astra')).toBeTruthy();
    expect(screen.getByText('GPT-6.2-Astra')).toBeTruthy();
    expect(screen.getByText('GPT-6.2-Sol')).toBeTruthy();
    expect(screen.queryByText('GPT-6.1-Sol')).toBeNull();

    const expandBtn = screen.getByRole('button', { name: 'More models (6)' });
    fireEvent.click(expandBtn);
    expect(screen.getByText('GPT-6.1-Sol')).toBeTruthy();
    expect(screen.getByText('GPT-5.6-Luna')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer models' }));
    expect(screen.queryByText('GPT-5.6-Luna')).toBeNull();

    // Selecting a tail model externally keeps it visible on first screen when collapsed.
    rerender(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="gpt-6.1-sol"
        modelOptions={flatNineModels}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={onReloadModels}
      />,
    );
    expect(screen.getByText('GPT-6.1-Sol')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'More models (5)' })).toBeTruthy();

    // Error state exposes manual retry button.
    rerender(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="gpt-6.1-sol"
        modelOptions={[]}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={true}
        onReloadModels={onReloadModels}
      />,
    );
    fireEvent.click(screen.getByText(/Failed to load models/));
    expect(onReloadModels).toHaveBeenCalledTimes(1);
  });

  it('partitions provider efforts dynamically without hardcoding and restores prior depth across mode switches', () => {
    const zcodePartition = partitionEffortOptions(
      [{ value: 'high' }, { value: 'low' }, { value: 'max' }],
      'high',
    );
    assert.deepEqual(
      zcodePartition.depthOptions.map((item) => item.value),
      ['default', 'low', 'high', 'max'],
    );
    assert.equal(zcodePartition.modeOptions.length, 0);

    assert.equal(
      resolveFallbackDepthEffort({
        lastDepthEffort: null,
        depthOptions: zcodePartition.depthOptions,
        modelDefaultEffort: 'high',
      }),
      'high',
    );
    assert.equal(
      resolveFallbackDepthEffort({
        lastDepthEffort: 'xhigh',
        depthOptions: zcodePartition.depthOptions,
        modelDefaultEffort: undefined,
      }),
      'default',
    );

    function StatefulHarness({ initialEffort = 'high' }: { initialEffort?: string }) {
      // Tracks active effort across user clicks inside the test harness.
      const [effort, setEffort] = useState(initialEffort);
      return (
        <ComposerModelMenu
          effort={effort}
          effortOptions={[
            { value: 'low' },
            { value: 'medium' },
            { value: 'high' },
            { value: 'xhigh' },
            { value: 'max' },
            { value: 'ultra' },
            { value: 'persistent' },
          ]}
          onSelectEffort={setEffort}
          model="gpt-6.3-astra"
          modelOptions={[
            {
              value: 'gpt-6.3-astra',
              label: 'GPT-6.3-Astra',
              effort: {
                default: 'medium',
                values: [
                  { value: 'low' },
                  { value: 'medium' },
                  { value: 'high' },
                  { value: 'xhigh' },
                  { value: 'max' },
                  { value: 'ultra' },
                  { value: 'persistent' },
                ],
              },
            },
          ]}
          onSelectModel={vi.fn()}
          modelsLoading={false}
          modelsError={false}
          onReloadModels={vi.fn()}
        />
      );
    }

    const { unmount } = render(<StatefulHarness initialEffort="high" />);
    fireEvent.click(screen.getByLabelText('Select model and reasoning effort'));

    const highRadio = screen.getByRole('radio', { name: 'High' });
    expect(highRadio.getAttribute('aria-checked')).toBe('true');

    fireEvent.keyDown(highRadio, { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: 'Xhigh' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(highRadio);
    expect(highRadio.getAttribute('aria-checked')).toBe('true');

    const ultraSwitch = screen.getByRole('switch', { name: /Ultra/i });
    const persistentSwitch = screen.getByRole('switch', { name: /Persistent/i });

    fireEvent.click(ultraSwitch);
    expect(ultraSwitch.getAttribute('aria-checked')).toBe('true');
    expect(persistentSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/Managed by active mode/)).toBeTruthy();

    fireEvent.click(persistentSwitch);
    expect(ultraSwitch.getAttribute('aria-checked')).toBe('false');
    expect(persistentSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(persistentSwitch);
    expect(persistentSwitch.getAttribute('aria-checked')).toBe('false');
    expect(highRadio.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menu')).toBeTruthy();

    unmount();

    render(<StatefulHarness initialEffort="ultra" />);
    fireEvent.click(screen.getByLabelText('Select model and reasoning effort'));
    fireEvent.click(screen.getByRole('switch', { name: /Ultra/i }));
    expect(screen.getByRole('radio', { name: 'Med' }).getAttribute('aria-checked')).toBe('true');
  });

  it('renders mobile Bottom Sheet (< 640px), isolates Escape from outer listeners, and decouples swipe-down from list scroll', () => {
    setViewportWidth(390);
    const outerEscapeSpy = vi.fn();
    window.addEventListener('keydown', outerEscapeSpy);

    try {
      render(
        <ComposerModelMenu
          effort="low"
          effortOptions={[{ value: 'low' }, { value: 'high' }, { value: 'max' }]}
          onSelectEffort={vi.fn()}
          model="gpt-6.3-astra"
          modelOptions={flatNineModels}
          onSelectModel={vi.fn()}
          modelsLoading={false}
          modelsError={false}
          onReloadModels={vi.fn()}
        />,
      );

      const trigger = screen.getByLabelText('Select model and reasoning effort');
      fireEvent.click(trigger);

      const dialog = screen.getByRole('dialog');
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.body.style.overflow).toBe('hidden');
      expect(screen.queryByRole('switch')).toBeNull();

      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(outerEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);

      fireEvent.click(trigger);
      const reopenedDialog = screen.getByRole('dialog');
      const modelRow = screen.getByRole('menuitemradio', { name: /GPT-6\.3-Astra/i });
      const scrollContainer = modelRow.closest('.overflow-y-auto') as HTMLDivElement;
      assert.ok(scrollContainer);

      Object.defineProperty(scrollContainer, 'scrollTop', { configurable: true, writable: true, value: 48 });
      fireEvent.touchStart(modelRow, { touches: [{ clientY: 100 }] });
      fireEvent.touchMove(modelRow, { touches: [{ clientY: 240 }] });
      fireEvent.touchEnd(modelRow, { changedTouches: [{ clientY: 240 }] });
      expect(screen.getByRole('dialog')).toBe(reopenedDialog);

      scrollContainer.scrollTop = 0;
      fireEvent.touchStart(modelRow, { touches: [{ clientY: 100 }] });
      fireEvent.touchMove(modelRow, { touches: [{ clientY: 210 }] });
      fireEvent.touchEnd(modelRow, { changedTouches: [{ clientY: 210 }] });
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      window.removeEventListener('keydown', outerEscapeSpy);
    }
  });
});
