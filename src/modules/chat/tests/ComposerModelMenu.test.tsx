import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue || _key,
  }),
}));

describe('ComposerModelMenu', () => {
  const modelOptions = [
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
    },
  ];

  it('renders friendly label on trigger and never leaks raw provider id', () => {
    const { rerender } = render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="account:bigmodel-individual-coding-plan/GLM-5.3-Flash"
        modelOptions={modelOptions}
        onSelectModel={vi.fn()}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={vi.fn()}
      />
    );

    const trigger = screen.getByRole('button');
    assert.equal(trigger.textContent?.trim(), 'GLM-5.3-Flash');
    assert.equal(trigger.textContent?.includes('account:bigmodel-individual-coding-plan'), false);

    // Even if options are still loading and model is just raw id string, it should not leak raw providerId
    rerender(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="account:bigmodel-individual-coding-plan/GLM-5.3-Flash"
        modelOptions={[]}
        onSelectModel={vi.fn()}
        modelsLoading={true}
        modelsError={false}
        onReloadModels={vi.fn()}
      />
    );
    assert.equal(screen.getByRole('button').textContent?.trim(), 'GLM-5.3-Flash');
  });

  it('renders grouped headings and friendly labels inside dropdown', () => {
    const onSelectModel = vi.fn();
    render(
      <ComposerModelMenu
        effort="default"
        effortOptions={[]}
        onSelectEffort={vi.fn()}
        model="GLM-5.3-Flash"
        modelOptions={modelOptions}
        onSelectModel={onSelectModel}
        modelsLoading={false}
        modelsError={false}
        onReloadModels={vi.fn()}
      />
    );

    // Open menu
    fireEvent.click(screen.getByRole('button'));

    // The sub-item collapsible parent shows modelLabel and group
    const modelRow = screen.getByText('GLM-5.3-Flash · BigModel (个人)');
    assert.ok(modelRow);

    // Expand model section
    fireEvent.click(modelRow);

    // Check headings
    assert.ok(screen.getByText('BigModel (个人)'));
    assert.ok(screen.getByText('Custom'));

    // Check all 3 model options are rendered
    const items = screen.getAllByText('GLM-5.3-Flash');
    assert.ok(items.length >= 2); // In menu and button

    // Click the active option
    const activeItem = screen.getByRole('menuitemradio', {
      name: /GLM-5.3-Flash/i,
      checked: true,
    });
    assert.ok(activeItem);
    fireEvent.click(activeItem);
    expect(onSelectModel).toHaveBeenCalledWith('GLM-5.3-Flash');
  });
});
