/**
 * Antigravity Approval Notes Runtime Tests
 *
 * Exercises all four approval card actions (native Allow, native Deny,
 * Allow & Note, Deny & Note) plus edge cases (parallel sibling -32603,
 * post-commit prompt failure, duplicate resolution, and wire-contract
 * validation) against a realistic stub `agy acp` binary.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { enforceNormalizedMessageContract } from '@/shared/normalized-message-contract.js';
import type {
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

import {
  listAntigravityApprovalNoteStatuses,
  recordApprovalNoteStatus,
} from '../list/antigravity/antigravity-approval-note-history.js';
import { AntigravityRuntimeProvider, closeAntigravityAcpSessions } from '../list/antigravity/antigravity-runtime.provider.js';

process.env.CLOUDCLI_ANTIGRAVITY_ACP = '1';
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notes-home-'));
// os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = path.join(fakeHome, '.gemini', 'antigravity-cli');

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notes-stub-'));
const stubPath = path.join(stubDir, 'agy');
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notes-ws-'));
const logPath = path.join(stubDir, 'events.log');
process.env.CLOUDCLI_ANTIGRAVITY_PATH = stubPath;

const STUB_ACP = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const logPath = process.env.AGY_NOTES_LOG || '/dev/null';
const dataDir = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
const mode = process.env.AGY_NOTES_MODE || 'approve-handover';
const sessionId = process.env.AGY_NOTES_CONV_ID || 'conv-notes-1';

const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');

function appendTranscript(stepIndex, row) {
  const dir = path.join(dataDir, 'brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(
    path.join(dir, 'transcript.jsonl'),
    JSON.stringify({ step_index: stepIndex, created_at: new Date().toISOString(), ...row }) + '\\n',
  );
}

let buf = '';
let activePromptId = null;
let waitingPermission = false;
let step = 0;
let pendingNoteText = null;
let pendingNotePromptId = null;
let pendingPermCount = 1;

// '*-single-row' modes leave a repeated note text out of the transcript, so two
// identical notes on two approvals share one USER_INPUT row.
const dropRepeatNoteRow = mode.endsWith('single-row');
// 'parallel-deny*' modes open two sibling approvals at once and flush each note's
// USER_INPUT row only with the turn's response, 265ms after accepting the prompt.
// The host polls a freshly sent note at ~80ms and then every 150ms, so the earlier
// note's polls miss its own row until its turn has ended: the later identical
// note gets a poll in before it.
const parallelDeny = mode.startsWith('parallel-deny');
const noteRowTexts = new Set();

process.stdin.setEncoding('utf8');
process.stdout.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) handle(JSON.parse(line));
  }
});

function handle(frame) {
  if (frame.method === 'initialize') {
    send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
    return;
  }
  if (frame.method === 'session/new' || frame.method === 'session/load') {
    send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
        models: { currentModelId: 'gemini-4-hydrogen-low' },
      },
    });
    return;
  }
  if (frame.method === 'session/set_mode' || frame.method === 'session/set_model') {
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
    return;
  }
  if (frame.method === 'session/cancel') {
    log({ kind: 'session_cancel' });
    waitingPermission = false;
    const cancelId = pendingNotePromptId ?? activePromptId;
    activePromptId = null;
    pendingNotePromptId = null;
    pendingNoteText = null;
    if (cancelId !== null) {
      send({ jsonrpc: '2.0', id: cancelId, result: { stopReason: 'cancelled', usage: { totalTokens: 120 } } });
    }
    return;
  }
  if (frame.method === 'session/prompt') {
    const text = frame.params?.prompt?.[0]?.text ?? '';
    log({ kind: 'prompt', id: frame.id, text });

    if (waitingPermission) {
      send({
        jsonrpc: '2.0',
        id: frame.id,
        error: {
          code: -32603,
          message: "Can't add this prompt to session " + sessionId + ': the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again',
        },
      });
      return;
    }

    // Second prompt arriving mid-turn (handover during tool execution)
    if (activePromptId !== null) {
      if (mode === 'post-commit-fail') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32001, message: 'Injected ACP prompt error' } });
        return;
      }
      const prevId = activePromptId;
      activePromptId = frame.id;
      pendingNoteText = text;
      pendingNotePromptId = frame.id;
      // Mirror real agy 1.5.27: handover resolves P1 immediately with end_turn while tool keeps running.
      send({ jsonrpc: '2.0', id: prevId, result: { stopReason: 'end_turn', usage: { totalTokens: 100 } } });
      return;
    }

    // Second prompt after rejection (P1 already ended)
    if (step > 0) {
      if (mode === 'reject-fail') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32002, message: 'Injected reject note error' } });
        return;
      }
      const writeNoteRow = () => {
        if (dropRepeatNoteRow && noteRowTexts.has(text)) return;
        noteRowTexts.add(text);
        appendTranscript(step++, { type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + text + '\\n</USER_REQUEST>' });
      };
      if (!parallelDeny) writeNoteRow();
      setTimeout(() => {
        if (parallelDeny) writeNoteRow();
        appendTranscript(step++, { type: 'PLANNER_RESPONSE', status: 'DONE' });
        if (!parallelDeny) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Re-proposed based on note: ' + text } },
            },
          });
        }
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', usage: { totalTokens: 200 } } });
      }, parallelDeny ? 265 : 60);
      return;
    }

    // First prompt of turn: request tool permission
    activePromptId = frame.id;
    appendTranscript(step++, { type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + text + '\\n</USER_REQUEST>' });
    appendTranscript(step++, { type: 'PLANNER_RESPONSE', status: 'DONE' });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'echo probe', BypassSandbox: true }, status: 'in_progress' },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'echo probe', BypassSandbox: true }, status: 'pending' },
      },
    });
    waitingPermission = true;
    send({
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'echo probe', BypassSandbox: true }, status: 'pending' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    if (parallelDeny) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'call_2', name: 'run_command', args: { CommandLine: 'echo deny2', BypassSandbox: true }, status: 'in_progress' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_2', name: 'run_command', args: { CommandLine: 'echo deny2', BypassSandbox: true }, status: 'pending' },
        },
      });
      pendingPermCount = 2;
      send({
        jsonrpc: '2.0',
        id: 'perm-2',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'call_2', name: 'run_command', args: { CommandLine: 'echo deny2', BypassSandbox: true }, status: 'pending' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        },
      });
    }
    return;
  }

  // Permission reply from CloudCLI host
  if (frame.id === 'perm-1' || frame.id === 'perm-2') {
    waitingPermission = false;
    pendingPermCount -= 1;
    const outcome = frame.result?.outcome;
    log({ kind: 'perm_reply', id: frame.id, outcome });
    const callId = frame.id === 'perm-1' ? 'call_1' : 'call_2';
    const approved = outcome?.outcome === 'selected_once' && outcome?.optionId === 'allow';

    if (!approved) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'run_command', status: 'in_progress' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'run_command', status: 'failed', rawOutput: 'user denied permission' } } });
      appendTranscript(step++, { type: 'GENERIC', status: 'ERROR', content: 'user denied permission' });
      // A sibling approval is still parked on the host: the turn stays open.
      if (pendingPermCount > 0) return;
      const finishDeny = () => {
        const doneId = activePromptId;
        if (doneId === null) return;
        activePromptId = null;
        send({ jsonrpc: '2.0', id: doneId, result: { stopReason: 'end_turn', usage: { totalTokens: 110 } } });
      };
      if (mode === 'deny-slow-end') {
        setTimeout(finishDeny, 250);
      } else if (mode === 'deny-long-turn') {
        // The model keeps working past the host's 5s acceptance window.
        setTimeout(finishDeny, 5400);
      } else {
        finishDeny();
      }
      return;
    }

    if ((mode === 'parallel-32603' || mode === 'parallel-32603-single-row') && frame.id === 'perm-1') {
      // Tool 1 finishes fast and immediately opens perm-2 BEFORE the note arrives -> triggers -32603 retry queue.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { text: 'PAR_1_OK' } }] } } });
      appendTranscript(step++, { type: 'GENERIC', status: 'DONE', content: 'PAR_1_OK' });
      waitingPermission = true;
      pendingPermCount = 1;
      send({
        jsonrpc: '2.0',
        id: 'perm-2',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'call_2', name: 'run_command', args: { CommandLine: 'echo par2', BypassSandbox: true }, status: 'pending' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        },
      });
      return;
    }

    // Normal approved execution: emit in_progress, run 220ms, complete tool, flush note to transcript, emit reply!
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'run_command', status: 'in_progress' } } });
    setTimeout(() => {
      if (activePromptId === null && pendingNotePromptId === null) return;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'run_command', status: 'completed', content: [{ type: 'content', content: { text: 'TOOL_OK' } }] } } });
      appendTranscript(step++, { type: 'GENERIC', status: 'DONE', content: 'TOOL_OK' });

      if (mode === 'no-transcript-note') {
        // Emit agent text, a brand new tool call, and end_turn WITHOUT writing matching USER_INPUT to transcript.jsonl.
        setTimeout(() => {
          if (activePromptId === null && pendingNotePromptId === null) return;
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continuing without transcript match' } } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call_2', name: 'read_file', args: { Path: '/tmp/x' }, status: 'in_progress' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_2', name: 'read_file', status: 'completed' } } });
          const doneId = pendingNotePromptId ?? activePromptId;
          activePromptId = null;
          pendingNotePromptId = null;
          pendingNoteText = null;
          if (doneId !== null) {
            send({ jsonrpc: '2.0', id: doneId, result: { stopReason: 'end_turn', usage: { totalTokens: 250 } } });
          }
        }, 120);
        return;
      }

      if (mode === 'late-transcript-note') {
        // Emit early model output BEFORE USER_INPUT is flushed, then flush USER_INPUT + PLANNER_RESPONSE before end_turn.
        setTimeout(() => {
          if (activePromptId === null && pendingNotePromptId === null) return;
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Early chunk before transcript flush. ' } } } });
          setTimeout(() => {
            if (activePromptId === null && pendingNotePromptId === null) return;
            if (pendingNoteText) {
              appendTranscript(step++, { type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + pendingNoteText + '\\n</USER_REQUEST>' });
              appendTranscript(step++, { type: 'PLANNER_RESPONSE', status: 'DONE' });
            }
            setTimeout(() => {
              const doneId = pendingNotePromptId ?? activePromptId;
              activePromptId = null;
              pendingNotePromptId = null;
              pendingNoteText = null;
              if (doneId !== null) {
                send({ jsonrpc: '2.0', id: doneId, result: { stopReason: 'end_turn', usage: { totalTokens: 260 } } });
              }
            }, 80);
          }, 120);
        }, 60);
        return;
      }

      if (pendingNoteText) {
        noteRowTexts.add(pendingNoteText);
        appendTranscript(step++, { type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + pendingNoteText + '\\n</USER_REQUEST>' });
      }
      setTimeout(() => {
        if (activePromptId === null && pendingNotePromptId === null) return;
        appendTranscript(step++, { type: 'PLANNER_RESPONSE', status: 'DONE' });
        const reply = pendingNoteText ? 'Tool ran + saw note: ' + pendingNoteText : 'Tool ran (no note)';
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
        const doneId = pendingNotePromptId ?? activePromptId;
        activePromptId = null;
        pendingNotePromptId = null;
        pendingNoteText = null;
        if (doneId !== null) {
          send({ jsonrpc: '2.0', id: doneId, result: { stopReason: 'end_turn', usage: { totalTokens: 250 } } });
        }
      }, 220);
    }, 220);
  }
}
`;

fs.writeFileSync(stubPath, STUB_ACP, { mode: 0o755 });

function buildRuntimeHarness() {
  const runtime = new AntigravityRuntimeProvider();
  const frames: NormalizedMessage[] = [];
  const writer: ProviderRuntimeWriter = {
    send(raw) {
      const checked = enforceNormalizedMessageContract(raw);
      assert.equal(checked.ok, true, `wire contract rejected frame: ${!checked.ok ? checked.reason : ''}`);
      if (checked.ok) {
        assert.deepEqual(checked.strippedKeys, [], `undeclared keys stripped: ${checked.strippedKeys.join(',')}`);
        assert.deepEqual(checked.contractViolations, [], `row-identity violation: ${checked.contractViolations.join(';')}`);
        frames.push(checked.message);
      }
    },
  };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveTranscriptPath: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon-high' }),
    normalizeMessage: () => [],
    publishSessionEvent: () => undefined,
    createBridgeCredential: () => null,
    revokeBridgeCredential: () => undefined,
    registerEngineToolCall: () => undefined,
    isProviderInstalled: async () => true,
  };
  return { runtime, frames, writer, context };
}

async function waitForPending(runtime: AntigravityRuntimeProvider, sessionId: string, count = 1): Promise<Array<{ requestId: string }>> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const list = runtime.permissions.listPending(sessionId) as Array<{ requestId: string }>;
    if (list.length >= count) return list;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${count} pending permission(s)`);
}

function readLog(): Array<Record<string, unknown>> {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const SAME_NOTE_TEXT = '只执行这一步';

function noteStagesFor(frames: NormalizedMessage[], noteId: string | null | undefined): Array<string | undefined> {
  return frames
    .filter((f) => f.kind === 'approval_note_status' && f.approvalNote?.noteId === noteId)
    .map((f) => f.approvalNote?.stage);
}

function recordedStepFor(frames: NormalizedMessage[], noteId: string | null | undefined): number | null | undefined {
  return frames.find(
    (f) => f.kind === 'approval_note_status'
      && f.approvalNote?.noteId === noteId
      && f.approvalNote?.stage === 'recorded_in_session',
  )?.approvalNote?.transcriptStepIndex;
}

test.after(async () => {
  await closeAntigravityAcpSessions();
  fs.rmSync(fakeHome, { recursive: true, force: true });
  fs.rmSync(stubDir, { recursive: true, force: true });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

test('Allow & Note executes tool once, hands over note, confirms transcript step, and marks read_by_model', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'approve-handover';
  process.env.AGY_NOTES_CONV_ID = 'conv-approve-note';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-approve', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-approve');

  // Race two submissions at once: only one commits and sends the note!
  const [r1, r2] = await Promise.all([
    runtime.permissions.resolveWithReceipt(card.requestId, { allow: true, note: '不要继续执行第二步', requireNote: true }),
    runtime.permissions.resolveWithReceipt(card.requestId, { allow: true, note: '重复标签页说明', requireNote: true }),
  ]);

  assert.equal(r1?.ok, true);
  assert.equal(r1?.status, 'accepted');
  assert.equal(r1?.decisionCommitted, true);
  assert.equal(r1?.noteStage, 'accepted_by_engine');
  assert.equal(r1?.noteTiming, 'after_tool');
  assert.equal(r2?.ok, false);
  assert.equal(r2?.status, 'already_resolved');

  await runPromise;

  const events = readLog();
  assert.equal(events.filter((e) => e.kind === 'perm_reply').length, 1);
  assert.deepEqual(events.find((e) => e.kind === 'perm_reply')?.outcome, { outcome: 'selected_once', optionId: 'allow' });
  const prompts = events.filter((e) => e.kind === 'prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].text, '不要继续执行第二步');

  const noteStages = frames
    .filter((f) => f.kind === 'approval_note_status')
    .map((f) => f.approvalNote?.stage);
  assert.ok(noteStages.includes('accepted_by_engine'));
  assert.ok(noteStages.includes('recorded_in_session'));
  assert.ok(noteStages.includes('read_by_model'));
  assert.ok(noteStages.indexOf('recorded_in_session') < noteStages.indexOf('read_by_model'));

  // Live deterministic user row matches transcript step id.
  const userRow = frames.find((f) => f.kind === 'text' && f.role === 'user');
  assert.equal(userRow?.content, '不要继续执行第二步');
  assert.equal(userRow?.id, 'msg_conv-approve-note_3');

  const replyText = frames.filter((f) => f.kind === 'stream_delta').map((f) => f.content).join('');
  assert.match(replyText, /不要继续执行第二步/);
  assert.equal(runtime.permissions.listApprovalNoteStatuses('app-approve').at(-1)?.stage, 'read_by_model');
  await closeAntigravityAcpSessions();
});

test('Deny & Note cancels tool call and delivers note immediately in the same run', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'deny-note';
  process.env.AGY_NOTES_CONV_ID = 'conv-deny-note';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-deny', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-deny');

  const receipt = await runtime.permissions.resolveWithReceipt(card.requestId, {
    allow: false,
    note: '请改成只读 pwd 命令重新申请',
    requireNote: true,
  });
  assert.equal(receipt?.ok, true);
  assert.equal(receipt?.status, 'accepted');
  assert.equal(receipt?.decisionCommitted, true);
  assert.equal(receipt?.noteTiming, 'after_rejection');

  await runPromise;

  const events = readLog();
  assert.deepEqual(events.find((e) => e.kind === 'perm_reply')?.outcome, { outcome: 'cancel' });
  const prompts = events.filter((e) => e.kind === 'prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].text, '请改成只读 pwd 命令重新申请');

  const replyText = frames.filter((f) => f.kind === 'stream_delta').map((f) => f.content).join('');
  assert.match(replyText, /Re-proposed based on note: 请改成只读 pwd 命令重新申请/);
  assert.equal(runtime.permissions.listApprovalNoteStatuses('app-deny').at(-1)?.stage, 'read_by_model');
  await closeAntigravityAcpSessions();
});

test('parallel sibling permission (-32603) queues note and delivers once sibling card resolves', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'parallel-32603';
  process.env.AGY_NOTES_CONV_ID = 'conv-par-32603';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run parallel', { sessionId: 'app-par', cwd: workspaceDir }, writer, context);
  const [card1] = await waitForPending(runtime, 'app-par');

  const r1 = await runtime.permissions.resolveWithReceipt(card1.requestId, {
    allow: true,
    note: '并发审批后的补充说明',
    requireNote: true,
  });
  assert.equal(r1?.ok, true);
  assert.equal(r1?.status, 'queued_after_cards');
  assert.equal(r1?.noteStage, 'queued_after_cards');

  const [card2] = await waitForPending(runtime, 'app-par');
  runtime.permissions.resolve(card2.requestId, { allow: true });

  await runPromise;

  const noteStages = frames
    .filter((f) => f.kind === 'approval_note_status')
    .map((f) => f.approvalNote?.stage);
  assert.ok(noteStages.includes('queued_after_cards'));
  assert.ok(noteStages.includes('accepted_by_engine'));
  assert.ok(noteStages.includes('recorded_in_session'));
  assert.ok(noteStages.includes('read_by_model'));
  assert.ok(noteStages.indexOf('recorded_in_session') < noteStages.indexOf('read_by_model'));
  await closeAntigravityAcpSessions();
});

test('read_by_model does not fire without transcript confirmation even after model output, new tool calls, and end_turn', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'no-transcript-note';
  process.env.AGY_NOTES_CONV_ID = 'conv-no-transcript-note';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-no-transcript', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-no-transcript');

  const receipt = await runtime.permissions.resolveWithReceipt(card.requestId, {
    allow: true,
    note: '这条说明未写入转录前不能误报已读',
    requireNote: true,
  });
  assert.equal(receipt?.ok, true);
  assert.equal(receipt?.noteStage, 'accepted_by_engine');

  await runPromise;

  const noteStages = frames
    .filter((f) => f.kind === 'approval_note_status')
    .map((f) => f.approvalNote?.stage);
  assert.deepEqual(noteStages, ['accepted_by_engine']);
  assert.equal(runtime.permissions.listApprovalNoteStatuses('app-no-transcript').at(-1)?.stage, 'accepted_by_engine');
  await closeAntigravityAcpSessions();
});

test('early model output before transcript flush does not emit read_by_model or suppress later recorded_in_session', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'late-transcript-note';
  process.env.AGY_NOTES_CONV_ID = 'conv-late-transcript-note';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-late-transcript', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-late-transcript');

  const receipt = await runtime.permissions.resolveWithReceipt(card.requestId, {
    allow: true,
    note: '晚到转录应先确认已写入再升级已读',
    requireNote: true,
  });
  assert.equal(receipt?.ok, true);
  assert.equal(receipt?.noteStage, 'accepted_by_engine');

  await runPromise;

  const noteStages = frames
    .filter((f) => f.kind === 'approval_note_status')
    .map((f) => f.approvalNote?.stage);
  assert.deepEqual(noteStages, ['accepted_by_engine', 'recorded_in_session', 'read_by_model']);
  assert.equal(runtime.permissions.listApprovalNoteStatuses('app-late-transcript').at(-1)?.stage, 'read_by_model');
  await closeAntigravityAcpSessions();
});

test('identical notes on two approvals share one transcript row: only the note that wrote it is recorded', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'parallel-32603-single-row';
  process.env.AGY_NOTES_CONV_ID = 'conv-same-note-single-row';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run parallel', { sessionId: 'app-same-note-single', cwd: workspaceDir }, writer, context);
  const [card1] = await waitForPending(runtime, 'app-same-note-single');
  const r1 = await runtime.permissions.resolveWithReceipt(card1.requestId, {
    allow: true,
    note: SAME_NOTE_TEXT,
    requireNote: true,
  });
  assert.equal(r1?.status, 'queued_after_cards');

  const [card2] = await waitForPending(runtime, 'app-same-note-single');
  const r2 = await runtime.permissions.resolveWithReceipt(card2.requestId, {
    allow: true,
    note: SAME_NOTE_TEXT,
    requireNote: true,
  });
  assert.equal(r2?.status, 'accepted');

  await runPromise;

  // Card 2's handover note reached the engine first and wrote the only transcript
  // row for this text; card 1's queued note went out afterwards and was left out.
  assert.deepEqual(noteStagesFor(frames, r2?.noteId), ['accepted_by_engine', 'recorded_in_session', 'read_by_model']);
  assert.deepEqual(noteStagesFor(frames, r1?.noteId), ['queued_after_cards', 'accepted_by_engine']);
  assert.equal(
    frames.filter((f) => f.kind === 'approval_note_status' && f.approvalNote?.stage === 'recorded_in_session').length,
    1,
  );
  assert.equal(
    frames.filter((f) => f.kind === 'text' && f.role === 'user' && f.content === SAME_NOTE_TEXT).length,
    1,
  );
  assert.equal(
    runtime.permissions.listApprovalNoteStatuses('app-same-note-single').find((s) => s.noteId === r1?.noteId)?.stage,
    'accepted_by_engine',
  );
  await closeAntigravityAcpSessions();
});

test('identical notes on two approvals each claim their own transcript row', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'parallel-32603';
  process.env.AGY_NOTES_CONV_ID = 'conv-same-note-two-rows';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run parallel', { sessionId: 'app-same-note-two-rows', cwd: workspaceDir }, writer, context);
  const [card1] = await waitForPending(runtime, 'app-same-note-two-rows');
  const r1 = await runtime.permissions.resolveWithReceipt(card1.requestId, {
    allow: true,
    note: SAME_NOTE_TEXT,
    requireNote: true,
  });
  const [card2] = await waitForPending(runtime, 'app-same-note-two-rows');
  const r2 = await runtime.permissions.resolveWithReceipt(card2.requestId, {
    allow: true,
    note: SAME_NOTE_TEXT,
    requireNote: true,
  });

  await runPromise;

  assert.deepEqual(noteStagesFor(frames, r1?.noteId), ['queued_after_cards', 'accepted_by_engine', 'recorded_in_session', 'read_by_model']);
  assert.deepEqual(noteStagesFor(frames, r2?.noteId), ['accepted_by_engine', 'recorded_in_session', 'read_by_model']);
  // Card 2's handover note reached the engine first, so it owns the earlier row.
  const firstRow = recordedStepFor(frames, r2?.noteId);
  const secondRow = recordedStepFor(frames, r1?.noteId);
  assert.equal(typeof firstRow, 'number');
  assert.equal(typeof secondRow, 'number');
  assert.ok((firstRow ?? -1) < (secondRow ?? -1), `expected distinct rows in dispatch order, got ${firstRow} and ${secondRow}`);
  const userRowIds = frames
    .filter((f) => f.kind === 'text' && f.role === 'user' && f.content === SAME_NOTE_TEXT)
    .map((f) => f.id);
  assert.equal(userRowIds.length, 2);
  assert.equal(new Set(userRowIds).size, 2, 'both notes render as their own user row');
  await closeAntigravityAcpSessions();
});

test("a later identical note does not claim the earlier note's row while that note is still unconfirmed", async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'parallel-deny-single-row';
  process.env.AGY_NOTES_CONV_ID = 'conv-deny-same-single';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run parallel deny', { sessionId: 'app-deny-same-single', cwd: workspaceDir }, writer, context);
  const [card1, card2] = await waitForPending(runtime, 'app-deny-same-single', 2);
  const [r1, r2] = await Promise.all([
    runtime.permissions.resolveWithReceipt(card1.requestId, { allow: false, note: SAME_NOTE_TEXT, requireNote: true }),
    runtime.permissions.resolveWithReceipt(card2.requestId, { allow: false, note: SAME_NOTE_TEXT, requireNote: true }),
  ]);

  await runPromise;

  assert.equal(r1?.status, 'accepted');
  assert.equal(r2?.status, 'accepted');
  assert.equal(readLog().filter((e) => e.kind === 'prompt' && e.text === SAME_NOTE_TEXT).length, 2);
  // Note 2 polled the single row before note 1's next poll found it. The row
  // belongs to the earlier note, so note 2 stays unconfirmed instead of taking it.
  assert.deepEqual(noteStagesFor(frames, r1?.noteId), ['accepted_by_engine', 'recorded_in_session', 'read_by_model']);
  assert.deepEqual(noteStagesFor(frames, r2?.noteId), ['accepted_by_engine']);
  assert.equal(
    runtime.permissions.listApprovalNoteStatuses('app-deny-same-single').find((s) => s.noteId === r2?.noteId)?.stage,
    'accepted_by_engine',
  );
  await closeAntigravityAcpSessions();
});

test('identical deny notes each claim their own row in dispatch order', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'parallel-deny';
  process.env.AGY_NOTES_CONV_ID = 'conv-deny-same-two-rows';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run parallel deny', { sessionId: 'app-deny-same-two-rows', cwd: workspaceDir }, writer, context);
  const [card1, card2] = await waitForPending(runtime, 'app-deny-same-two-rows', 2);
  const [r1, r2] = await Promise.all([
    runtime.permissions.resolveWithReceipt(card1.requestId, { allow: false, note: SAME_NOTE_TEXT, requireNote: true }),
    runtime.permissions.resolveWithReceipt(card2.requestId, { allow: false, note: SAME_NOTE_TEXT, requireNote: true }),
  ]);

  await runPromise;

  for (const receipt of [r1, r2]) {
    assert.deepEqual(noteStagesFor(frames, receipt?.noteId), ['accepted_by_engine', 'recorded_in_session', 'read_by_model']);
  }
  const firstRow = recordedStepFor(frames, r1?.noteId);
  const secondRow = recordedStepFor(frames, r2?.noteId);
  assert.equal(typeof firstRow, 'number');
  assert.equal(typeof secondRow, 'number');
  assert.ok((firstRow ?? -1) < (secondRow ?? -1), `expected distinct rows in dispatch order, got ${firstRow} and ${secondRow}`);
  await closeAntigravityAcpSessions();
});

test('a Deny & Note still waiting for the turn to end when the acceptance window closes is reported as queued and delivered afterwards', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'deny-long-turn';
  process.env.AGY_NOTES_CONV_ID = 'conv-deny-long-turn';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-deny-long-turn', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-deny-long-turn');
  const receipt = await runtime.permissions.resolveWithReceipt(card.requestId, {
    allow: false,
    note: '拒绝后模型继续干活超过回执等待窗口',
    requireNote: true,
  });

  // The receipt closes with the 5s acceptance window while the turn still runs:
  // the note has not been offered to the engine yet, so it cannot have failed.
  assert.equal(receipt?.ok, true);
  assert.equal(receipt?.status, 'queued_after_cards');
  assert.equal(receipt?.decisionCommitted, true);
  assert.equal(receipt?.noteStage, 'queued_after_cards');
  assert.equal(receipt?.noteTiming, 'after_rejection');

  await runPromise;

  // The turn ends later and the note goes out; no failure was ever reported.
  assert.deepEqual(
    noteStagesFor(frames, receipt?.noteId),
    ['queued_after_cards', 'accepted_by_engine', 'recorded_in_session', 'read_by_model'],
  );
  assert.equal(runtime.permissions.listApprovalNoteStatuses('app-deny-long-turn').at(-1)?.stage, 'read_by_model');
  await closeAntigravityAcpSessions();
});

test('stopping while a queued note waits on an unanswered sibling card preserves the first approval decision and emits cancelled live and on reconnect', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'parallel-32603';
  process.env.AGY_NOTES_CONV_ID = 'conv-par-stop';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run parallel', { sessionId: 'app-par-stop', cwd: workspaceDir }, writer, context);
  const [card1] = await waitForPending(runtime, 'app-par-stop');

  const r1 = await runtime.permissions.resolveWithReceipt(card1.requestId, {
    allow: true,
    note: '另一张审批卡未处理时点击停止',
    requireNote: true,
  });
  assert.equal(r1?.ok, true);
  assert.equal(r1?.status, 'queued_after_cards');
  assert.equal(r1?.decisionCommitted, true);
  assert.equal(r1?.noteStage, 'queued_after_cards');

  // Sibling card arrives and is intentionally left unanswered.
  await waitForPending(runtime, 'app-par-stop');
  const aborted = await runtime.abort('app-par-stop');
  assert.equal(aborted, true);

  await runPromise;

  // Original approval decision for card1 remains intact, and the queued note was never sent after Stop.
  const events = readLog();
  const card1Reply = events.find((e) => e.kind === 'perm_reply' && e.id === 'perm-1');
  assert.deepEqual(card1Reply?.outcome, { outcome: 'selected_once', optionId: 'allow' });
  const prompts = events.filter((e) => e.kind === 'prompt');
  assert.equal(prompts.length, 2, 'only initial prompt + rejected handover attempt should hit ACP; no post-stop dispatch');

  // Live frames receive queued_after_cards followed by terminal cancelled status.
  const noteFrames = frames
    .filter((f) => f.kind === 'approval_note_status')
    .map((f) => f.approvalNote);
  assert.deepEqual(noteFrames.map((n) => n?.stage), ['queued_after_cards', 'cancelled']);
  assert.equal(noteFrames.at(-1)?.code, 'TURN_CANCELLED');
  assert.equal(noteFrames.at(-1)?.noteText, '另一张审批卡未处理时点击停止');

  // Reconnect hydration (chat_subscribed.approvalNoteStatuses) also exposes terminal cancelled.
  const hydrated = runtime.permissions.listApprovalNoteStatuses('app-par-stop');
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0]?.stage, 'cancelled');
  assert.equal(hydrated[0]?.code, 'TURN_CANCELLED');
  await closeAntigravityAcpSessions();
});

test('stopping during a pending Deny & Note settles receipt and status as cancelled rather than failed', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'deny-slow-end';
  process.env.AGY_NOTES_CONV_ID = 'conv-deny-stop';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-deny-stop', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-deny-stop');

  const receiptPromise = runtime.permissions.resolveWithReceipt(card.requestId, {
    allow: false,
    note: '拒绝后未等发出就点停止',
    requireNote: true,
  });
  await new Promise((r) => setTimeout(r, 30));
  const aborted = await runtime.abort('app-deny-stop');
  assert.equal(aborted, true);

  const [receipt] = await Promise.all([receiptPromise, runPromise]);
  assert.equal(receipt?.ok, false);
  assert.equal(receipt?.status, 'cancelled');
  assert.equal(receipt?.decisionCommitted, true);
  assert.equal(receipt?.noteAccepted, false);
  assert.equal(receipt?.noteStage, 'cancelled');
  assert.equal(receipt?.code, 'TURN_CANCELLED');

  const noteFrames = frames
    .filter((f) => f.kind === 'approval_note_status')
    .map((f) => f.approvalNote);
  assert.deepEqual(noteFrames.map((n) => n?.stage), ['cancelled']);
  assert.equal(runtime.permissions.listApprovalNoteStatuses('app-deny-stop').at(-1)?.stage, 'cancelled');
  await closeAntigravityAcpSessions();
});

test('post-commit ACP prompt error surfaces failed status with preserved note text', async () => {
  fs.rmSync(logPath, { force: true });
  process.env.AGY_NOTES_LOG = logPath;
  process.env.AGY_NOTES_MODE = 'post-commit-fail';
  process.env.AGY_NOTES_CONV_ID = 'conv-fail-note';
  const { runtime, frames, writer, context } = buildRuntimeHarness();

  const runPromise = runtime.run('run echo probe', { sessionId: 'app-fail', cwd: workspaceDir }, writer, context);
  const [card] = await waitForPending(runtime, 'app-fail');

  const receipt = await runtime.permissions.resolveWithReceipt(card.requestId, {
    allow: true,
    note: '这条说明在提交后遇到引擎报错',
    requireNote: true,
  });
  assert.equal(receipt?.ok, false);
  assert.equal(receipt?.status, 'note_delivery_failed');
  assert.equal(receipt?.decisionCommitted, true);
  assert.equal(receipt?.noteAccepted, false);
  assert.match(receipt?.error ?? '', /Injected ACP prompt error/);

  await runPromise;

  const failedFrame = frames.find((f) => f.kind === 'approval_note_status' && f.approvalNote?.stage === 'failed');
  assert.equal(failedFrame?.approvalNote?.noteText, '这条说明在提交后遇到引擎报错');
  await closeAntigravityAcpSessions();
});

test('approval note status history evicts the oldest session beyond the instance cap', () => {
  const baseStatus = {
    requestId: 'req-history',
    provider: 'antigravity' as const,
    allow: true,
    stage: 'accepted_by_engine' as const,
    timing: 'after_tool' as const,
    noteText: '只执行这一步',
    timestamp: new Date().toISOString(),
  };
  // Fill past the per-instance cap so the first-recorded sessions are evicted.
  const sessionCount = 205;
  for (let i = 0; i < sessionCount; i += 1) {
    recordApprovalNoteStatus(`sess-history-${i}`, { ...baseStatus, sessionId: `sess-history-${i}`, noteId: `note-${i}` });
  }
  assert.equal(listAntigravityApprovalNoteStatuses('sess-history-0').length, 0, 'oldest session is evicted');
  assert.equal(listAntigravityApprovalNoteStatuses('sess-history-4').length, 0, 'eviction reaches past the newest 200');
  assert.equal(listAntigravityApprovalNoteStatuses('sess-history-5').length, 1, 'newest 200 sessions are kept');

  // The per-session cap still holds regardless of how many notes land there.
  for (let i = 0; i < 15; i += 1) {
    recordApprovalNoteStatus('sess-history-204', { ...baseStatus, sessionId: 'sess-history-204', noteId: `note-extra-${i}` });
  }
  assert.equal(listAntigravityApprovalNoteStatuses('sess-history-204').length, 10);
});
