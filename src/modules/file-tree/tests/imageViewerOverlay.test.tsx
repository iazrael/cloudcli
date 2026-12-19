import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import ImageViewer from '@/modules/file-tree/ImageViewer';

vi.mock('@/shared/hooks/useSignedMedia', () => ({
  useSignedMedia: () => ({
    url: null,
    error: null,
    source: null,
    ensureFresh: vi.fn(),
    onError: vi.fn(),
    onLoad: vi.fn(),
    retry: vi.fn(),
  }),
}));

test('portals the loading overlay to document.body, closes on backdrop click and Escape, and yields to higher layers', () => {
  const onClose = vi.fn();
  const { container } = render(
    <ImageViewer
      file={{ name: 'shot.png', path: '/repo/shot.png', projectPath: '/repo', projectId: 'p1' }}
      onClose={onClose}
    />,
  );

  const dialog = screen.getByRole('dialog', { name: 'shot.png' });
  expect(container.contains(dialog)).toBe(false);
  expect(dialog.parentElement).toBe(document.body);
  const headerPath = screen.getByText('shot.png', { selector: 'p' });
  expect(headerPath.getAttribute('title')).toBe('/repo/shot.png');

  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  document.body.appendChild(menu);
  try {
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    menu.remove();
  }

  fireEvent.click(dialog);
  expect(onClose).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(2);
});
