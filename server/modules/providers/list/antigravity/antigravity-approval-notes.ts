/**
 * Antigravity Approval Note Tracker
 *
 * Per-turn tracking for approval-card follow-up notes (审批附言): the
 * `approval_note_status` frames, the transcript confirmation polling, the
 * handover prompt to the suspended engine turn, and the queue of notes held
 * back until pending cards resolve. Extracted from the runtime provider's
 * `runViaAcp` so that method keeps only turn-loop control; the tracker is
 * created once per ACP turn and driven through its narrow API.
 *
 * @module antigravity-approval-notes
 */

import type {
  ApprovalNoteStatus,
  AcpCardOutcome,
  NormalizedMessage,
  PermissionDecisionReceipt,
  PermissionNoteDeliveryStage,
  PermissionNoteTiming,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  generateMessageId,
  permissionDecisionReceipt,
  readOptionalString,
} from '@/shared/utils.js';

import { recordApprovalNoteStatus } from './antigravity-approval-note-history.js';
import { readCanonicalAntigravityTranscript } from './antigravity-transcript.provider.js';

const PROVIDER = 'antigravity';

const APPROVAL_NOTE_TRANSCRIPT_POLL_MS = 150;
const APPROVAL_NOTE_TRANSCRIPT_MAX_ATTEMPTS = 40;
const APPROVAL_NOTE_START_FALLBACK_MS = 300;
const APPROVAL_NOTE_ACCEPTANCE_TIMEOUT_MS = 5_000;

export type TrackedApprovalNote = {
  noteId: string;
  requestId: string;
  toolCallId: string;
  toolName: string;
  allow: boolean;
  text: string;
  timing: PermissionNoteTiming | null;
  baselineMaxStep: number;
  recordedInTranscript: boolean;
  userRowEmitted: boolean;
  readByModel: boolean;
  terminalEmitted: boolean;
  transcriptStepIndex: number | null;
  transcriptCheckInFlight: Promise<TranscriptNoteCheckResult> | null;
  acceptanceSettled: boolean;
  resolveAcceptance: (receipt: PermissionDecisionReceipt) => void;
  cancelStartWait?: () => void;
};

export type TranscriptNoteCheckResult = {
  recorded: boolean;
  hasModelStepAfter: boolean;
};

export type HandedOverNotePrompt = {
  entry: TrackedApprovalNote;
  rawPromise: Promise<unknown>;
  wrappedPromise: Promise<unknown>;
  adopted: boolean;
};

/** Everything the tracker needs from the enclosing ACP turn. */
export type ApprovalNoteTrackerDeps = {
  /** The engine-side conversation id, for transcript reads. */
  engineSessionId: string;
  /** The session id the live frames carry. */
  frameSessionId: string;
  /** The app session key the registry and status history address. */
  sessionKey: string;
  /** The run's writer, or the session publisher once the run has settled. */
  cardWriter: { send: (message: NormalizedMessage) => void };
  /** Whether the run has settled: late status frames stop. */
  isSettled: () => boolean;
  /** Whether the user stopped the run. */
  isAborted: () => boolean;
  /** Permission cards still open; a note waits behind them. */
  getCardHold: () => number;
  touchWatchdog: () => void;
  /** Sends the note as the next prompt to the suspended engine turn. */
  promptEngine: (text: string) => Promise<unknown>;
  isEngineClosed: () => boolean;
  /** Tool call ids whose tool already completed this turn. */
  completedToolCalls: Set<string>;
  /** Per-tool-call start waiters the note dispatch hooks into. */
  toolStartWaiters: Map<string, () => void>;
  /** Per-tool-call completion waiters the transcript polling defers to. */
  toolCompleteWaiters: Map<string, Array<() => void>>;
  /**
   * Called when an adopted handover prompt (the turn loop already took the
   * promise over) fails: the loop records the failure for its settle path,
   * the tracker emits the terminal status.
   */
  onHandoverAdoptedFailure: (entry: TrackedApprovalNote, error: Error) => void;
};

function cleanAntigravityUserInputText(rawContent: string): string {
  return rawContent
    .replace(/<USER_REQUEST>\s*/g, '')
    .replace(/<\/USER_REQUEST>\s*/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .trim();
}

function normalizeApprovalNoteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/** Creates the per-turn approval-note tracker. */
export function createApprovalNoteTracker(deps: ApprovalNoteTrackerDeps) {
  let turnLoopActive = false;
  const activeNotePollTimers = new Set<NodeJS.Timeout>();
  const pendingApproveNoteDispatches = new Set<TrackedApprovalNote>();
  const postTurnNotes: TrackedApprovalNote[] = [];
  let inFlightPostTurnNote: TrackedApprovalNote | null = null;
  const activeTrackingNotes: TrackedApprovalNote[] = [];
  // Transcript step indexes already matched to a note. Identical notes match
  // the same rows, so a row confirms exactly one note.
  const claimedNoteSteps = new Set<number>();
  const pendingReadByModelChecks = new Set<Promise<void>>();
  const handedOverPromptHolder: { current: HandedOverNotePrompt | null } = { current: null };

  const emitApprovalNoteStatus = (
    entry: TrackedApprovalNote,
    stage: PermissionNoteDeliveryStage,
    extra?: { error?: string; code?: string },
  ): void => {
    const status: ApprovalNoteStatus = {
      noteId: entry.noteId,
      requestId: entry.requestId,
      sessionId: deps.sessionKey,
      provider: PROVIDER,
      allow: entry.allow,
      stage,
      timing: entry.timing,
      noteText: entry.text,
      toolName: entry.toolName,
      transcriptStepIndex: entry.transcriptStepIndex,
      ...(extra?.error ? { error: extra.error } : {}),
      ...(extra?.code ? { code: extra.code } : {}),
      timestamp: new Date().toISOString(),
    };
    recordApprovalNoteStatus(deps.sessionKey, status);
    deps.cardWriter.send(createNormalizedMessage({
      id: generateMessageId(PROVIDER),
      kind: 'approval_note_status',
      approvalNote: status,
      sessionId: deps.frameSessionId,
      provider: PROVIDER,
    }));
  };

  const settleEntryAcceptance = (entry: TrackedApprovalNote, receipt: PermissionDecisionReceipt): void => {
    if (entry.acceptanceSettled) return;
    entry.acceptanceSettled = true;
    entry.resolveAcceptance(receipt);
  };

  const readMaxTranscriptStep = async (): Promise<number> => {
    try {
      const rows = await readCanonicalAntigravityTranscript(deps.engineSessionId);
      let maxStep = -1;
      for (let i = 0; i < rows.length; i += 1) {
        const step = typeof rows[i]?.entry.step_index === 'number' ? Number(rows[i].entry.step_index) : i;
        if (step > maxStep) maxStep = step;
      }
      return maxStep;
    } catch (error) {
      // A missing transcript (the session's first turn) or a transient read
      // failure leaves the baseline "unknown": -1 lets every future step
      // count as after it, so the note still confirms.
      console.debug('[AntigravityRuntime] Could not derive the note baseline step from the transcript:', error);
      return -1;
    }
  };

  const runTranscriptCheckForNote = async (entry: TrackedApprovalNote): Promise<TranscriptNoteCheckResult> => {
    if (entry.terminalEmitted) {
      return { recorded: entry.recordedInTranscript, hasModelStepAfter: false };
    }
    try {
      const rows = await readCanonicalAntigravityTranscript(deps.engineSessionId);
      if (entry.terminalEmitted) {
        return { recorded: entry.recordedInTranscript, hasModelStepAfter: false };
      }
      let matchedStepIndex = entry.transcriptStepIndex;
      if (!entry.recordedInTranscript) {
        const expectedText = normalizeApprovalNoteText(entry.text);
        // Notes reach the engine one at a time, in activeTrackingNotes order,
        // so the rows still owed to an earlier note with the same text stay
        // reserved for it: a note whose own row never lands stays unconfirmed
        // instead of borrowing its neighbour's.
        const noteOrder = activeTrackingNotes.indexOf(entry);
        const reservedRows = activeTrackingNotes.filter((other, index) => (
          index < noteOrder
          && !other.recordedInTranscript
          && !other.terminalEmitted
          && normalizeApprovalNoteText(other.text) === expectedText
        )).length;
        let skippedReservedRows = 0;
        for (let i = 0; i < rows.length; i += 1) {
          const raw = rows[i]?.entry;
          if (!raw) continue;
          const stepIndex = typeof raw.step_index === 'number' ? Number(raw.step_index) : i;
          if (stepIndex <= entry.baselineMaxStep) continue;
          const rowType = readOptionalString(raw.type);
          const rowSource = readOptionalString(raw.source);
          if (rowType !== 'USER_INPUT' && rowSource !== 'USER_EXPLICIT') continue;
          const cleaned = normalizeApprovalNoteText(
            cleanAntigravityUserInputText(readOptionalString(raw.content) ?? ''),
          );
          if (cleaned !== expectedText) continue;
          if (claimedNoteSteps.has(stepIndex)) continue;
          if (skippedReservedRows < reservedRows) {
            skippedReservedRows += 1;
            continue;
          }
          entry.recordedInTranscript = true;
          entry.transcriptStepIndex = stepIndex;
          claimedNoteSteps.add(stepIndex);
          matchedStepIndex = stepIndex;
          if (!entry.userRowEmitted) {
            entry.userRowEmitted = true;
            deps.cardWriter.send(createNormalizedMessage({
              id: `msg_${deps.frameSessionId}_${stepIndex}`,
              kind: 'text',
              role: 'user',
              content: entry.text,
              sessionId: deps.frameSessionId,
              provider: PROVIDER,
            }));
          }
          emitApprovalNoteStatus(entry, 'recorded_in_session');
          break;
        }
      }
      if (!entry.recordedInTranscript || matchedStepIndex === null) {
        return { recorded: false, hasModelStepAfter: false };
      }
      let hasModelStepAfter = false;
      for (let i = 0; i < rows.length; i += 1) {
        const raw = rows[i]?.entry;
        if (!raw) continue;
        const stepIndex = typeof raw.step_index === 'number' ? Number(raw.step_index) : i;
        if (stepIndex <= matchedStepIndex) continue;
        const rowType = readOptionalString(raw.type);
        const rowSource = readOptionalString(raw.source);
        if (rowType === 'PLANNER_RESPONSE' || rowSource === 'MODEL') {
          hasModelStepAfter = true;
          break;
        }
      }
      return { recorded: true, hasModelStepAfter };
    } catch {
      // Best-effort transcript probe; fall through.
      return { recorded: entry.recordedInTranscript, hasModelStepAfter: false };
    }
  };

  const checkTranscriptForNote = (entry: TrackedApprovalNote): Promise<TranscriptNoteCheckResult> => {
    if (entry.transcriptCheckInFlight) return entry.transcriptCheckInFlight;
    const promise = runTranscriptCheckForNote(entry).finally(() => {
      if (entry.transcriptCheckInFlight === promise) {
        entry.transcriptCheckInFlight = null;
      }
    });
    entry.transcriptCheckInFlight = promise;
    return promise;
  };

  const watchTranscriptForNote = (entry: TrackedApprovalNote): void => {
    const startPolling = () => {
      if (deps.isSettled() || entry.recordedInTranscript || entry.terminalEmitted) return;
      let attempts = 0;
      const poll = () => {
        if (deps.isSettled() || entry.recordedInTranscript || entry.terminalEmitted) return;
        attempts += 1;
        void checkTranscriptForNote(entry).then(({ recorded }) => {
          if (recorded || deps.isSettled() || entry.terminalEmitted || attempts >= APPROVAL_NOTE_TRANSCRIPT_MAX_ATTEMPTS) return;
          const timer = setTimeout(() => {
            activeNotePollTimers.delete(timer);
            poll();
          }, APPROVAL_NOTE_TRANSCRIPT_POLL_MS);
          timer.unref();
          activeNotePollTimers.add(timer);
        });
      };
      poll();
    };

    if (!entry.allow || deps.completedToolCalls.has(entry.toolCallId)) {
      startPolling();
    } else {
      const list = deps.toolCompleteWaiters.get(entry.toolCallId) ?? [];
      list.push(startPolling);
      deps.toolCompleteWaiters.set(entry.toolCallId, list);
    }
  };

  const markNotesReadByModel = async (
    options: { triggeringToolCallId?: string; fromEndTurn?: boolean } = {},
  ): Promise<void> => {
    const { triggeringToolCallId, fromEndTurn = false } = options;
    for (const entry of activeTrackingNotes) {
      if (entry.readByModel || entry.terminalEmitted) continue;
      if (entry.allow && !deps.completedToolCalls.has(entry.toolCallId)) continue;
      if (triggeringToolCallId && triggeringToolCallId === entry.toolCallId) continue;
      // Require transcript confirmation first so `read_by_model` never
      // fires without `recorded_in_session` and never halts polling early.
      const { recorded, hasModelStepAfter } = await checkTranscriptForNote(entry);
      if (!recorded || entry.readByModel || entry.terminalEmitted) continue;
      if (fromEndTurn && !hasModelStepAfter) continue;
      entry.readByModel = true;
      emitApprovalNoteStatus(entry, 'read_by_model');
    }
  };

  const startApproveNoteHandover = (entry: TrackedApprovalNote): void => {
    pendingApproveNoteDispatches.delete(entry);
    if (deps.isSettled() || deps.isAborted() || !turnLoopActive || deps.isEngineClosed()) {
      const cancelled = deps.isAborted();
      const stage: PermissionNoteDeliveryStage = cancelled ? 'cancelled' : 'failed';
      const code = cancelled ? 'TURN_CANCELLED' : 'TURN_UNAVAILABLE';
      const receiptStatus = cancelled ? 'cancelled' : 'note_delivery_failed';
      const errMsg = cancelled
        ? 'The Antigravity turn was stopped before the note was delivered.'
        : 'The Antigravity turn ended before the note could be delivered.';
      if (!entry.terminalEmitted) {
        entry.terminalEmitted = true;
        emitApprovalNoteStatus(entry, stage, { error: errMsg, code });
      }
      settleEntryAcceptance(
        entry,
        permissionDecisionReceipt(
          { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: receiptStatus },
          { decisionCommitted: true, noteStage: stage, noteId: entry.noteId, code, error: errMsg },
        ),
      );
      return;
    }
    if (deps.getCardHold() > 0 || handedOverPromptHolder.current !== null) {
      entry.timing = 'after_pending_cards';
      postTurnNotes.push(entry);
      emitApprovalNoteStatus(entry, 'queued_after_cards');
      settleEntryAcceptance(
        entry,
        permissionDecisionReceipt(
          { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'queued_after_cards' },
          {
            ok: true,
            decisionCommitted: true,
            noteAccepted: true,
            noteStage: 'queued_after_cards',
            noteTiming: 'after_pending_cards',
            noteId: entry.noteId,
          },
        ),
      );
      return;
    }

    deps.touchWatchdog();
    const rawPromise = deps.promptEngine(entry.text);
    const slot: HandedOverNotePrompt = {
      entry,
      rawPromise,
      wrappedPromise: Promise.resolve(null),
      adopted: false,
    };
    slot.wrappedPromise = rawPromise.catch((error: Error) => {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (!slot.adopted) {
        if (handedOverPromptHolder.current === slot) handedOverPromptHolder.current = null;
        if (deps.isAborted()) {
          const cancelMsg = 'The Antigravity turn was stopped before the note was delivered.';
          if (!entry.terminalEmitted) {
            entry.terminalEmitted = true;
            emitApprovalNoteStatus(entry, 'cancelled', { error: cancelMsg, code: 'TURN_CANCELLED' });
          }
          settleEntryAcceptance(
            entry,
            permissionDecisionReceipt(
              { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'cancelled' },
              {
                decisionCommitted: true,
                noteStage: 'cancelled',
                noteId: entry.noteId,
                code: 'TURN_CANCELLED',
                error: cancelMsg,
              },
            ),
          );
          return null;
        }
        if (/waiting for a permission or question answer/i.test(errMsg)) {
          entry.timing = 'after_pending_cards';
          postTurnNotes.push(entry);
          emitApprovalNoteStatus(entry, 'queued_after_cards');
          settleEntryAcceptance(
            entry,
            permissionDecisionReceipt(
              { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'queued_after_cards' },
              {
                ok: true,
                decisionCommitted: true,
                noteAccepted: true,
                noteStage: 'queued_after_cards',
                noteTiming: 'after_pending_cards',
                noteId: entry.noteId,
              },
            ),
          );
        } else {
          if (!entry.terminalEmitted) {
            entry.terminalEmitted = true;
            emitApprovalNoteStatus(entry, 'failed', { error: errMsg, code: 'ACP_NOTE_PROMPT_FAILED' });
          }
          settleEntryAcceptance(
            entry,
            permissionDecisionReceipt(
              { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'note_delivery_failed' },
              {
                decisionCommitted: true,
                noteStage: 'failed',
                noteId: entry.noteId,
                code: 'ACP_NOTE_PROMPT_FAILED',
                error: errMsg,
              },
            ),
          );
        }
        return null;
      }
      deps.onHandoverAdoptedFailure(entry, error);
      return null;
    });
    handedOverPromptHolder.current = slot;
  };

  return {
    /** Tracks whether the engine turn is accepting prompts right now. */
    markTurnLoopActive(active: boolean): void {
      turnLoopActive = active;
    },

    isTurnLoopActive(): boolean {
      return turnLoopActive;
    },

    readMaxTranscriptStep(): Promise<number> {
      return readMaxTranscriptStep();
    },

    hasActiveNotes(): boolean {
      return activeTrackingNotes.length > 0;
    },

    scheduleReadByModelCheck(options: { triggeringToolCallId?: string; fromEndTurn?: boolean } = {}): void {
      const task = markNotesReadByModel(options).finally(() => {
        pendingReadByModelChecks.delete(task);
      });
      pendingReadByModelChecks.add(task);
    },

    /** The handover prompt waiting for the turn loop to adopt, if any. */
    peekHandover(): HandedOverNotePrompt | null {
      return handedOverPromptHolder.current;
    },

    clearHandover(): void {
      handedOverPromptHolder.current = null;
    },

    /** The turn loop adopted a handed-over prompt: the note is now engine-accepted. */
    acceptHandover(entry: TrackedApprovalNote): void {
      entry.timing = 'after_tool';
      activeTrackingNotes.push(entry);
      emitApprovalNoteStatus(entry, 'accepted_by_engine');
      settleEntryAcceptance(
        entry,
        permissionDecisionReceipt(
          { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'accepted' },
          {
            ok: true,
            decisionCommitted: true,
            noteAccepted: true,
            noteStage: 'accepted_by_engine',
            noteTiming: 'after_tool',
            noteId: entry.noteId,
          },
        ),
      );
      watchTranscriptForNote(entry);
    },

    /**
     * Starts delivering a note that arrived with an approval decision: the
     * acceptance receipt resolves when the engine accepted the note prompt,
     * the note was queued behind other cards, or delivery failed.
     */
    beginNoteDelivery(init: {
      requestId: string;
      toolCallId: string;
      toolName: string;
      outcome: AcpCardOutcome;
      noteText: string;
      baselineMaxStep: number;
      commitAnswer: () => void;
    }): Promise<PermissionDecisionReceipt> {
      const noteId = generateMessageId('acp_note');
      return new Promise<PermissionDecisionReceipt>((resolveAcceptance) => {
        const acceptanceTimeout = setTimeout(() => {
          // A note still queued behind a running turn has not been
          // offered to the engine, so there is nothing it failed to
          // accept: the receipt closes as queued and the turn's end
          // dispatches it.
          if (postTurnNotes.includes(entry)) {
            emitApprovalNoteStatus(entry, 'queued_after_cards');
            settleEntryAcceptance(
              entry,
              permissionDecisionReceipt(
                { requestId: init.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'queued_after_cards' },
                {
                  ok: true,
                  decisionCommitted: true,
                  noteAccepted: true,
                  noteStage: 'queued_after_cards',
                  noteTiming: entry.timing,
                  noteId,
                },
              ),
            );
            return;
          }
          const errMsg = 'Timed out waiting for Antigravity ACP to confirm note acceptance.';
          if (!entry.terminalEmitted) {
            entry.terminalEmitted = true;
            emitApprovalNoteStatus(entry, 'failed', { error: errMsg, code: 'NOTE_ACCEPTANCE_TIMEOUT' });
          }
          settleEntryAcceptance(
            entry,
            permissionDecisionReceipt(
              { requestId: init.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'note_delivery_failed' },
              {
                decisionCommitted: true,
                noteStage: 'failed',
                noteId,
                code: 'NOTE_ACCEPTANCE_TIMEOUT',
                error: errMsg,
              },
            ),
          );
        }, APPROVAL_NOTE_ACCEPTANCE_TIMEOUT_MS);
        acceptanceTimeout.unref();

        const entry: TrackedApprovalNote = {
          noteId,
          requestId: init.requestId,
          toolCallId: init.toolCallId,
          toolName: init.toolName,
          allow: Boolean(init.outcome.allow),
          text: init.noteText,
          timing: init.outcome.allow ? 'after_tool' : 'after_rejection',
          baselineMaxStep: init.baselineMaxStep,
          recordedInTranscript: false,
          userRowEmitted: false,
          readByModel: false,
          terminalEmitted: false,
          transcriptStepIndex: null,
          transcriptCheckInFlight: null,
          acceptanceSettled: false,
          resolveAcceptance: (receipt) => {
            clearTimeout(acceptanceTimeout);
            resolveAcceptance(receipt);
          },
        };

        if (init.outcome.allow) {
          pendingApproveNoteDispatches.add(entry);
          let fired = false;
          const trigger = () => {
            if (fired) return;
            fired = true;
            clearTimeout(fallbackTimer);
            if (deps.toolStartWaiters.get(init.toolCallId) === trigger) {
              deps.toolStartWaiters.delete(init.toolCallId);
            }
            startApproveNoteHandover(entry);
          };
          const fallbackTimer = setTimeout(trigger, APPROVAL_NOTE_START_FALLBACK_MS);
          fallbackTimer.unref();
          entry.cancelStartWait = () => {
            fired = true;
            clearTimeout(fallbackTimer);
            if (deps.toolStartWaiters.get(init.toolCallId) === trigger) {
              deps.toolStartWaiters.delete(init.toolCallId);
            }
          };
          deps.toolStartWaiters.set(init.toolCallId, trigger);
          init.commitAnswer();
        } else {
          postTurnNotes.push(entry);
          init.commitAnswer();
        }
      });
    },

    /** Moves approve dispatches whose tool never started to the post-turn queue. */
    flushPendingApproveDispatches(): void {
      for (const pendingEntry of [...pendingApproveNoteDispatches]) {
        pendingEntry.cancelStartWait?.();
        pendingApproveNoteDispatches.delete(pendingEntry);
        postTurnNotes.push(pendingEntry);
      }
    },

    hasQueuedPostTurnNotes(): boolean {
      return postTurnNotes.length > 0;
    },

    takeNextPostTurnNote(): TrackedApprovalNote {
      const entry = postTurnNotes.shift()!;
      inFlightPostTurnNote = entry;
      return entry;
    },

    endPostTurnDispatch(entry: TrackedApprovalNote): void {
      if (inFlightPostTurnNote === entry) inFlightPostTurnNote = null;
    },

    settlePostTurnCancelled(entry: TrackedApprovalNote): void {
      const cancelMsg = 'The Antigravity turn was stopped before the note was delivered.';
      if (!entry.terminalEmitted) {
        entry.terminalEmitted = true;
        emitApprovalNoteStatus(entry, 'cancelled', { error: cancelMsg, code: 'TURN_CANCELLED' });
      }
      settleEntryAcceptance(
        entry,
        permissionDecisionReceipt(
          { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'cancelled' },
          {
            decisionCommitted: true,
            noteStage: 'cancelled',
            noteId: entry.noteId,
            code: 'TURN_CANCELLED',
            error: cancelMsg,
          },
        ),
      );
    },

    settlePostTurnFailed(entry: TrackedApprovalNote, errMsg: string): void {
      if (!entry.terminalEmitted) {
        entry.terminalEmitted = true;
        emitApprovalNoteStatus(entry, 'failed', { error: errMsg, code: 'ACP_NOTE_PROMPT_FAILED' });
      }
      settleEntryAcceptance(
        entry,
        permissionDecisionReceipt(
          { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'note_delivery_failed' },
          {
            decisionCommitted: true,
            noteStage: 'failed',
            noteId: entry.noteId,
            code: 'ACP_NOTE_PROMPT_FAILED',
            error: errMsg,
          },
        ),
      );
    },

    acceptPostTurn(entry: TrackedApprovalNote, timing: PermissionNoteTiming): void {
      entry.timing = timing;
      activeTrackingNotes.push(entry);
      emitApprovalNoteStatus(entry, 'accepted_by_engine');
      settleEntryAcceptance(
        entry,
        permissionDecisionReceipt(
          { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: 'accepted' },
          {
            ok: true,
            decisionCommitted: true,
            noteAccepted: true,
            noteStage: 'accepted_by_engine',
            noteTiming: timing,
            noteId: entry.noteId,
          },
        ),
      );
      watchTranscriptForNote(entry);
    },

    /** A prompt the turn loop adopted failed: emit the terminal status if warranted. */
    settleLatePromptFailure(entry: TrackedApprovalNote, error: Error): void {
      if (deps.isAborted() || entry.readByModel || entry.terminalEmitted) return;
      entry.terminalEmitted = true;
      emitApprovalNoteStatus(entry, 'failed', { error: error.message, code: 'ACP_NOTE_PROMPT_FAILED' });
    },

    /** Waits for the in-flight read checks, then settles `read_by_model` for the notes that qualify. */
    async settleReadByModelAtEndTurn(): Promise<void> {
      if (pendingReadByModelChecks.size > 0) {
        await Promise.allSettled([...pendingReadByModelChecks]);
      }
      await markNotesReadByModel({ fromEndTurn: true });
    },

    /** Settles every queued or dangling note when the turn ends or is stopped. */
    cleanup(reason: 'cancelled' | 'ended'): void {
      turnLoopActive = false;
      for (const timer of activeNotePollTimers) clearTimeout(timer);
      activeNotePollTimers.clear();

      const isCancelled = reason === 'cancelled' || deps.isAborted();
      const stage: PermissionNoteDeliveryStage = isCancelled ? 'cancelled' : 'failed';
      const code = isCancelled ? 'TURN_CANCELLED' : 'TURN_ENDED';
      const receiptStatus = isCancelled ? 'cancelled' : 'note_delivery_failed';
      const errMsg = isCancelled
        ? 'The Antigravity turn was stopped before the note was delivered.'
        : 'The Antigravity turn ended before the note could be delivered.';

      const queuedEntries = [
        ...pendingApproveNoteDispatches,
        ...postTurnNotes,
        ...(inFlightPostTurnNote ? [inFlightPostTurnNote] : []),
      ];
      inFlightPostTurnNote = null;
      for (const entry of queuedEntries) {
        entry.cancelStartWait?.();
        if (!entry.terminalEmitted) {
          entry.terminalEmitted = true;
          emitApprovalNoteStatus(entry, stage, { error: errMsg, code });
        }
        settleEntryAcceptance(
          entry,
          permissionDecisionReceipt(
            { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: receiptStatus },
            { decisionCommitted: true, noteStage: stage, noteId: entry.noteId, code, error: errMsg },
          ),
        );
      }
      pendingApproveNoteDispatches.clear();
      postTurnNotes.length = 0;

      const dangling = handedOverPromptHolder.current;
      if (dangling && !dangling.adopted) {
        handedOverPromptHolder.current = null;
        const entry = dangling.entry;
        const danglingMsg = isCancelled
          ? errMsg
          : 'The Antigravity turn ended before the note handover completed.';
        if (!entry.terminalEmitted) {
          entry.terminalEmitted = true;
          emitApprovalNoteStatus(entry, stage, { error: danglingMsg, code });
        }
        settleEntryAcceptance(
          entry,
          permissionDecisionReceipt(
            { requestId: entry.requestId, sessionId: deps.sessionKey, provider: PROVIDER, status: receiptStatus },
            { decisionCommitted: true, noteStage: stage, noteId: entry.noteId, code, error: danglingMsg },
          ),
        );
      }

      if (isCancelled) {
        for (const entry of activeTrackingNotes) {
          if (entry.recordedInTranscript || entry.readByModel || entry.terminalEmitted) continue;
          entry.terminalEmitted = true;
          emitApprovalNoteStatus(entry, 'cancelled', { error: errMsg, code: 'TURN_CANCELLED' });
        }
      }
    },
  };
}

/** The tracker type `runViaAcp` drives; its state stays module-private. */
export type ApprovalNoteTracker = ReturnType<typeof createApprovalNoteTracker>;
