/**
 * Pure formatting and stripping helpers for `[CloudCLI Bot Context]` prompt envelopes.
 *
 * Interactive first turns (ZCode/Antigravity) and detached wakeups (scheduled jobs /
 * execution callbacks) prepend a delimited `[CloudCLI Bot Context]` header to the prompt
 * sent to the engine. Keeping parsing/stripping here in `server/shared/` lets provider
 * history readers, session title extractors, transcript unification, and the Bots module
 * stay completely decoupled without circular imports.
 *
 * Consumers: `server/modules/bots/bot-context.service.ts`,
 * `server/shared/message-unification.ts`, `server/modules/providers/services/sessions.service.ts`,
 * and `server/modules/providers/list/zcode/zcode-session-synchronizer.provider.ts`.
 */

import type { BotContextBadge } from '@/shared/types.js';

const ENVELOPE_START_PREFIX = '[CloudCLI Bot Context botId=';
const ENVELOPE_END_MARKER = '[/CloudCLI Bot Context]';

const ENVELOPE_REGEX = /^\[CloudCLI Bot Context\s+botId=([^\s\]]+)\s+botName=([^\s\]]+)\s+mode=(interactive|wakeup)\]\r?\n[\s\S]*?\r?\n\[\/CloudCLI Bot Context\](?:\r?\n)*/;

function decodeSafeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Prepends a delimited `[CloudCLI Bot Context]` envelope ahead of `userPrompt`.
 * Escapes any accidental closing marker inside `contextBody` so untrusted text
 * in L0/L1/L2/L3 cannot prematurely terminate the envelope boundary.
 */
export function wrapWithBotContextEnvelope(input: {
  botId: string;
  botName: string;
  mode: 'interactive' | 'wakeup';
  contextBody: string;
  userPrompt: string;
}): string {
  const safeBotId = encodeURIComponent(input.botId.trim());
  const safeBotName = encodeURIComponent(input.botName.trim() || 'Bot');
  const sanitizedBody = input.contextBody
    .replaceAll(ENVELOPE_END_MARKER, '[\\/CloudCLI Bot Context]')
    .trim();
  const header = `[CloudCLI Bot Context botId=${safeBotId} botName=${safeBotName} mode=${input.mode}]`;
  const trimmedPrompt = input.userPrompt;
  return `${header}\n${sanitizedBody}\n${ENVELOPE_END_MARKER}\n\n${trimmedPrompt}`;
}

/**
 * Strips a leading `[CloudCLI Bot Context]` envelope from a persisted or echoed
 * user message, returning the clean user prompt alongside structured badge metadata.
 * Returns `null` when the text does not start with a valid Bot context envelope.
 */
export function stripBotContextEnvelope(
  rawText: string,
): { strippedText: string; badge: BotContextBadge } | null {
  if (!rawText.startsWith(ENVELOPE_START_PREFIX)) {
    return null;
  }
  const match = ENVELOPE_REGEX.exec(rawText);
  if (!match) {
    return null;
  }
  const strippedText = rawText.slice(match[0].length);
  const badge: BotContextBadge = {
    botId: match[1] ? decodeSafeUriComponent(match[1]) : '',
    botName: match[2] ? decodeSafeUriComponent(match[2]) : 'Bot',
    mode: match[3] === 'wakeup' ? 'wakeup' : 'interactive',
  };
  return { strippedText, badge };
}

/**
 * Convenience helper for session title / summary extractors: strips a leading
 * `[CloudCLI Bot Context]` envelope (or falls back to stripping a truncated prefix
 * if the engine clipped the stored preview mid-envelope) and returns the remaining text.
 */
export function stripBotContextEnvelopeText(rawText: string): string {
  const parsed = stripBotContextEnvelope(rawText);
  if (parsed) {
    return parsed.strippedText;
  }
  if (rawText.startsWith(ENVELOPE_START_PREFIX)) {
    const endIdx = rawText.indexOf(ENVELOPE_END_MARKER);
    if (endIdx >= 0) {
      return rawText.slice(endIdx + ENVELOPE_END_MARKER.length).trimStart();
    }
    return '';
  }
  return rawText;
}
