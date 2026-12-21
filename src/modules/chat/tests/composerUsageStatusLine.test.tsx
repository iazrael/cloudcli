import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import ComposerUsageStatusLine from '@/modules/chat/composer/ComposerUsageStatusLine';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      if (options?.defaultValue) return options.defaultValue;
      return key;
    },
  }),
}));

const baseProps = {
  tokenBudget: null,
};

const findFill = (container: HTMLElement, width: string) =>
  Array.from(container.querySelectorAll('span')).find((el) => el.style.width === width);

describe('ComposerUsageStatusLine', () => {
  it('renders the bar and numbers when the budget carries a window', () => {
    const { container } = render(<ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 87_000, total: 400_000 }} />);
    expect(screen.getByText('87K / 400K')).toBeTruthy();
    // The line is a passive reading: taps on the full-width bar were constantly
    // mis-hit on phones, so no button semantics and no click here.
    expect(container.querySelector('button')).toBeNull();
    const fill = findFill(container, '22%');
    expect(fill).toBeTruthy();
    expect(fill?.className).toContain('bg-primary');
    // The track is the composer's divider: full-width, flush against the
    // footer, which drops its border-t while this renders.
    const track = container.querySelector('span.bg-muted');
    expect(track).toBeTruthy();
    expect(track?.className).not.toContain('rounded');
  });

  it('vanishes entirely when the window size is unknown', () => {
    const { rerender, container } = render(<ComposerUsageStatusLine {...baseProps} tokenBudget={null} />);
    expect(screen.queryByText('87K / 400K')).toBeNull();
    rerender(<ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 87_000 }} />);
    expect(screen.queryByText('87K / 400K')).toBeNull();
    expect(container.querySelectorAll('span')).toHaveLength(0);
  });

  it('turns amber at 70% and red at 90%', () => {
    const { container, rerender } = render(
      <ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 280_000, total: 400_000 }} />,
    );
    expect(findFill(container, '70%')?.className).toContain('bg-amber-500');
    expect(screen.getByText('280K / 400K').className).toContain('text-amber-500');

    rerender(<ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 372_000, total: 400_000 }} />);
    expect(findFill(container, '93%')?.className).toContain('bg-red-500');
    expect(screen.getByText('372K / 400K').className).toContain('text-red-500');
  });

  it('clamps the bar at 100% when usage overshoots the window', () => {
    const { container } = render(
      <ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 500_000, total: 400_000 }} />,
    );
    expect(findFill(container, '100%')).toBeTruthy();
  });

  it('rounds the count up into the next unit at the formatting thresholds', () => {
    // Carried over from the removed desktop chip's format test: thresholds sit
    // where rounding would carry into the next unit.
    const cases: Array<[number, string]> = [
      [9_949, '9.9K'],
      [9_960, '10K'],
      [376_000, '376K'],
      [999_499, '999K'],
      [999_600, '1.0M'],
      [9_960_000, '10M'],
    ];
    for (const [used, formatted] of cases) {
      const { unmount } = render(<ComposerUsageStatusLine tokenBudget={{ used, total: used }} />);
      expect(screen.getByText(`${formatted} / ${formatted}`)).toBeTruthy();
      unmount();
    }
  });
});
