import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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
  onShowTokenUsage: vi.fn(),
};

const findFill = (container: HTMLElement, width: string) =>
  Array.from(container.querySelectorAll('span')).find((el) => el.style.width === width);

describe('ComposerUsageStatusLine', () => {
  it('renders the bar and numbers when the budget carries a window', () => {
    const { container } = render(<ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 87_000, total: 400_000 }} />);
    expect(screen.getByText('87K / 400K')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show token usage' })).toBeTruthy();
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
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 87_000 }} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelectorAll('span')).toHaveLength(0);
  });

  it('opens the token usage detail on click', () => {
    const onShowTokenUsage = vi.fn();
    render(
      <ComposerUsageStatusLine {...baseProps} tokenBudget={{ used: 87_000, total: 400_000 }} onShowTokenUsage={onShowTokenUsage} />,
    );
    fireEvent.click(screen.getByText('87K / 400K'));
    expect(onShowTokenUsage).toHaveBeenCalledTimes(1);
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
});
