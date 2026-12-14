import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';
import type { RefObject } from 'react';

import type { Project } from '@/shared/types';

/**
 * Regression guard: opening the command menu from the composer's commands
 * button stole focus into the textarea, popping the mobile keyboard and
 * scrolling the composer. The focus is a desktop affordance (typing filters,
 * arrows navigate); phones touch-navigate the menu.
 */

const jsonResponse = (payload: unknown) => ({
  ok: true,
  json: async () => payload,
});

const listCommands = vi.fn();
const listSkills = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    commands: { list: (...args: unknown[]) => listCommands(...args) },
    providers: { skills: (...args: unknown[]) => listSkills(...args) },
  },
}));

const { useSlashCommands } = await import('@/modules/chat/hooks/useSlashCommands');

const project: Project = {
  projectId: 'triage-repo',
  displayName: 'triage-repo',
  fullPath: '/home/triage/work/triage-repo',
};

const projectJsonResponse = jsonResponse({
  commands: [{ name: '/help', source: 'builtin', description: 'help' }],
  skills: [],
});

listCommands.mockResolvedValue(projectJsonResponse);
listSkills.mockResolvedValue(jsonResponse([]));

const originalMatchMedia = window.matchMedia;

const setUp = () => {
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);
  const textareaRef = { current: textarea } as RefObject<HTMLTextAreaElement>;

  const { result } = renderHook(() =>
    useSlashCommands({
      selectedProject: project,
      provider: 'claude',
      input: '',
      setInput: vi.fn(),
      textareaRef,
      onExecuteCommand: vi.fn(),
    }),
  );
  return { textareaRef, result };
};

const stubMatchMedia = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
};

describe('handleToggleCommandMenu focus behavior', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    document.body.innerHTML = '';
  });

  it('on phone widths the button-opened menu does not steal focus into the textarea', async () => {
    stubMatchMedia(false);
    const { textareaRef, result } = setUp();

    await act(async () => {
      result.current.handleToggleCommandMenu();
    });

    assert.ok(result.current.showCommandMenu);
    assert.notEqual(document.activeElement, textareaRef.current);
  });

  it('on desktop the textarea stays focused so typing filters and arrows navigate', async () => {
    stubMatchMedia(true);
    const { textareaRef, result } = setUp();

    await act(async () => {
      result.current.handleToggleCommandMenu();
    });

    assert.ok(result.current.showCommandMenu);
    assert.equal(document.activeElement, textareaRef.current);
  });
});
