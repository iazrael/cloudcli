import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { initI18n, switchLanguage } from '@/modules/i18n';
import { BotContextBadge } from '@/modules/chat/transcript/BotContextBadge';

await initI18n();

afterEach(async () => {
  await switchLanguage('en');
});

describe('BotContextBadge', () => {
  it('toggles injected context body when clicked', async () => {
    await switchLanguage('zh-CN');

    render(
      <BotContextBadge
        badge={{
          botId: 'bot-1',
          botName: '阿菲',
          mode: 'interactive',
          contextBody: 'Relevant Active Memories:\n- [source=qmd://nexus-kb/concepts/AgentMemorySystem.md] OpenClaw vs Hermes',
        }}
      />,
    );

    const trigger = screen.getByRole('button', { name: /Bot 角色上下文 · 阿菲/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/OpenClaw vs Hermes/)).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/OpenClaw vs Hermes/)).toBeTruthy();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(/OpenClaw vs Hermes/)).toBeNull();
  });

  it('renders a non-interactive static pill when contextBody is absent', async () => {
    await switchLanguage('zh-CN');

    render(
      <BotContextBadge
        badge={{
          botId: 'bot-1',
          botName: '阿菲',
          mode: 'recall',
        }}
      />,
    );

    expect(screen.getByText('Bot 记忆联想 · 阿菲')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders a native details disclosure when exporting transcript', async () => {
    await switchLanguage('en');

    const { container } = render(
      <BotContextBadge
        badge={{
          botId: 'bot-1',
          botName: 'Faye',
          mode: 'interactive',
          contextBody: 'Exported context snapshot',
        }}
        isExporting
      />,
    );

    expect(container.querySelector('details')).toBeTruthy();
    expect(screen.getByText('Exported context snapshot')).toBeTruthy();
  });
});
