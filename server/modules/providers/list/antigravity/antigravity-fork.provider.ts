import fs from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import type { IProviderFork } from '@/shared/interfaces.js';
import type { SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import { AppError, errorMessage, readObjectRecord } from '@/shared/utils.js';
import { markEphemeralNativeSession, removeShadowedEphemeralSession, unmarkEphemeralNativeSession } from '@/modules/providers/shared/sessions/ephemeral-native-sessions.js';

import { AntigravityAcpClient } from './antigravity-acp-client.js';
import { getAntigravityBrainRoots, getAntigravityConversationDbCandidates, getAntigravityDataRoot } from './antigravity-data-root.js';
import { tryResolveEnginePath } from './antigravity-engine-path.js';
import { AntigravitySessionsProvider } from './antigravity-sessions.provider.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';
import { forkHistoryPath, readCanonicalAntigravityTranscript } from './antigravity-transcript.provider.js';

async function collectExistingSessionIds(root: string): Promise<Set<string>> {
  const existing = new Set<string>();
  const dirs = [path.join(root, 'conversations'), ...getAntigravityBrainRoots()];
  for (const dir of dirs) {
    try {
      for (const entry of await fs.readdir(dir)) {
        existing.add(entry);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return existing;
}

async function withFork<T>(
  options: {
    source: string;
    cwd: string;
    anchor?: string;
    signal?: AbortSignal;
    disposable: boolean;
  },
  consume: (client: AntigravityAcpClient, sessionId: string) => Promise<T>,
): Promise<T> {
  const { source, cwd, anchor, signal, disposable } = options;
  signal?.throwIfAborted();
  if (anchor !== undefined && !/^step-(0|[1-9]\d*)$/.test(anchor)) throw new Error('Invalid Antigravity fork point');
  const enginePath = tryResolveEnginePath();
  if (!enginePath || !cwd || !source) throw new Error('Antigravity needs an installed CLI and an existing session');
  const existing = await collectExistingSessionIds(getAntigravityDataRoot());
  const client = new AntigravityAcpClient({
    enginePath, cwd, env: buildAntigravitySubprocessEnv(),
    args: disposable ? ['acp', '--sandbox', '--include-default-customizations=false'] : ['acp'],
  });
  let child: string | undefined;
  let committed = false;
  const abort = () => client.close();
  try {
    client.handleServerRequest('session/request_permission', () => ({ outcome: { outcome: 'cancel' } }));
    const init = readObjectRecord(await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }));
    if (!init?.agentCapabilities?.sessionCapabilities?.fork) throw new Error('Upgrade agy to enable session forks');
    if (anchor) {
      // Older versions silently ignore the extension and copy the entire conversation.
      const rawVersion = typeof init.agentInfo?.version === 'string' ? init.agentInfo.version.trim() : '';
      const version = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(rawVersion);
      if (!version || version[1] === '0' || (version[1] === '1' &&
        (+version[2] < 5 || (+version[2] === 5 && +version[3] < 28)))) {
        throw new Error('Message forks require agy 1.5.28 or later');
      }
    }
    signal?.throwIfAborted();
    // Let an in-flight fork settle even on cancellation so cleanup knows its id.
    const result = readObjectRecord(await client.request('session/fork', {
      cwd, mcpServers: [], sessionId: source,
      ...(anchor ? { _meta: { jetbrains: { air: { fork: { messageId: anchor } } } } } : {}),
    }, 60_000));
    const id = result?.sessionId;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
      || id === source || existing.has(id) || existing.has(`${id}.db`)) {
      throw new Error('Antigravity did not return a fresh fork id');
    }
    child = id;
    if (disposable) {
      markEphemeralNativeSession('antigravity', id);
      removeShadowedEphemeralSession('antigravity', id);
    }
    if (signal) {
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
    }
    const output = await consume(client, id);
    committed = true;
    return output;
  } finally {
    signal?.removeEventListener('abort', abort);
    client.close();
    await client.whenExit();
    if (child && (disposable || !committed)) {
      const removed = await new AntigravitySessionsProvider().cleanupSession(child);
      removeShadowedEphemeralSession('antigravity', child);
      if (disposable) {
        if (removed) {
          unmarkEphemeralNativeSession('antigravity', child);
        } else {
          console.warn('[Antigravity] Could not remove temporary question fork', child);
        }
      } else if (!removed) {
        console.warn('[Antigravity] Could not roll back failed fork session', child);
      }
    }
  }
}

/** Registered by AntigravityProvider for both sidebar and per-turn forks. */
export const antigravityFork: IProviderFork = {
  async forkSession({ providerSessionId, projectPath, upToAnchorId }) {
    try {
      return await withFork(
        { source: providerSessionId, cwd: projectPath, anchor: upToAnchorId, disposable: false },
        async (_, id) => {
          const db = new Database(getAntigravityConversationDbCandidates(id)[0], { readonly: true, fileMustExist: true });
          let last: unknown;
          try {
            last = db.prepare('SELECT MAX(idx) FROM steps').pluck().get();
          } finally {
            db.close();
          }
          const rows = await readCanonicalAntigravityTranscript(providerSessionId);
          const prefix = typeof last === 'number' && Number.isSafeInteger(last)
            ? rows.filter(({ entry }) => Number.isSafeInteger(entry.step_index) && entry.step_index <= last)
            : [];
          if (prefix.length > 0) {
            const jsonlPath = forkHistoryPath(id);
            await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
            await fs.writeFile(jsonlPath, `${prefix.map(({ entry }) => JSON.stringify(entry)).join('\n')}\n`,
              { flag: 'wx', mode: 0o600 });
          }
          return { providerSessionId: id, jsonlPath: '' };
        },
      );
    } catch (error) {
      throw new AppError(`Antigravity fork failed: ${errorMessage(error)}`, { code: 'FORK_FAILED', statusCode: 502 });
    }
  },
};

/** Runtime side questions run on a disposable ACP process, never the resident one. */
export async function askAntigravitySideQuestion(
  request: SideQuestionRequest, sink: SideQuestionSink,
): Promise<SideQuestionOutcome> {
  let answer = '';
  let toolCallBlocked = false;
  try {
    await withFork(
      {
        source: request.providerSessionId ?? '',
        cwd: request.projectPath ?? '',
        signal: request.signal,
        disposable: true,
      },
      async (client, sessionId) => {
        await client.request('session/set_mode', { sessionId, modeId: 'plan' });
        client.onNotification(({ method, params }) => {
          const frame = readObjectRecord(params);
          if (method !== 'session/update' || frame?.sessionId !== sessionId) return;
          const update = frame.update;
          if (update?.sessionUpdate === 'tool_call') {
            toolCallBlocked = true;
            client.close();
            return;
          }
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text'
            && typeof update.content.text === 'string') {
            answer += update.content.text;
            sink.delta(update.content.text);
          }
        });
        const result = readObjectRecord(await client.request('session/prompt', {
          sessionId, prompt: [{ type: 'text', text: 'Answer this side question briefly using conversation context only. '
            + 'Do not use tools, make changes or continue the main task.\n' + request.question }],
        }, 120_000));
        if (result?.stopReason !== 'end_turn' || !answer.trim()) throw new Error('Antigravity side question did not complete');
      },
    );
    return { status: 'done', answer };
  } catch (error) {
    const message = toolCallBlocked
      ? 'Antigravity side question attempted to invoke a tool'
      : errorMessage(error);
    return { status: 'error', error: message, answer };
  }
}
