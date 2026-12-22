import { BOTS_CHANGED_EVENT } from '@/shared/constants';
import type { BotWorkingState } from '@/shared/types';

const utf8Encoder = new TextEncoder();

/**
 * Measures the serialized UTF-8 byte length of a Bot's L1 working state using
 * the exact same canonical shape validated by `bots.service.ts` on the server.
 */
export function measureWorkingStateBytes(state: BotWorkingState): number {
  const normalized: BotWorkingState = {
    activeGoals: state.activeGoals.map((item) => item.trim()).filter(Boolean),
    blockers: state.blockers.map((item) => item.trim()).filter(Boolean),
    nextWakeupNote: state.nextWakeupNote.trim(),
  };
  return utf8Encoder.encode(JSON.stringify(normalized)).byteLength;
}

/** Splits a multiline textarea value into trimmed non-empty list items. */
export function parseMultilineList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Joins a list of L1 goals or blockers into one-per-line textarea text. */
export function formatMultilineList(items: string[]): string {
  return items.join('\n');
}

/**
 * Notifies all mounted Bot consumers (sidebar list, chat session bar, docked panel,
 * and project-workspace session state) to re-sync after any mutation.
 */
export function dispatchBotsChanged(botId?: string, reason?: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  window.dispatchEvent(new CustomEvent(BOTS_CHANGED_EVENT, { detail: { botId, reason } }));
}

/** Extracts a readable error message from a failed CloudCLI API JSON envelope. */
export async function readBotApiErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: string | { message?: string };
      message?: string;
    };
    if (typeof body.error === 'string' && body.error.trim()) {
      return body.error.trim();
    }
    if (body.error && typeof body.error === 'object' && typeof body.error.message === 'string' && body.error.message.trim()) {
      return body.error.message.trim();
    }
    if (typeof body.message === 'string' && body.message.trim()) {
      return body.message.trim();
    }
  } catch {
    // Response was not JSON; fall back to caller message.
  }
  return fallback;
}
