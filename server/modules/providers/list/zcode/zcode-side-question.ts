import { randomUUID } from 'node:crypto';

import { hasConnection, sessionsDb } from '@/modules/database/index.js';
import {
  markEphemeralNativeSession,
  unmarkEphemeralNativeSession,
} from '@/modules/providers/shared/sessions/ephemeral-native-sessions.js';
import type {
  AnyRecord,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import {
  SIDE_QUESTION_ANSWER_SEPARATOR,
  errorMessage,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

import { SESSION_LOST_METHOD, type SessionEventListener } from './zcode-codec.js';
import { forgetZCodeEngineTurn } from './zcode-engine-turns.js';
import type { ZCodeIdleSessions } from './zcode-idle-sessions.js';
import { readZCodeSessionEvent } from './zcode-live-event-normalizer.js';
import { buildZCodeSendModelParams } from './zcode-models.provider.js';
import { protocolClient } from './zcode-protocol.client.js';
import { ZCodeSessionsProvider } from './zcode-sessions.provider.js';

/** Read-only built-in tools retained when resuming the side-question branch. */
const SIDE_QUESTION_TOOL_ALLOWLIST = ['Read', 'Glob', 'Grep'] as const;

/** Short read-only preamble prepended to the side-question prompt. */
const SIDE_QUESTION_PREAMBLE =
  'This is a read-only side question asked apart from the main conversation. '
  + 'Answer briefly using the conversation context and read-only file inspection if needed. '
  + 'Do not attempt to edit files, run commands, spawn agents, or continue the main task. '
  + 'Reply in the language the question was asked in.';

const ZCODE_COMMAND_CLIENT_ID = 'cloudcli';
const RESUME_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 10_000;
const PURGE_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;
const TURN_TIMEOUT_MS = 120_000;

/**
 * Active side-question refcount per parent engine session id, so directory
 * idle-release skips any workspace whose parent has an in-flight side question.
 */
const activeSideQuestionParents = new Map<string, number>();

function incrementParentRef(parentId: string): void {
  activeSideQuestionParents.set(parentId, (activeSideQuestionParents.get(parentId) ?? 0) + 1);
}

function decrementParentRef(parentId: string): void {
  const next = (activeSideQuestionParents.get(parentId) ?? 0) - 1;
  if (next > 0) {
    activeSideQuestionParents.set(parentId, next);
  } else {
    activeSideQuestionParents.delete(parentId);
  }
}

/**
 * Reports whether a ZCode parent engine session currently has one or more
 * in-flight side questions.
 *
 * Consumers: `zcode-runtime.provider.ts` (`idleSessions` busy predicate) and
 * `server/modules/providers/tests/zcode-side-question.test.ts`.
 */
export function hasActiveZCodeSideQuestionForParent(engineSessionId: string): boolean {
  return (activeSideQuestionParents.get(engineSessionId) ?? 0) > 0;
}

type ZCodeSideQuestionDeps = {
  sendRequest?: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeout?: number,
  ) => Promise<T>;
  addSessionListener?: (sessionId: string, listener: SessionEventListener) => void;
  removeSessionListener?: (sessionId: string, listener: SessionEventListener) => void;
  idleSessions?: Pick<ZCodeIdleSessions, 'beginOpen' | 'endOpen' | 'track' | 'touch'>;
  buildModelParams?: typeof buildZCodeSendModelParams;
  readSessionEffort?: (appSessionId: string) => string | null | undefined;
  cleanupEphemeralSession?: (nativeSessionId: string) => Promise<void>;
  markEphemeral?: typeof markEphemeralNativeSession;
  unmarkEphemeral?: typeof unmarkEphemeralNativeSession;
  forgetEngineTurn?: typeof forgetZCodeEngineTurn;
  turnTimeoutMs?: number;
};

function readDeltaText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  const record = readObjectRecord(value);
  return readOptionalString(record?.text)
    ?? readOptionalString(record?.content)
    ?? readOptionalString(record?.delta)
    ?? '';
}

function readEngineErrorText(payload: AnyRecord): string {
  const errorRecord = readObjectRecord(payload.error);
  return readOptionalString(errorRecord?.message)
    ?? readOptionalString(readObjectRecord(errorRecord?.data)?.message)
    ?? readOptionalString(payload.error)
    ?? readOptionalString(payload.message)
    ?? 'Unknown ZCode error';
}

function defaultReadSessionEffort(appSessionId: string): string | null {
  if (!appSessionId || !hasConnection()) {
    return null;
  }
  const row = sessionsDb.getSessionById(appSessionId);
  return readOptionalString(row?.effort) ?? null;
}

/**
 * Answers one `/btw` side question on a disposable, read-only ZCode
 * `selection_side_chat` branch over the shared app-server:
 * 1. `session/resume(parent)` + `v4/command createSelectionSideSession` (safe
 *    while the parent session has a running turn).
 * 2. `session/close(child)` + `session/resume(child, toolAllowlist, mcpServers: [])`
 *    + `session/setMode(child, 'build')` to strip mutating/subagent/MCP tools
 *    from the child's tool registry.
 * 3. `session/subscribe` + `v4/command sendText` to stream the answer.
 * 4. `session/close(child)` + `v4/storage/sessionData/purge` (falling back to
 *    `cleanupEphemeralSession`) to remove the disposable branch cleanly.
 *
 * Never rejects: every failure returns an `error` outcome as
 * `SideQuestionRuntime` requires.
 *
 * Consumers: `zcode-runtime.provider.ts` (`ZCodeRuntimeProvider.askSideQuestion`)
 * and `server/modules/providers/tests/zcode-side-question.test.ts`.
 */
export async function askZCodeSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  deps: ZCodeSideQuestionDeps = {},
): Promise<SideQuestionOutcome> {
  const parentId = request.providerSessionId?.trim();
  if (!parentId) {
    return {
      status: 'error',
      error: 'This ZCode session has no session to ask a side question on yet.',
      answer: '',
    };
  }
  if (request.signal.aborted) {
    return {
      status: 'error',
      error: 'The side question was aborted.',
      answer: '',
    };
  }

  const sendRequest = deps.sendRequest ?? protocolClient.sendRequest.bind(protocolClient);
  const addSessionListener = deps.addSessionListener ?? protocolClient.addSessionListener.bind(protocolClient);
  const removeSessionListener = deps.removeSessionListener ?? protocolClient.removeSessionListener.bind(protocolClient);
  const idleSessions = deps.idleSessions;
  const buildModelParams = deps.buildModelParams ?? buildZCodeSendModelParams;
  const readSessionEffort = deps.readSessionEffort ?? defaultReadSessionEffort;
  const cleanupEphemeralSession = deps.cleanupEphemeralSession
    ?? ((nativeSessionId: string) => new ZCodeSessionsProvider().cleanupEphemeralSession(nativeSessionId));
  const markEphemeral = deps.markEphemeral ?? markEphemeralNativeSession;
  const unmarkEphemeral = deps.unmarkEphemeral ?? unmarkEphemeralNativeSession;
  const forgetEngineTurn = deps.forgetEngineTurn ?? forgetZCodeEngineTurn;
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;

  let childId: string | null = null;
  let answer = '';
  let aborted = false;
  let stopSent = false;
  let sessionListener: SessionEventListener | null = null;
  let abortListener: (() => void) | null = null;
  let turnTimer: NodeJS.Timeout | null = null;

  const issueStop = async (sessionId: string): Promise<void> => {
    if (stopSent) return;
    stopSent = true;
    try {
      await sendRequest(
        'v4/command',
        {
          commandId: randomUUID(),
          clientId: ZCODE_COMMAND_CLIENT_ID,
          sessionId,
          type: 'stop',
          payload: {},
          issuedAt: Date.now(),
        },
        STOP_TIMEOUT_MS,
      );
    } catch {
      // Best effort: the turn may already have ended or the engine exited.
    }
  };

  incrementParentRef(parentId);
  try {
    // 1. Ensure the parent session is active in the shared engine and tracked
    //    so directory idle-release sees the active side-question guard.
    await idleSessions?.beginOpen();
    try {
      const resumedParent = await sendRequest<{ session?: { workspace?: { workspacePath?: string } } }>(
        'session/resume',
        { sessionId: parentId },
        RESUME_TIMEOUT_MS,
      );
      const directory = readOptionalString(resumedParent?.session?.workspace?.workspacePath)
        ?? readOptionalString(request.projectPath)
        ?? '';
      if (directory) {
        idleSessions?.track(parentId, directory, request.appSessionId);
      }
    } finally {
      idleSessions?.endOpen();
    }

    if (request.signal.aborted) {
      aborted = true;
      return { status: 'error', error: 'The side question was aborted.', answer };
    }

    // 2. Create a native selection_side_chat branch without sending firstInput
    //    yet so we can strip its toolset before prompting.
    const createAck = await sendRequest<AnyRecord>(
      'v4/command',
      {
        commandId: randomUUID(),
        clientId: ZCODE_COMMAND_CLIENT_ID,
        sessionId: parentId,
        type: 'createSelectionSideSession',
        payload: {},
        issuedAt: Date.now(),
      },
      COMMAND_TIMEOUT_MS,
    );
    const createStatus = readOptionalString(createAck?.status);
    const createdSessionId = readOptionalString(readObjectRecord(createAck?.result)?.sessionId);
    if (createStatus !== 'accepted' || !createdSessionId) {
      const reason = readOptionalString(createAck?.message)
        ?? readOptionalString(createAck?.reasonCode)
        ?? 'no session id returned';
      throw new Error(`ZCode createSelectionSideSession ${createStatus ?? 'unacknowledged'}: ${reason}`);
    }

    childId = createdSessionId;
    markEphemeral('zcode', childId);

    // 3. Unload the unrestricted auto-activated child runtime, then resume it
    //    with a strict read-only built-in allowlist, zero MCP servers, and
    //    `build` mode (leaving `interaction/requestPermission` to deny).
    await sendRequest('session/close', { sessionId: childId }, CLOSE_TIMEOUT_MS);
    await sendRequest(
      'session/resume',
      {
        sessionId: childId,
        toolAllowlist: [...SIDE_QUESTION_TOOL_ALLOWLIST],
        mcpServers: [],
        dynamicWorkflowEnabled: false,
        offPeakToolEnabled: false,
      },
      RESUME_TIMEOUT_MS,
    );
    await sendRequest('session/setMode', { sessionId: childId, mode: 'build' }, CLOSE_TIMEOUT_MS);

    if (request.signal.aborted) {
      aborted = true;
      return { status: 'error', error: 'The side question was aborted.', answer };
    }

    // 4. Resolve explicit model/effort if requested; let credential errors
    //    surface instead of silently falling back to an unintended model.
    const requestedModel = readOptionalString(request.model);
    let modelParams: ReturnType<typeof buildZCodeSendModelParams> = null;
    if (requestedModel) {
      const rawEffort = readOptionalString(readSessionEffort(request.appSessionId));
      const effort = rawEffort && rawEffort !== 'default' ? rawEffort : undefined;
      modelParams = buildModelParams(requestedModel, effort);
    }

    // 5. Register the session listener before subscribing and sending so no
    //    early streaming frames are missed.
    const activeChildId = childId;
    let sawToolSinceLastText = false;

    const turnDone = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleReject = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      turnTimer = setTimeout(() => {
        aborted = true;
        void issueStop(activeChildId);
        settleReject(new Error(`ZCode side question timed out after ${turnTimeoutMs}ms.`));
      }, turnTimeoutMs);
      turnTimer.unref?.();

      abortListener = () => {
        aborted = true;
        void issueStop(activeChildId);
        settleReject(new Error('The side question was aborted.'));
      };
      if (request.signal.aborted) {
        abortListener();
        return;
      }
      request.signal.addEventListener('abort', abortListener, { once: true });

      sessionListener = (notification) => {
        if (notification.method === SESSION_LOST_METHOD) {
          settleReject(new Error('ZCode process terminated unexpectedly during side question.'));
          return;
        }
        const event = readZCodeSessionEvent(notification.params ?? notification, activeChildId);
        if (!event) {
          return;
        }
        if (event.sessionId && event.sessionId !== activeChildId) {
          return;
        }

        const { type, payload } = event;
        if (type === 'model_streaming') {
          const kind = readOptionalString(payload.kind);
          if (kind === 'text_delta') {
            const delta = readDeltaText(payload.delta);
            if (!delta) return;
            if (
              sawToolSinceLastText
              && answer.length > 0
              && !/\s$/.test(answer)
              && !/^\s/.test(delta)
            ) {
              answer += SIDE_QUESTION_ANSWER_SEPARATOR;
              sink.delta(SIDE_QUESTION_ANSWER_SEPARATOR);
            }
            sawToolSinceLastText = false;
            answer += delta;
            sink.delta(delta);
            return;
          }
          if (kind === 'tool_call') {
            if (answer.length > 0) {
              sawToolSinceLastText = true;
            }
          }
          return;
        }

        if (type === 'tool_call_scheduled') {
          if (answer.length > 0) {
            sawToolSinceLastText = true;
          }
          return;
        }

        if (type === 'turn_complete' || type === 'model_complete') {
          if (readOptionalString(payload.resultType) === 'cancelled') {
            settleReject(new Error('ZCode side question was cancelled.'));
            return;
          }
          if (answer.length === 0) {
            const fallback = readOptionalString(payload.response);
            if (fallback) {
              answer = fallback;
              sink.delta(fallback);
            }
          }
          settleResolve();
          return;
        }

        if (type === 'turn_cancelled') {
          settleReject(new Error('ZCode side question was cancelled.'));
          return;
        }

        if (type === 'error' || type === 'fatal' || type === 'turn.failed') {
          settleReject(new Error(readEngineErrorText(payload)));
        }
      };

      addSessionListener(activeChildId, sessionListener);
    });
    // Prevent an unhandled rejection if subscribe/sendText fails before await.
    turnDone.catch(() => {});

    await sendRequest(
      'session/subscribe',
      { sessionId: activeChildId, deliveryKind: 'desktop-continuous' },
      CLOSE_TIMEOUT_MS,
    );

    const sendAck = await sendRequest<AnyRecord>(
      'v4/command',
      {
        commandId: randomUUID(),
        clientId: ZCODE_COMMAND_CLIENT_ID,
        sessionId: activeChildId,
        type: 'sendText',
        payload: {
          text: `${SIDE_QUESTION_PREAMBLE}\n\n${request.question}`,
          requestedDelivery: 'startNow',
          heldQueueDisposition: 'keepQueueAndSend',
          ...(modelParams ?? {}),
        },
        issuedAt: Date.now(),
      },
      COMMAND_TIMEOUT_MS,
    );
    const sendStatus = readOptionalString(sendAck?.status);
    if (sendStatus !== 'accepted') {
      const reason = readOptionalString(sendAck?.message)
        ?? readOptionalString(sendAck?.reasonCode)
        ?? 'no reason given';
      throw new Error(`ZCode sendText ${sendStatus ?? 'unacknowledged'}: ${reason}`);
    }

    await turnDone;

    if (request.signal.aborted) {
      aborted = true;
      return { status: 'error', error: 'The side question was aborted.', answer };
    }
    if (!answer.trim()) {
      return { status: 'error', error: 'ZCode returned no answer.', answer: '' };
    }
    return { status: 'done', answer };
  } catch (error) {
    if (request.signal.aborted) {
      aborted = true;
      return { status: 'error', error: 'The side question was aborted.', answer };
    }
    return { status: 'error', error: errorMessage(error), answer };
  } finally {
    if (turnTimer) {
      clearTimeout(turnTimer);
      turnTimer = null;
    }
    if (abortListener) {
      request.signal.removeEventListener('abort', abortListener);
      abortListener = null;
    }
    if (childId && sessionListener) {
      removeSessionListener(childId, sessionListener);
      sessionListener = null;
    }

    if (childId) {
      if (aborted && !stopSent) {
        await issueStop(childId);
      }
      try {
        await sendRequest('session/close', { sessionId: childId }, CLOSE_TIMEOUT_MS);
      } catch {
        // Best effort: the engine may already have released or exited.
      }
      forgetEngineTurn(childId);

      let cleaned = false;
      try {
        const purgeResult = await sendRequest<{ deleted?: Array<{ sessionId?: unknown }> }>(
          'v4/storage/sessionData/purge',
          { sessionIds: [childId], directories: [] },
          PURGE_TIMEOUT_MS,
        );
        cleaned = Array.isArray(purgeResult?.deleted)
          && purgeResult.deleted.some((entry) => entry?.sessionId === childId);
      } catch {
        cleaned = false;
      }

      if (!cleaned) {
        try {
          await cleanupEphemeralSession(childId);
          cleaned = true;
        } catch (cleanupError) {
          console.warn('[ZCodeSideQuestion] Failed to clean up disposable side session:', {
            childId,
            error: errorMessage(cleanupError),
          });
        }
      }

      if (cleaned) {
        unmarkEphemeral('zcode', childId);
      }
    }

    decrementParentRef(parentId);
    idleSessions?.touch(parentId);
  }
}
