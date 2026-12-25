// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.test/chat"}
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { api } from '@/shared/api';

const href = 'http://localhost:4100/reports';
const previewUrl = 'https://preview.test/_cloudcli-preview/redeem?t=test';
function clickLink() {
  render(
    <ThemeProvider>
      <Markdown>{`[Open report](${href})`}</Markdown>
    </ThemeProvider>,
  );
  fireEvent.click(screen.getByRole('link', { name: 'Open report' }));
}
afterEach(() => vi.restoreAllMocks());

it('synchronously reserves the window and detaches its opener before spending the ticket', async () => {
  const popup = { opener: {}, closed: false, location: { replace: vi.fn() } };
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const ticket = vi.spyOn(api.localProxy, 'createTicket').mockImplementation(async () => {
    expect(open).toHaveBeenCalledOnce();
    expect(popup.opener).toBeNull();
    return Response.json({ data: { previewUrl } });
  });
  clickLink();
  expect(ticket).toHaveBeenCalledWith(href);
  await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith(previewUrl));
});

it('offers an ordinary external link when popups are denied, including Electron', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.spyOn(api.localProxy, 'createTicket').mockResolvedValue(Response.json({ data: { previewUrl } }));
  clickLink();
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2));
  const link = screen.getAllByRole('link')[1];
  expect(link.getAttribute('href')).toBe(previewUrl);
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
});

it('accepts a preview on another port of the same hostname', async () => {
  const otherPort = 'https://app.test:8444/_cloudcli-preview/redeem?t=test';
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.spyOn(api.localProxy, 'createTicket').mockResolvedValue(Response.json({ data: { previewUrl: otherPort } }));
  clickLink();
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2));
  expect(screen.getAllByRole('link')[1].getAttribute('href')).toBe(otherPort);
});

it('never navigates back to the control origin and retains the copyable original', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.spyOn(api.localProxy, 'createTicket').mockResolvedValue(
    Response.json({ data: { previewUrl: 'https://app.test/_cloudcli-preview/redeem?t=x' } }),
  );
  clickLink();
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain(href);
  expect(screen.getAllByRole('link')).toHaveLength(1);
});
