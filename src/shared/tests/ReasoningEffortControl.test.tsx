import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ReasoningEffortControl } from '@/shared/ui/ReasoningEffortControl';
import { buildEffortTrackGradient, getEffortTierAppearance } from '@/shared/ui/reasoningEffortMeta';
import { partitionEffortOptions } from '@/shared/ui/composerModelPickerUtils';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string; level?: string; mode?: string }) => {
      let template = opts?.defaultValue || key;
      if (opts?.level) {
        template = template.replace('{{level}}', opts.level);
      }
      if (opts?.mode) {
        template = template.replace('{{mode}}', opts.mode);
      }
      return template;
    },
  }),
}));

describe('ReasoningEffortControl', () => {
  it('sorts disabled ahead of low and renders semantic gradient stops consistently across models', () => {
    const deepseek = partitionEffortOptions(
      [{ value: 'max' }, { value: 'disabled' }, { value: 'high' }, { value: 'low' }],
      'high',
    );
    expect(deepseek.depthOptions.map((item) => item.value)).toEqual([
      'default',
      'disabled',
      'low',
      'high',
      'max',
    ]);

    const glmGradient = buildEffortTrackGradient(['default', 'low', 'high', 'max'], 2);
    expect(glmGradient).toBe(
      `linear-gradient(90deg, ${getEffortTierAppearance('low').stopColor} 0%, ${getEffortTierAppearance('high').stopColor} 100%)`,
    );
    expect(buildEffortTrackGradient(['default', 'low', 'high'], 0)).toBeUndefined();
  });

  it('shows the model default anchor when default is selected and supports click, track click, and keyboard navigation', () => {
    function Harness() {
      // Controlled effort value under test.
      const [effort, setEffort] = useState('default');
      return (
        <ReasoningEffortControl
          variant="sheet"
          value={effort}
          modelDefaultEffort="high"
          options={[
            { value: 'low' },
            { value: 'medium' },
            { value: 'high' },
            { value: 'xhigh' },
            { value: 'max' },
          ]}
          onChange={setEffort}
        />
      );
    }

    const { container } = render(<Harness />);

    const badge = container.querySelector('[data-effort-badge="true"]');
    expect(badge?.textContent).toBe('Default · High');
    expect(container.querySelector('[data-effort-default-anchor="high"]')).toBeTruthy();
    expect(container.querySelector('[data-effort-fill="true"]')).toBeNull();
    expect(screen.getByText('Use model default reasoning (High)')).toBeTruthy();

    // Click tick label to jump to High.
    const highRadio = screen.getByRole('radio', { name: 'High' });
    fireEvent.click(highRadio);
    expect(highRadio.getAttribute('aria-checked')).toBe('true');
    expect(badge?.textContent).toBe('High');
    const fill = container.querySelector<HTMLElement>('[data-effort-fill="true"]');
    expect(fill).toBeTruthy();
    expect(fill?.style.width).toBe('60%');

    // Keyboard End jumps to Max, Home jumps back to Default.
    fireEvent.keyDown(highRadio, { key: 'End' });
    expect(screen.getByRole('radio', { name: 'Max' }).getAttribute('aria-checked')).toBe('true');
    expect(badge?.textContent).toBe('Max');

    fireEvent.keyDown(screen.getByRole('radio', { name: 'Max' }), { key: 'Home' });
    expect(screen.getByRole('radio', { name: 'Default' }).getAttribute('aria-checked')).toBe('true');

    // Clicking the track at 40% (index 2 of 0..5 -> medium) selects Med.
    const trackHit = container.querySelector<HTMLElement>('[data-effort-track-hit="true"]');
    const trackInner = trackHit?.firstElementChild as HTMLElement;
    vi.spyOn(trackInner, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      bottom: 10,
      left: 0,
      right: 200,
      width: 200,
      height: 10,
      toJSON: () => ({}),
    });
    const pointerDown = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 80, button: 0 });
    const pointerUp = new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 80 });
    fireEvent(trackHit!, pointerDown);
    fireEvent(trackHit!, pointerUp);
    expect(screen.getByRole('radio', { name: 'Med' }).getAttribute('aria-checked')).toBe('true');
  });

  it('separates execution modes from the depth slider in compact mode and restores prior depth on toggle off', () => {
    function CompactHarness() {
      // Controlled effort value mirroring form state.
      const [effort, setEffort] = useState('high');
      return (
        <ReasoningEffortControl
          variant="compact"
          value={effort}
          modelDefaultEffort="medium"
          options={[
            { value: 'low' },
            { value: 'medium' },
            { value: 'high' },
            { value: 'ultracode' },
          ]}
          onChange={setEffort}
        />
      );
    }

    render(<CompactHarness />);

    const modeSwitch = screen.getByRole('switch', { name: 'Ultracode' });
    expect(modeSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(modeSwitch);
    expect(modeSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'High' }).getAttribute('aria-checked')).toBe('false');

    fireEvent.click(modeSwitch);
    expect(modeSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('radio', { name: 'High' }).getAttribute('aria-checked')).toBe('true');
  });

  it('ignores pointer and keyboard interactions when disabled and returns null for empty options', () => {
    const onChange = vi.fn();
    const { rerender, container } = render(
      <ReasoningEffortControl
        variant="compact"
        value="low"
        options={[{ value: 'low' }, { value: 'high' }]}
        disabled
        onChange={onChange}
      />,
    );

    const highRadio = screen.getByRole('radio', { name: 'High' });
    fireEvent.click(highRadio);
    fireEvent.keyDown(highRadio, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();

    rerender(
      <ReasoningEffortControl
        variant="compact"
        value="default"
        options={[]}
        onChange={onChange}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('previews slider drag without firing intermediate onChange calls and cancels cleanly on pointercancel', () => {
    const onChange = vi.fn();
    const { container } = render(
      <ReasoningEffortControl
        variant="sheet"
        value="default"
        options={[
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ]}
        onChange={onChange}
      />,
    );

    const trackHit = container.querySelector<HTMLElement>('[data-effort-track-hit="true"]')!;
    const trackInner = trackHit.firstElementChild as HTMLElement;
    vi.spyOn(trackInner, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      bottom: 10,
      left: 0,
      right: 200,
      width: 200,
      height: 10,
      toJSON: () => ({}),
    });

    // Drag across low -> med -> high -> max: preview updates live, onChange commits once on pointerup.
    fireEvent(trackHit, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 40, button: 0 }));
    fireEvent(trackHit, new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 80 }));
    fireEvent(trackHit, new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 160 }));
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-effort-badge="true"]')?.textContent).toBe('XHigh');

    fireEvent(trackHit, new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 200 }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('max');

    // Drag followed by pointercancel discards preview without invoking onChange.
    onChange.mockClear();
    fireEvent(trackHit, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 120, button: 0 }));
    expect(container.querySelector('[data-effort-badge="true"]')?.textContent).toBe('High');
    fireEvent(trackHit, new MouseEvent('pointercancel', { bubbles: true, cancelable: true, clientX: 120 }));
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-effort-badge="true"]')?.textContent).toBe('Default');
  });
});
