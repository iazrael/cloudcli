/**
 * Antigravity ACP Step Translator
 *
 * Maps `agy acp` `session/update` notifications onto the same
 * NormalizedMessage stream the print/stream-json runtime produces, so the
 * frontend renders an ACP turn exactly like a print turn. Frame shapes are
 * probe-verified against agy 1.5.14 (docs/archive/引擎-Antigravity_2026-12-25.md).
 *
 * Parity decisions:
 * - `agent_thought_chunk` payloads are never translated into messages. An
 *   active prompt may expose generic, transient thinking activity only.
 * - `invoke_subagent` rows are suppressed like the print path's spawn rows.
 *   The engine names each agent's conversation id only in the parent
 *   transcript's spawn receipt, never on the frame, so the runtime binds
 *   cards, registry entries and transcript tails from that receipt (the same
 *   source history reads); the translator only reports the spawn calls.
 * - Tool rows are keyed by the engine's toolCallId. agy's stream-json rows
 *   key on transcript step indices, which ACP frames do not carry, so live
 *   and refreshed ids differ; a refresh rebuilds the timeline from history,
 *   which is unaffected.
 *
 * @module antigravity-acp-translator
 */

import type { AcpNotification, NormalizedMessage, ProviderCumulativeTokenUsage } from '@/shared/types.js';
import { createNormalizedMessage, generateMessageId, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import {
  ANTIGRAVITY_SPAWN_TOOL,
  readInvokedAgentSpecs,
  type AntigravityAgentSpec,
} from './antigravity-subagent.js';
import { ANTIGRAVITY_QUESTION_TOOL as QUESTION_TOOL_NAME, toAskUserQuestionCard } from './antigravity-question.js';

const PROVIDER = 'antigravity';

/** One tool content block as `tool_call_update.content` carries it. */
type AcpToolContent = { type?: string; text?: string; path?: string; newText?: string };

/** Non-text update kinds that close an open streaming text segment. */
const SEGMENT_CLOSING_UPDATES = new Set([
  'tool_call',
  'tool_call_update',
  'usage_update',
  'plan',
  'checkpoint',
]);

/**
 * Flattens the engine's tool content blocks into the plain text a print-run
 * tool_result carries: text blocks join as-is, diff blocks read as the file
 * plus its new content.
 */
function describeToolContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as AcpToolContent[]) {
    const record = readObjectRecord(block);
    if (!record) continue;
    if (record.type === 'content') {
      const nested = readObjectRecord(record.content);
      const text = readOptionalString(nested?.text);
      if (text) parts.push(text);
    } else if (record.type === 'diff') {
      const file = readOptionalString(record.path);
      const newText = readOptionalString(record.newText);
      parts.push([file ?? 'file', newText].filter((value) => value !== null).join('\n'));
    } else {
      const text = readOptionalString(record.text);
      if (text) parts.push(text);
    }
  }
  return parts.join('\n');
}

/** What one notification contributed to the stream beyond plain messages. */
type AcpTranslation = {
  messages: NormalizedMessage[];
  /** An `invoke_subagent` call started; the runtime begins receipt polling for it. */
  spawnStarted?: { toolCallId: string; specs: AntigravityAgentSpec[] };
  /** An `invoke_subagent` call finished; the runtime dates the call, as its receipt lands a moment later. */
  spawnSettled?: { toolCallId: string };
  /** A tool is parked waiting for the user (permission request or question answer). */
  toolPending?: {
    toolCallId: string;
    toolName: string;
    /** ask_question only: the card-facing name and translated input. */
    cardToolName?: string;
    cardInput?: unknown;
  };
};

/** Translates notifications for the Antigravity runtime and its session event publisher. */
export class AntigravityAcpTranslator {
  /**
   * While a question card is parked, the engine echoes the question text as
   * an agent_message_chunk right beside the card (stream-only; it never
   * reaches the transcript, so a refresh never duplicates it). The hold drops
   * those chunks; the runtime releases it when the answer prompt goes out.
   */
  private questionEchoHold = false;

  /** Activity for one contiguous thought segment; no engine text is stored. */
  private thinkingProgressId: string | null = null;

  /** Only the live run invokes this method, with replay/abort gating. It never
   * receives the frame's content: ACP thought chunks aren't documented summaries. */
  updateThinkingProgress(kind: string | null | undefined, enabled: boolean): { id: string; active: boolean } | null {
    if (!enabled || this.questionEchoHold || kind === 'agent_message_chunk'
      || kind === 'tool_call' || kind === 'tool_call_update') {
      return this.closeThinkingProgress();
    }
    if (kind !== 'agent_thought_chunk' || this.thinkingProgressId !== null) return null;
    this.thinkingProgressId = generateMessageId(PROVIDER);
    return { id: this.thinkingProgressId, active: true };
  }

  /** Ends the activity on response/failure/cancel, even without a final text frame. */
  closeThinkingProgress(): { id: string; active: boolean } | null {
    if (this.thinkingProgressId === null) return null;
    const id = this.thinkingProgressId;
    this.thinkingProgressId = null;
    return { id, active: false };
  }

  /** Starts dropping message chunks (call when a question card is emitted). */
  holdQuestionEcho(): void {
    this.questionEchoHold = true;
  }

  /** Resumes message chunks (call when the answer prompt is sent). */
  releaseQuestionEcho(): void {
    this.questionEchoHold = false;
  }

  /** Mirrors the print runtime's `agentResponseSegmentOpen` flag. */
  private segmentOpen = false;
  /** Tool calls already emitted as rows, so a stray pending update can still render. */
  private readonly seenToolCalls = new Set<string>();
  private sessionId: string | null = null;
  /**
   * The turn's settled bill (`session/prompt` response usage), fed back by the
   * runtime when a turn ends. `usage_update` frames carry no input/output
   * split, so without it they would zero the halves the panel just showed.
   */
  private lastCumulative: ProviderCumulativeTokenUsage | null = null;

  /** Pins the session id the translator stamps onto rows. */
  setSessionId(sessionId: string | null): void {
    this.sessionId = sessionId;
  }

  /** Records the latest turn-end bill for reuse by mid-turn `usage_update` frames. */
  setLastCumulative(cumulative: ProviderCumulativeTokenUsage): void {
    if (cumulative.used <= 0 && cumulative.inputTokens <= 0 && cumulative.outputTokens <= 0) return;
    this.lastCumulative = { ...cumulative };
  }

  private getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Translates one `session/update` notification. Unknown update kinds return
   * no messages (the engine adds kinds freely; frames-only awareness keeps
   * this tolerant).
   */
  translate(notification: AcpNotification): AcpTranslation {
    const params = readObjectRecord(notification.params);
    const update = readObjectRecord(params?.update);
    if (!update) return { messages: [] };
    const kind = readOptionalString(update.sessionUpdate);

    // agy interleaves plain-text steps with tool steps without an explicit
    // end-of-text marker; the first non-text update closes the segment, the
    // same boundary the print runtime derives (print parity comment there).
    const closesSegment = kind !== 'agent_message_chunk'
      && (SEGMENT_CLOSING_UPDATES.has(kind ?? '') || kind === null || kind === undefined);
    let closedByThisUpdate: NormalizedMessage | null = null;
    if (this.segmentOpen && closesSegment) {
      this.segmentOpen = false;
      closedByThisUpdate = this.streamEndMessage();
    }

    switch (kind) {
      case 'agent_message_chunk':
        if (this.questionEchoHold) {
          // The question echo beside a parked card, dropped (class comment).
          return { messages: closedByThisUpdate ? [closedByThisUpdate] : [] };
        }
        return { messages: [...(closedByThisUpdate ? [closedByThisUpdate] : []), ...this.translateTextChunk(update)] };
      case 'agent_thought_chunk':
        // Never expose provider thought content in a normalized message.
        return { messages: closedByThisUpdate ? [closedByThisUpdate] : [] };
      case 'tool_call':
      case 'tool_call_update':
        return this.translateToolUpdate(kind, update, closedByThisUpdate);
      case 'usage_update':
        return {
          messages: [
            ...(closedByThisUpdate ? [closedByThisUpdate] : []),
            this.translateUsage(update),
          ],
        };
      default:
        // session_info_update (titles), available_commands_update, plan and
        // future kinds carry nothing the print stream would have shown.
        return { messages: closedByThisUpdate ? [closedByThisUpdate] : [] };
    }
  }

  /**
   * Closes an open text segment at a turn boundary, so the client never keeps
   * a synthetic streaming row alive across `complete`.
   */
  closeOpenSegment(): NormalizedMessage | null {
    if (!this.segmentOpen) return null;
    this.segmentOpen = false;
    return this.streamEndMessage();
  }

  private streamEndMessage(): NormalizedMessage {
    return createNormalizedMessage({
      id: generateMessageId(PROVIDER),
      kind: 'stream_end',
      sessionId: this.getSessionId(),
      provider: PROVIDER,
    });
  }

  private translateTextChunk(update: Record<string, unknown>): NormalizedMessage[] {
    const content = readObjectRecord(update.content);
    const text = content?.text;
    if (typeof text !== 'string' || text.length === 0) return [];
    this.segmentOpen = true;
    return [createNormalizedMessage({
      id: generateMessageId(PROVIDER),
      kind: 'stream_delta',
      content: text,
      sessionId: this.getSessionId(),
      provider: PROVIDER,
    })];
  }

  private translateUsage(update: Record<string, unknown>): NormalizedMessage {
    const used = typeof update.used === 'number' ? update.used : 0;
    const total = typeof update.size === 'number' && update.size > 0 ? update.size : 0;
    return createNormalizedMessage({
      id: generateMessageId(PROVIDER),
      kind: 'status',
      text: 'token_budget',
      tokenBudget: {
        used,
        total,
        inputTokens: 0,
        outputTokens: 0,
        breakdown: { input: 0, output: 0 },
        // Mid-turn frames re-report the settled bill instead of zeroing the
        // halves; `used` stays this frame's context reading either way.
        cumulative: this.lastCumulative
          ? { ...this.lastCumulative }
          : { used, inputTokens: 0, outputTokens: 0 },
      },
      sessionId: this.getSessionId(),
      provider: PROVIDER,
    });
  }

  private translateToolUpdate(
    kind: 'tool_call' | 'tool_call_update',
    update: Record<string, unknown>,
    closedSegment: NormalizedMessage | null,
  ): AcpTranslation {
    const toolCallId = readOptionalString(update.toolCallId);
    const toolName = readOptionalString(update.name) ?? 'tool';
    const status = readOptionalString(update.status);
    if (!toolCallId) return { messages: closedSegment ? [closedSegment] : [] };

    // The engine names agents only in the transcript receipt, so spawn calls
    // render as their Agent cards and never as tool rows (print parity).
    if (toolName === ANTIGRAVITY_SPAWN_TOOL) {
      if (kind === 'tool_call') {
        // A call that arrives already finished is history replayed after
        // `session/load` (agy 1.5.25: one completed frame, no content), not a
        // spawn of this run; reporting it would let an earlier turn's call
        // take the receipt of a later one.
        const replayed = status === 'completed' || status === 'failed' || status === 'cancelled';
        return {
          messages: closedSegment ? [closedSegment] : [],
          ...(replayed ? {} : { spawnStarted: { toolCallId, specs: readInvokedAgentSpecs(update.args ?? update.rawInput) } }),
        };
      }
      return {
        messages: closedSegment ? [closedSegment] : [],
        spawnSettled: { toolCallId },
      };
    }

    const rowId = `msg_${this.getSessionId() ?? ''}_acp_${toolCallId}`;
    const messages: NormalizedMessage[] = closedSegment ? [closedSegment] : [];

    if (kind === 'tool_call') {
      // ask_question shares the client's AskUserQuestion card through the
      // same translation the live print path and history both use.
      const card = toAskUserQuestionCard(toolName, update.args ?? update.rawInput);
      this.seenToolCalls.add(toolCallId);
      messages.push(createNormalizedMessage({
        id: rowId,
        kind: 'tool_use',
        toolName: card.toolName,
        toolInput: card.toolInput,
        toolId: toolCallId,
        sessionId: this.getSessionId(),
        provider: PROVIDER,
      }));
      // agy does not always follow the in_progress -> pending two-frame
      // dance: a multi-question ask arrives as a single `tool_call` frame
      // already in `pending` (and the `tool_call_update` never comes). Raise
      // the card from the call frame itself whenever the ask is not terminal.
      if (
        toolName === QUESTION_TOOL_NAME
        && status !== 'completed'
        && status !== 'failed'
        && status !== 'cancelled'
      ) {
        return {
          messages,
          toolPending: {
            toolCallId,
            toolName,
            cardToolName: card.toolName,
            cardInput: card.toolInput,
          },
        };
      }
      return { messages };
    }

    // tool_call_update
    if (status === 'pending') {
      let cardToolName: string | undefined;
      let cardInput: unknown;
      if (toolName === QUESTION_TOOL_NAME) {
        const card = toAskUserQuestionCard(toolName, update.args ?? update.rawInput);
        cardToolName = card.toolName;
        cardInput = card.toolInput;
        if (!this.seenToolCalls.has(toolCallId)) {
          // Defensive: a pending update without its in_progress frame still
          // needs its row, or the card that waits on the user has no anchor.
          this.seenToolCalls.add(toolCallId);
          messages.push(createNormalizedMessage({
            id: rowId,
            kind: 'tool_use',
            toolName: card.toolName,
            toolInput: card.toolInput,
            toolId: toolCallId,
            sessionId: this.getSessionId(),
            provider: PROVIDER,
          }));
        }
      } else if (!this.seenToolCalls.has(toolCallId)) {
        this.seenToolCalls.add(toolCallId);
        messages.push(createNormalizedMessage({
          id: rowId,
          kind: 'tool_use',
          toolName,
          toolInput: update.args ?? update.rawInput ?? {},
          toolId: toolCallId,
          sessionId: this.getSessionId(),
          provider: PROVIDER,
        }));
      }
      return {
        messages,
        toolPending: {
          toolCallId,
          toolName,
          ...(cardToolName ? { cardToolName, cardInput } : {}),
        },
      };
    }

    if (status === 'completed' || status === 'failed') {
      const isError = status === 'failed';
      // The failure reason rides the same content blocks as success output;
      // flattening only the success path dropped it, leaving error rows blank.
      const resultContent = isError
        ? (readOptionalString(update.content) ?? describeToolContent(update.content))
        : describeToolContent(update.content);
      messages.push(createNormalizedMessage({
        id: `${rowId}_result`,
        kind: 'tool_result',
        toolId: toolCallId,
        content: resultContent,
        isError,
        sessionId: this.getSessionId(),
        provider: PROVIDER,
      }));
      return { messages };
    }

    // in_progress echoes after a permission approval: the row exists.
    return { messages };
  }
}
