import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import QueuedMessageCard from '@/modules/chat/composer/QueuedMessageCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      if (options?.defaultValue) return options.defaultValue;
      return key;
    },
  }),
}));

describe('QueuedMessageCard', () => {
  it('renders queued message and triggers edit and delete', () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();

    render(
      <QueuedMessageCard
        content="hello queued message"
        onEdit={onEdit}
        onDelete={onDelete}
      />,
    );

    expect(screen.getByText('hello queued message')).toBeTruthy();
    expect(screen.getByText(/Will send when this finishes/)).toBeTruthy();

    const editBtn = screen.getByTitle('Edit queued message');
    fireEvent.click(editBtn);
    expect(onEdit).toHaveBeenCalledTimes(1);

    const deleteBtn = screen.getByTitle('Delete queued message');
    fireEvent.click(deleteBtn);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('renders force send button and custom hint when waiting for background tasks', () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const onForceSend = vi.fn();

    render(
      <QueuedMessageCard
        content="run now please"
        onEdit={onEdit}
        onDelete={onDelete}
        onForceSend={onForceSend}
        isWaitingForBackgroundTasks={true}
      />,
    );

    expect(screen.getByText(/后台任务完成后将自动发送/)).toBeTruthy();

    const forceSendBtn = screen.getByTitle('Send now; background tasks keep running');
    expect(forceSendBtn).toBeTruthy();

    fireEvent.click(forceSendBtn);
    expect(onForceSend).toHaveBeenCalledTimes(1);
  });

  it('hides the toggle for content that fits in two lines', () => {
    render(
      <QueuedMessageCard
        content="short message"
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.queryByTitle('Show all')).toBeNull();
    expect(screen.queryByTitle('Collapse')).toBeNull();
  });

  it('keeps the toggle when a permission note exists and folds the note with the card', () => {
    render(
      <QueuedMessageCard
        content="short message"
        permissionMode="bypassPermissions"
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    // Short text alone would hide the toggle; the folded note must keep it.
    expect(screen.getByTitle('Show all')).toBeTruthy();
    // Collapsed by default: the note is hidden with the two-line preview.
    expect(screen.queryByText(/Whole queued message/)).toBeNull();

    fireEvent.click(screen.getByTitle('Show all'));
    expect(screen.getByText(/Whole queued message/)).toBeTruthy();
    expect(screen.getByTitle('Collapse').getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByTitle('Collapse'));
    expect(screen.queryByText(/Whole queued message/)).toBeNull();
  });

  describe('with overflowing content', () => {
    // jsdom has no layout: force every element to report overflow so the
    // measurement effect behaves like a real browser with tall content.
    beforeAll(() => {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: () => 200,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get: () => 40,
      });
    });

    afterAll(() => {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
      Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
    });

    it('starts collapsed to two lines and toggles between preview and full text', () => {
      render(
        <QueuedMessageCard
          content={'line1\nline2\nline3\nline4'}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
        />,
      );

      const content = screen.getByText(/line1/);
      expect(content.className).toContain('line-clamp-2');

      const toggle = screen.getByTitle('Show all');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(toggle);
      // Expanded cap is 6 × text-sm line height so it never slices a line.
      expect(content.className).toContain('max-h-[7.5rem]');
      expect(screen.getByTitle('Collapse').getAttribute('aria-expanded')).toBe('true');

      fireEvent.click(screen.getByTitle('Collapse'));
      expect(content.className).toContain('line-clamp-2');
    });
  });
});
