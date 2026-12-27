/**
 * Antigravity ACP Runtime Tests
 *
 * Drives `AntigravityRuntimeProvider.run()` through the resident-ACP path
 * against a stub `agy acp` engine, covering the
 * turn lifecycle end to end: session identity rows, streamed updates, the
 * complete frame, abort-via-cancel, a mid-turn engine crash, and both user
 * interrupts — the permission card and the parked question card. HOME is
 * pointed at a fixture so the managed data directory stays inside the test.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PassThrough } from 'node:stream';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { getSessionReplyPreview } from '@/modules/notifications/index.js';
import type {
  NormalizedMessage,
  ProviderCumulativeTokenUsage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

import { AntigravityRuntimeProvider, closeAntigravityAcpSessions, readAntigravitySessionCatalog } from '../list/antigravity/antigravity-runtime.provider.js';

// os.homedir() reads HOME on POSIX and USERPROFILE on Windows: point both at
// the fixture, or the runtime pins settings and writes transcripts in the
// developer's real ~/.gemini.
const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-rt-home-'));
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;
process.env.DATABASE_PATH = path.join(fixtureHome, 'auth.db');

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-rt-'));
const stubPath = path.join(stubDir, 'agy');
const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-rt-ws-'));
const promptsLog = path.join(stubDir, 'prompts.log');
process.env.CLOUDCLI_ANTIGRAVITY_PATH = stubPath;

const STUB_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const promptsLog = process.env.AGY_ACP_PROMPTS_LOG || '/dev/null';
let buf = '';
process.stdin.setEncoding('utf8');
process.stdout.setEncoding('utf8');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let promptId = null;
let promptCount = 0;
let permissionRequestId = null;
let permissionAnswer = null;
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handle(JSON.parse(line));
  }
});
function handle(frame) {
  const mode = process.env.AGY_ACP_STUB_MODE;
  if (frame.method === 'initialize') {
    if (mode === 'acp-silent-init') {
      fs.appendFileSync(promptsLog, 'startup waiting\\n');
      return;
    }
    send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
    return;
  }
  if (frame.method === 'session/set_mode') {
    if (mode === 'acp-mode-error') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'mode refused' } });
    } else {
      send({ jsonrpc: '2.0', id: frame.id, result: {} });
    }
    return;
  }
  if (mode === 'acp-config-options' || mode?.startsWith('acp-config-guard-')) {
    const guard = mode.startsWith('acp-config-guard-');
    const beta = global.__model === 'beta';
    const cfg = () => [
      { id: 'model', type: 'select', currentValue: global.__model || 'alpha', options: [{value:'alpha'}, {value:'beta'}] },
      { id: 'thought_level', type: 'select', currentValue: global.__level || 'low', options: (guard || global.__model === 'beta' ? ['low', 'deep'] : ['low']).map(value => ({value})) },
    ];
    if (frame.method === 'session/new') {
      if (mode.includes('effort-only')) global.__model = 'beta';
      if (guard) {
        const gate = process.env.AGY_ACP_GUARD_PATH;
        const timer = setInterval(() => {
          if (!gate || !fs.existsSync(gate)) return;
          clearInterval(timer);
          if (mode.includes('remove-model')) {
            send({jsonrpc:'2.0', method:'session/update', params:{sessionId:'acp-conf', update:{sessionUpdate:'config_option_update', configOptions:cfg().filter(row => row.id !== 'model')}}});
          } else {
            if (mode.endsWith('change-model')) global.__model = 'alpha';
            else global.__level = global.__level === 'deep' ? 'low' : 'deep';
            send({jsonrpc:'2.0', method:'session/update', params:{sessionId:'acp-conf', update:{sessionUpdate:'config_option_update', configOptions:cfg()}}});
          }
        }, 5);
      }
      send({jsonrpc:'2.0', id:frame.id, result:{sessionId:'acp-conf', modes:{availableModes:[{id:'default'}]}, configOptions:cfg()}});
      return;
    }
    if (frame.method === 'session/set_config_option') {
      if (frame.params.configId === 'model') global.__model = frame.params.value;
      if (frame.params.configId === 'thought_level') {
        if (!beta || frame.params.value !== 'deep') {
          send({jsonrpc:'2.0', id:frame.id, error:{code:-32602,message:'out of order'}}); return;
        }
        global.__level = frame.params.value;
      }
      send({jsonrpc:'2.0', id:frame.id, result:{configOptions:cfg()}}); return;
    }
    if (frame.method === 'session/prompt') {
      if (guard) {
        fs.appendFileSync(promptsLog, JSON.stringify({ prompt: ++promptCount, text: frame.params.prompt?.[0]?.text }) + '\\n');
        finish(frame.id); return;
      }
      if (!beta || global.__level !== 'deep') {
        send({jsonrpc:'2.0', id:frame.id, error:{code:-32603,message:'wrong selection'}}); return;
      }
      finish(frame.id); return;
    }
  }
  if (frame.method === 'session/new' || frame.method === 'session/load') {
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'acp-conv-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }] }, models: { currentModelId: 'gemini-4-neon-high' } } });
    return;
  }
  if (frame.method === 'session/prompt') {
    promptCount += 1;
    const text = frame.params.prompt?.[0]?.text ?? '';
    fs.appendFileSync(promptsLog, JSON.stringify({ prompt: promptCount, text }) + '\\n');
    promptId = frame.id;
    if (mode === 'acp-exit') {
      setTimeout(() => process.exit(1), 150);
      return;
    }
    if (mode === 'acp-capture-flags') {
      const text = process.argv.includes('--dangerously-skip-permissions') ? 'bypass process' : 'approval process';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      finish(frame.id);
      return;
    }
    if (mode === 'acp-replay-then-live') {
      // A resumed session: replay the transcript tail first, then stream the
      // fresh reply whose first chunk (“已”) also occurs inside the tail.
      // The delay lets the runtime's tail read win the race deterministically.
      const replayTail = process.env.AGY_ACP_REPLAY_TAIL || '';
      setTimeout(() => {
        if (replayTail) {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'synthetic-replay-hidden-marker' } } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replayTail } } } });
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '把 zcode 和 opencode 一并对齐完成。' } } } });
        finish(frame.id);
      }, 250);
      return;
    }
    if (mode === 'acp-thinking' || mode === 'acp-thinking-cancel') {
      const thought = (text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } } } });
      thought('synthetic-hidden-marker-1');
      thought('synthetic-hidden-marker-2');
      if (mode === 'acp-thinking-cancel') return;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Visible reply' } } } });
      thought('synthetic-hidden-marker-3');
      finish(frame.id);
      thought('synthetic-hidden-marker-same-batch');
      setTimeout(() => thought('synthetic-hidden-marker-late'), 100);
      return;
    }
    if (mode === 'acp-cancel') return; // wait for session/cancel
    if (mode === 'acp-drain') {
      // The model yields end_turn while its spawned subagent is still out:
      // the run must drain instead of settling, and complete only after the
      // spawn call settles.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_spawn', name: 'invoke_subagent', args: { Prompt: 'review', Role: 'Reviewer' }, status: 'in_progress' } } });
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { totalTokens: 3 } } });
      promptId = null;
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_spawn', name: 'invoke_subagent', status: 'completed' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '评审已汇总。' } } } });
      }, 1500);
      return;
    }
    if (mode === 'acp-spawn') {
      // Probe-verified agy 1.5.25: a spawn completes milliseconds after it
      // starts and its update carries no agent id; the receipts reach the
      // transcript afterwards, and the prompt returns only once the agents
      // have reported. The test writes the transcript and says when to finish.
      // One call per role in AGY_ACP_SPAWN_ROLES, announced in that order.
      const roles = (process.env.AGY_ACP_SPAWN_ROLES ?? 'Reviewer').split('|');
      const spawnOf = (index) => ({ toolCallId: 'call_spawn_' + index, name: 'invoke_subagent', args: { Prompt: 'review the diff', Role: roles[index] }, kind: 'other', title: 'Run invoke_subagent' });
      roles.forEach((_, index) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', ...spawnOf(index), status: 'in_progress' } } }));
      setTimeout(() => {
        roles.forEach((_, index) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', ...spawnOf(index), status: 'completed' } } }));
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '评审进行中。' } } } });
        fs.writeFileSync(process.env.AGY_ACP_SPAWN_SENT, '');
        // AGY_ACP_END_TURN: the engine gives up on the agent (agy 1.5.25 ends
        // a subagent without a report when its command is refused) and ends
        // the turn at once.
        if (process.env.AGY_ACP_END_TURN === '1') {
          send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } } });
          promptId = null;
        }
      }, 11);
      const finishWhenReported = () => {
        if (!fs.existsSync(process.env.AGY_ACP_REPORTED)) { setTimeout(finishWhenReported, 50); return; }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '评审完成。' } } } });
        finish(frame.id);
      };
      setTimeout(finishWhenReported, 100);
      return;
    }
    if (mode === 'acp-async-command') {
      // Probe-verified agy behaviour: a command moved to the background by
      // WaitMsBeforeAsync keeps the prompt open and the stream silent until it
      // finishes, then the call completes and the turn ends.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_train', name: 'run_command', args: { CommandLine: 'python train.py', WaitMsBeforeAsync: 10000 }, status: 'in_progress' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'training started' } } } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_train', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'trained' } }] } } });
        finish(frame.id);
      }, 1200);
      return;
    }
    if (mode === 'acp-daemon') {
      // A backgrounded command is still running when the model yields
      // end_turn; the run must hold until the command completes.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_bg', name: 'run_command', args: { CommandLine: 'sleep 2 && echo done', IsDaemon: true, toolSummary: 'Run regression suites' }, status: 'in_progress' } } });
      // The reply prose right before end_turn: no tool frame follows it, so
      // only end_turn itself marks where the segment ends.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已启动回归，等待完成通知。' } } } });
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { totalTokens: 3 } } });
      promptId = null;
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_bg', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回归测试全部通过。' } } } });
      }, 1500);
      return;
    }
    if (mode === 'acp-prompt-error') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'conversation not found' } });
      promptId = null;
      return;
    }
    if (mode === 'acp-park-exit') {
      // Park on a question, then die while the client holds the run.
      const args = { questions: JSON.stringify([{ question: 'q?', options: ['a', 'b'], is_multi_select: false }]) };
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_ask', name: 'ask_question', args, status: 'in_progress' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', name: 'ask_question', args, status: 'pending' } } });
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { totalTokens: 1 } } });
      promptId = null;
      setTimeout(() => process.exit(2), 300);
      return;
    }
    if (mode === 'acp-question-deny' || mode === 'acp-early-answer') {
      if (promptCount === 1) {
        const args = { questions: JSON.stringify([{ question: 'q?', options: ['a', 'b'], is_multi_select: false }]) };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_ask', name: 'ask_question', args, status: 'in_progress' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', name: 'ask_question', args, status: 'pending' } } });
        const finishAsk = () => {
          send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', usage: { totalTokens: 1 } } });
          promptId = null;
        };
        if (mode === 'acp-early-answer') setTimeout(finishAsk, 400);
        else finishAsk();
      } else {
        // The synthetic no-answer prompt: the engine resumes on its own.
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，我自行判断继续。' } } } });
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { totalTokens: 2 } } });
      }
      return;
    }
    if (mode === 'acp-bg') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_bg', name: 'run_command', status: 'in_progress', args: { IsDaemon: true } } } });
      // Turn ends, then the engine announces a finished daemon command on its
      // own — the frames arrive with no run pump subscribed.
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } });
      promptId = null;
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_bg', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'BG-DONE-42' } }] } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台任务已完成（退出码 0），输出为：BG-DONE-42' } } } });
      }, 500);
      return;
    }
    if (mode === 'acp-permission') {
      if (promptCount === 1) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_write', name: 'write_file', args: { Path: 'x.txt' }, status: 'in_progress', kind: 'edit' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_write', name: 'write_file', status: 'pending' } } });
        permissionRequestId = 8001;
        permissionAnswer = null;
        send({ jsonrpc: '2.0', id: 8001, method: 'session/request_permission', params: { toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_write', name: 'write_file', args: { Path: 'x.txt' }, status: 'pending', kind: 'edit', title: 'File x.txt' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
        waitPermission(frame.id);
      } else {
        finish(frame.id);
      }
      return;
    }
    if (mode === 'acp-two-segments') {
      // Prose split by a tool step, the shape a tool-interleaved reply takes:
      // the terminal push should carry the last segment, the way the
      // text-row engines' push does.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段开场白。' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_seg', name: 'run_command', args: { CommandLine: 'echo hi' }, status: 'in_progress' } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_seg', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二段结论。' } } } });
      finish(frame.id);
      return;
    }
    if (mode === 'acp-question-coalesced') {
      // agy 1.6.0: a multi-question ask arrives as one tool_call frame
      // already in pending; no tool_call_update follows.
      if (promptCount === 1) {
        const args = { questions: JSON.stringify([{ question: '你希望使用哪种数据库？', options: ['PostgreSQL', 'SQLite'], is_multi_select: false }]) };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_ask', name: 'ask_question', args, status: 'pending', kind: 'other' } } });
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
        promptId = null;
      } else {
        const args = { questions: JSON.stringify([{ question: '你希望使用哪种数据库？', options: ['PostgreSQL', 'SQLite'], is_multi_select: false }]) };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', name: 'ask_question', args, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'PostgreSQL' } }] } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到，用 PostgreSQL。' } } } });
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 } } });
      }
      return;
    }
    if (mode === 'acp-question') {
      if (promptCount === 1) {
        const args = { questions: JSON.stringify([{ question: '你希望使用哪种数据库？', options: ['PostgreSQL', 'SQLite'], is_multi_select: false }]) };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_ask', name: 'ask_question', args, status: 'in_progress', kind: 'other' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', name: 'ask_question', args, status: 'pending' } } });
        // The engine parks: the turn ends with the ask pending.
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
        promptId = null;
      } else {
        // The answer prompt: the engine folds it into the parked ask.
        const args = { questions: JSON.stringify([{ question: '你希望使用哪种数据库？', options: ['PostgreSQL', 'SQLite'], is_multi_select: false }]) };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', name: 'ask_question', args, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'PostgreSQL' } }] } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到，用 PostgreSQL。' } } } });
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 } } });
      }
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'usage_update', used: 900, size: 1048576 } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call_9', name: 'run_command', args: { CommandLine: 'echo hi' }, status: 'in_progress' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_9', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] } } });
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } } });
    promptId = null;
    return;
  }
  if (frame.method === 'session/cancel' && promptId !== null) {
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
    if (mode === 'acp-thinking-cancel') send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'synthetic-hidden-marker-late' } } } });
    promptId = null;
  }
}
function waitPermission(promptFrameId) {
  // The permission reply arrives as a plain response frame to id 8001.
  const original = handle;
  // handle() is not re-entrant per frame; poll the pending answer via a hook:
  // the simplest deterministic wiring is to answer the prompt once the
  // response for 8001 lands, which the dispatcher below records.
  global.__resolvePermission = (answer) => {
    permissionAnswer = answer;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-conv-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_write', name: 'write_file', status: 'completed', content: [{ type: 'diff', path: 'x.txt', newText: 'written' }] } } });
    original({ id: promptFrameId, method: '__finish__', params: {} });
  };
}
function finish(frameId) {
  send({ jsonrpc: '2.0', id: frameId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } } });
  promptId = null;
}
process.on('SIGTERM', () => process.exit(0));
`;

// The stub script's dispatch: server->client responses (id without method)
// route into the permission answer hook.
const stubFinal = STUB_SCRIPT.replace(`function handle(frame) {
  const mode = process.env.AGY_ACP_STUB_MODE;`, `function handle(frame) {
  if (frame.id !== undefined && frame.method === undefined && frame.result !== undefined) {
    if (frame.id === 8001 && typeof global.__resolvePermission === 'function') {
      const hook = global.__resolvePermission;
      global.__resolvePermission = null;
      hook(frame.result);
    }
    return;
  }
  if (frame.method === '__finish__') {
    finish(frame.id);
    return;
  }
  const mode = process.env.AGY_ACP_STUB_MODE;`);
fs.writeFileSync(stubPath, stubFinal, { mode: 0o755 });

const published: Array<{ appSessionId: string; message: NormalizedMessage }> = [];
const context = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async () => undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'gemini-4-neon-high' }),
  normalizeMessage: () => [],
  isProviderInstalled: async () => true,
  publishSessionEvent: (appSessionId: string, message: NormalizedMessage) => {
    published.push({ appSessionId, message });
  },
} as unknown as ProviderRuntimeContext;

const createWriter = (): { messages: NormalizedMessage[]; writer: ProviderRuntimeWriter; thinkingProgress: Array<{ id: string; active: boolean }> } => {
  const messages: NormalizedMessage[] = [];
  const thinkingProgress: Array<{ id: string; active: boolean }> = [];
  const writer: ProviderRuntimeWriter = {
    sendThinkingProgress: (progress) => { thinkingProgress.push(progress); },
    userId: null,
    send: (data: unknown) => messages.push(data as NormalizedMessage),
    setSessionId: () => undefined,
  };
  return { messages, writer, thinkingProgress };
};

const runtime = new AntigravityRuntimeProvider();

test.before(async () => {
  await initializeDatabase();
});

// The resident engines hold the event loop open; reclaim them when the file's
// tests are done so the runner can exit.
test.after(async () => {
  await closeAntigravityAcpSessions();
  closeConnection();
});

const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test('an ACP turn streams updates and settles with a complete frame', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-turn';
  const { messages, writer } = createWriter();
  const result = await runtime.run('hello', { sessionId: 'sess-acp-1', cwd: workspaceDir }, writer, context);
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });

  const kinds = messages.map((message) => message.kind);
  assert.ok(kinds.includes('session_created'), 'session identity row is emitted');
  const created = messages.find((message) => message.kind === 'session_created');
  assert.equal(created?.newSessionId, 'acp-conv-1');
  assert.ok(kinds.includes('stream_delta'), 'text chunk streamed');
  assert.equal(kinds.filter((kind) => kind === 'stream_end').length, 1, 'text segment closed exactly once');
  assert.ok(kinds.includes('tool_use'), 'tool row rendered');
  assert.ok(kinds.includes('tool_result'), 'tool result rendered');
  assert.ok(kinds.includes('complete'), 'terminal frame present');

  const budget = messages.find((message) => message.kind === 'status' && message.text === 'token_budget');
  assert.ok(budget, 'context occupancy frame present');
  const complete = messages.find((message) => message.kind === 'complete');
  assert.equal(complete?.sessionId, 'acp-conv-1');
  assert.equal(complete?.tokens, 105, 'turn usage rides the complete frame');

  // A second turn on the same app session reuses the resident conversation
  // (no second session_created row).
  const second = await runtime.run('again', { sessionId: 'sess-acp-1', cwd: workspaceDir }, writer, context);
  assert.deepEqual(second, { sessionId: 'acp-conv-1', success: true });
  const createdRows = messages.filter((message) => message.kind === 'session_created');
  assert.equal(createdRows.length, 1, 'resident session is reused without re-announcing');
  assert.match(getSessionReplyPreview('sess-acp-1') ?? '', /working/);

  // Each turn emits two budget frames: the mid-turn `usage_update` and the
  // turn-end bill. The second turn's mid-turn frame must re-report the first
  // turn's settled bill — a fresh translator per run must not zero the halves
  // mid-turn again.
  const budgets = messages.filter((message) => message.kind === 'status' && message.text === 'token_budget');
  assert.equal(budgets.length, 4, 'one usage frame and one bill frame per turn');
  const firstMid = budgets[0].tokenBudget as {
    cumulative: ProviderCumulativeTokenUsage;
  };
  assert.deepEqual(firstMid.cumulative, { used: 900, inputTokens: 0, outputTokens: 0 }, 'no bill yet on the first turn');
  const secondMid = budgets[2].tokenBudget as {
    used: number;
    cumulative: ProviderCumulativeTokenUsage;
  };
  assert.equal(secondMid.used, 900);
  assert.deepEqual(secondMid.cumulative, { used: 105, inputTokens: 100, outputTokens: 5 });
});

test('live ACP thought progress is generic, separated from reply and terminated before late resident frames', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-thinking';
  const { messages, writer, thinkingProgress } = createWriter();
  const publishedBefore = published.length;
  const result = await runtime.run('think', { sessionId: 'sess-acp-thought', cwd: workspaceDir }, writer, context);
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  assert.equal(thinkingProgress.length, 4);
  const [first, firstEnd, second, secondEnd] = thinkingProgress;
  assert.deepEqual(firstEnd, { id: first.id, active: false });
  assert.deepEqual(secondEnd, { id: second.id, active: false });
  assert.equal(first.active, true);
  assert.equal(second.active, true);
  assert.notEqual(first.id, second.id);
  assert.equal(messages.filter((message) => message.kind === 'stream_delta').map((message) => message.content).join(''), 'Visible reply');
  assert.equal(messages.filter((message) => message.kind === 'thinking').length, 0);
  assert.doesNotMatch(JSON.stringify({ messages, thinkingProgress }), /synthetic-hidden-marker/);
  assert.equal(getSessionReplyPreview('sess-acp-thought'), 'Visible reply');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(thinkingProgress.length, 4);
  assert.doesNotMatch(JSON.stringify(published.slice(publishedBefore)), /synthetic-hidden-marker|antigravity_thinking/);
});

test('aborted thinking emits one matching end and cannot reopen from late ACP notifications', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-thinking-cancel';
  const first = createWriter();
  const second = createWriter();
  const firstRun = runtime.run('think one', { sessionId: 'sess-acp-thought-cancel-1', cwd: workspaceDir }, first.writer, context);
  const secondRun = runtime.run('think two', { sessionId: 'sess-acp-thought-cancel-2', cwd: workspaceDir }, second.writer, context);
  await waitFor(() => first.thinkingProgress.length === 1 && second.thinkingProgress.length === 1);
  assert.notEqual(first.thinkingProgress[0].id, second.thinkingProgress[0].id);
  await runtime.abort('sess-acp-thought-cancel-1');
  const firstResult = await firstRun;
  assert.deepEqual(firstResult, { sessionId: 'acp-conv-1', success: true, aborted: true });
  assert.deepEqual(first.thinkingProgress, [{ id: first.thinkingProgress[0].id, active: true }, { id: first.thinkingProgress[0].id, active: false }]);
  assert.equal(second.thinkingProgress.length, 1);
  await runtime.abort('sess-acp-thought-cancel-2');
  const secondResult = await secondRun;
  assert.deepEqual(secondResult, { sessionId: 'acp-conv-1', success: true, aborted: true });
  assert.deepEqual(second.thinkingProgress, [{ id: second.thinkingProgress[0].id, active: true }, { id: second.thinkingProgress[0].id, active: false }]);
  assert.doesNotMatch(JSON.stringify([first.messages, second.messages]), /synthetic-hidden-marker/);
});

test('abort cancels the in-flight turn over session/cancel', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-cancel';
  const { messages, writer } = createWriter();
  const runPromise = runtime.run('long task', { sessionId: 'sess-acp-cancel', cwd: workspaceDir }, writer, context);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const aborted = await runtime.abort('sess-acp-cancel');
  assert.equal(aborted, true, 'the resident session accepted the cancel');
  const result = await runPromise;
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true, aborted: true });
  const stopped = messages.filter((message) => message.kind === 'complete');
  assert.equal(stopped.length, 1, 'cancelled run still emits exactly one complete');
});

test('a mid-turn engine crash fails the run', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-exit';
  const { messages, writer } = createWriter();
  await assert.rejects(
    runtime.run('long task', { sessionId: 'sess-acp-exit', cwd: workspaceDir }, writer, context),
    /exited|failed|Error/,
  );
  assert.ok(messages.some((message) => message.kind === 'error'), 'failure surfaced as an error row');
  assert.ok(messages.some((message) => message.kind === 'complete'), 'run still settles with complete');
});

test('background-task completions published between turns reach the session channel', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-bg';
  const { messages, writer } = createWriter();
  const result = await runtime.run('start a daemon', { sessionId: 'sess-acp-bg', cwd: workspaceDir }, writer, context);
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });

  // The completion frames land after the run settled; whichever leg owns them
  // (the tail of the run's pump or the between-turns router), they must reach
  // the session channel.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const channelFrames = published.filter((entry) => entry.appSessionId === 'sess-acp-bg').map((entry) => entry.message);
  const allFrames = [...messages, ...channelFrames];
  assert.ok(
    allFrames.some((message) => message.kind === 'tool_result' && message.toolId === 'call_bg'),
    'daemon command completion rendered as its tool result',
  );
  assert.ok(
    allFrames.some((message) => message.kind === 'stream_delta' && String(message.content).includes('BG-DONE-42')),
    'the engine completion notice reached the timeline',
  );
  if (channelFrames.length > 0) {
    assert.ok(
      channelFrames.every((message) => message.sessionId === 'acp-conv-1'),
      'between-turns frames carry the engine conversation id',
    );
  }
});

test('end_turn with an outstanding spawn drains instead of settling early', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-drain';
  const { messages, writer } = createWriter();
  const startedAt = Date.now();
  const runPromise = runtime.run('review it', { sessionId: 'sess-acp-drain', cwd: workspaceDir }, writer, context);

  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(!messages.some((message) => message.kind === 'complete'), 'early end_turn must not settle while a spawn is outstanding');

  const result = await runPromise;
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  const drainedFor = Date.now() - startedAt;
  // The unbound spawn holds the run for its grace (three report polls) and
  // the summary grace after it: never shorter, and not a minute longer.
  assert.ok(drainedFor >= 7000, `run drained until the unbound spawn fell out of its grace (drained ${drainedFor}ms)`);
  assert.ok(drainedFor <= 30_000, `an unbound spawn does not hold the run past its grace (drained ${drainedFor}ms)`);
  assert.ok(messages.some((message) => message.kind === 'complete'), 'drained run still settles with complete');
  assert.ok(messages.some((message) => message.kind === 'stream_delta' && String(message.content).includes('评审已汇总')), 'post-end_turn frames streamed through the pump');
});

test('a backgrounded command shows on the strip and holds the run until it completes', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-daemon';
  const { messages, writer } = createWriter();
  const startedAt = Date.now();
  const runPromise = runtime.run('run the suites', { sessionId: 'sess-acp-strip', cwd: workspaceDir }, writer, context);

  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(!messages.some((message) => message.kind === 'complete'), 'early end_turn must not settle while a daemon command runs');
  const strips = messages.filter((message) => message.kind === 'status' && message.text === 'background_tasks');
  assert.ok(strips.length > 0, 'the strip broadcast went out');
  const running = strips[strips.length - 1].backgroundTasks as Array<{ toolName: string; description: string }>;
  assert.ok(running.some((task) => task.toolName === 'Bash' && task.description === 'Run regression suites'), 'daemon command shows as a Bash entry');
  // The drain can last many minutes; the reply streamed before end_turn must
  // be closed now, or the client keeps it as an open streaming row that no
  // history refresh reconciles and the transcript's copy renders beside it.
  const replyIndex = messages.findIndex((message) => message.kind === 'stream_delta' && String(message.content).includes('已启动回归'));
  assert.ok(replyIndex >= 0, 'the pre-end_turn reply streamed');
  assert.ok(messages.slice(replyIndex + 1).some((message) => message.kind === 'stream_end'), 'end_turn closed the reply segment during the drain');

  const result = await runPromise;
  assert.ok(Date.now() - startedAt >= 1500, 'the run drained until the command completed');
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });

  const settle = messages.find((message) => message.kind === 'task_status' && message.taskId === 'call_bg');
  assert.ok(settle, 'command completion settled its strip entry');
  const finalStrip = messages.filter((message) => message.kind === 'status' && message.text === 'background_tasks').slice(-1)[0];
  assert.deepEqual(finalStrip?.backgroundTasks, [], 'strip cleared after completion');
  assert.ok(messages.some((message) => message.kind === 'stream_delta' && String(message.content).includes('回归测试全部通过')), 'post-end_turn prose streamed');
  assert.match(getSessionReplyPreview('sess-acp-strip') ?? '', /回归测试全部通过/, 'the completion prose is what the stop push carries');
});

test('a multi-segment ACP reply leaves the last segment as the notification preview', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-two-segments';
  const { writer } = createWriter();

  // Accumulating every stream_delta would make the push open with the first
  // segment's preamble; the text-row engines' push carries the last segment,
  // and this runtime's must match.
  await runtime.run('hello', { sessionId: 'sess-acp-seg', cwd: workspaceDir }, writer, context);

  assert.equal(getSessionReplyPreview('sess-acp-seg'), '第二段结论。');
});

test('a prompt rejected by the engine fails the run instead of settling as success', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-prompt-error';
  const { messages, writer } = createWriter();
  await assert.rejects(
    runtime.run('hello', { sessionId: 'sess-acp-perr', cwd: workspaceDir }, writer, context),
    /conversation not found/,
  );
  assert.ok(messages.some((message) => message.kind === 'error'), 'failure surfaced as an error row');
  assert.ok(messages.some((message) => message.kind === 'complete'), 'run still settles');
  const complete = messages.find((message) => message.kind === 'complete');
  assert.equal(complete?.exitCode, 1);
});

test('an engine death while parked on a question fails the run instead of hanging', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-park-exit';
  const { messages, writer } = createWriter();
  const runPromise = runtime.run('start', { sessionId: 'sess-acp-parkexit', cwd: workspaceDir }, writer, context);
  await waitFor(() => (runtime.permissions?.listPending('sess-acp-parkexit') ?? []).length > 0);
  await assert.rejects(runPromise, /exited|Antigravity/, 'the parked run wakes on engine death');
  assert.ok(messages.some((message) => message.kind === 'complete'), 'run settles');
});

test('a pending permission card holds the watchdog past the idle timeout', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-permission';
  process.env.CLOUDCLI_ANTIGRAVITY_IDLE_TIMEOUT = '2s';
  try {
    const { messages, writer } = createWriter();
    const runPromise = runtime.run('write the file', { sessionId: 'sess-acp-wd', cwd: workspaceDir }, writer, context);
    await waitFor(() => (runtime.permissions?.listPending('sess-acp-wd') ?? []).length > 0);
    // Longer than the 2s idle timeout: a watchdog that ignored the pending
    // card would have killed the engine here.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(runtime.permissions?.listPending('sess-acp-wd').length, 1, 'card still answerable');
    runtime.permissions?.resolve((runtime.permissions?.listPending('sess-acp-wd')[0])?.requestId as string, { allow: true });
    const result = await runPromise;
    assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
    assert.ok(!messages.some((message) => message.kind === 'error' && String(message.content).includes('produced no output')), 'watchdog never fired');
  } finally {
    delete process.env.CLOUDCLI_ANTIGRAVITY_IDLE_TIMEOUT;
  }
});

test('a denied question lets the engine resume on its own judgment', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-question-deny';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const { messages, writer } = createWriter();
  const runPromise = runtime.run('start', { sessionId: 'sess-acp-deny', cwd: workspaceDir }, writer, context);
  await waitFor(() => (runtime.permissions?.listPending('sess-acp-deny') ?? []).length > 0);
  runtime.permissions?.resolve((runtime.permissions?.listPending('sess-acp-deny')[0])?.requestId as string, { allow: false });
  const result = await runPromise;
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  const prompts = (await fs.promises.readFile(promptsLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).slice(-2);
  assert.match(String(prompts[1].text), /did not provide answers/, 'the synthetic no-answer prompt reached the engine');
  assert.ok(messages.some((message) => message.kind === 'permission_cancelled'), 'denied card retracted');
});

test('a permission request parks on the card and the gateway answer continues the turn', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-permission';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const { messages, writer } = createWriter();
  const runPromise = runtime.run('write the file', { sessionId: 'sess-acp-perm', cwd: workspaceDir }, writer, context);

  await waitFor(() => messages.some((message) => message.kind === 'permission_request'));
  const card = messages.find((message) => message.kind === 'permission_request');
  assert.equal(card?.toolName, 'write_file');
  assert.ok(messages.some((message) => message.kind === 'tool_use' && message.toolId === 'call_write'), 'tool row anchors the card');

  const pending = runtime.permissions?.listPending('sess-acp-perm') ?? [];
  assert.equal(pending.length, 1, 'the card replays through the gateway');
  assert.equal(pending[0].requestId, card?.requestId);

  runtime.permissions?.resolve(card?.requestId as string, { allow: true });

  const result = await runPromise;
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  assert.ok(messages.some((message) => message.kind === 'permission_cancelled'), 'card retracted on settle');
  assert.ok(messages.some((message) => message.kind === 'tool_result' && message.toolId === 'call_write'), 'approved tool completed');
  assert.equal(runtime.permissions?.listPending('sess-acp-perm').length, 0);
});

test('a single pending ask_question tool_call frame still parks the run', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-question-coalesced';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const { messages, writer } = createWriter();
  const runPromise = runtime.run('start', { sessionId: 'sess-acp-ask-coalesced', cwd: workspaceDir }, writer, context);

  await waitFor(() => (runtime.permissions?.listPending('sess-acp-ask-coalesced') ?? []).length > 0);
  assert.ok(!messages.some((message) => message.kind === 'complete'), 'the run parks on the card instead of settling');
  const pending = runtime.permissions?.listPending('sess-acp-ask-coalesced')[0];
  assert.equal(pending?.toolName, 'AskUserQuestion');
  assert.ok((pending?.input as { questions?: unknown[] })?.questions?.length === 1, 'the card carries the parsed questions');

  runtime.permissions?.resolve(pending?.requestId as string, {
    allow: true,
    updatedInput: { answers: { '你希望使用哪种数据库？': 'PostgreSQL' } },
  });
  const result = await runPromise;
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  assert.ok(messages.some((message) => message.kind === 'tool_result' && message.toolId === 'call_ask'), 'ask completed after the answer');
});

test('a parked question answers through the card and continues on the same run', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-question';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const { messages, writer } = createWriter();
  const runPromise = runtime.run('start', { sessionId: 'sess-acp-ask', cwd: workspaceDir }, writer, context);

  // The engine parks: the card appears while the run holds.
  await waitFor(() => (runtime.permissions?.listPending('sess-acp-ask') ?? []).length > 0);
  const pending = runtime.permissions?.listPending('sess-acp-ask')[0];
  assert.equal(pending?.toolName, 'AskUserQuestion');
  assert.ok(messages.some((message) => message.kind === 'permission_request' && message.toolName === 'AskUserQuestion'));

  // The run is parked: no complete yet.
  assert.ok(!messages.some((message) => message.kind === 'complete'), 'parked run has not settled');

  runtime.permissions?.resolve(pending?.requestId as string, {
    allow: true,
    updatedInput: { answers: { '你希望使用哪种数据库？': 'PostgreSQL' } },
  });

  const result = await runPromise;
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  assert.ok(messages.some((message) => message.kind === 'permission_cancelled'), 'question card retracted');
  assert.ok(messages.some((message) => message.kind === 'stream_delta'), 'answer turn streamed on the same run (chunk frames arrive as stream deltas)');
  assert.ok(messages.some((message) => message.kind === 'tool_result' && message.toolId === 'call_ask'), 'ask completed after the answer');
  const askResult = messages.find((message) => message.kind === 'tool_result' && message.toolId === 'call_ask');
  assert.match(String(askResult?.content), /User has answered your questions:/, 'the live card folds the picked answers from this acknowledgement');
  assert.match(String(askResult?.content), /A: PostgreSQL/);

  // The log is shared across this file's tests; the question run's own turns
  // are its last two entries.
  const prompts = (await fs.promises.readFile(promptsLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).slice(-2);
  assert.equal(prompts.length, 2, 'the answer travelled as the second prompt');
  assert.equal(prompts[0].text, 'start');
  assert.match(String(prompts[1].text), /PostgreSQL/);
  assert.match(String(prompts[1].text), /User has answered your questions:/);
  assert.equal(runtime.permissions?.listPending('sess-acp-ask').length, 0);
});

test('a permission-mode rejection fails the turn before sending a prompt', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-mode-error';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const { writer } = createWriter();
  await assert.rejects(runtime.run('must not be sent', {
    sessionId: 'sess-acp-mode-refused', cwd: workspaceDir, permissionMode: 'acceptEdits',
  }, writer, context), /mode refused/);
  assert.doesNotMatch(fs.readFileSync(promptsLog, 'utf8'), /must not be sent/);
});

test('an answer sent before end_turn still becomes the next prompt', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-early-answer';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const { writer } = createWriter();
  const sessionId = 'sess-acp-early-answer';
  const run = runtime.run('ask early', { sessionId, cwd: workspaceDir }, writer, context);
  await waitFor(() => runtime.permissions.listPending(sessionId).length === 1);
  const [card] = runtime.permissions.listPending(sessionId);
  runtime.permissions.resolve(card.requestId, { allow: true, message: 'early-answer-42' });
  await run;
  assert.match(fs.readFileSync(promptsLog, 'utf8'), /early-answer-42/);
});

test('a background command holds its run draining, and a permissions switch is refused while it runs', async () => {
  await closeAntigravityAcpSessions();
  process.env.CLOUDCLI_ANTIGRAVITY_ACP_IDLE_MINUTES = '0.002';
  process.env.AGY_ACP_STUB_MODE = 'acp-bg';
  const sessionId = 'sess-acp-bg-recycle';
  const { messages, writer } = createWriter();
  try {
    // The drain keeps this run busy until the daemon command completes.
    const runPromise = runtime.run('start a long daemon', { sessionId, cwd: workspaceDir }, writer, context);
    await waitFor(() => messages.some((message) => message.kind === 'tool_result' && message.toolId === 'call_bg'));
    // While the daemon command runs, a permissions switch cannot start.
    await assert.rejects(runtime.run('switch now', {
      sessionId, cwd: workspaceDir, permissionMode: 'bypassPermissions',
    }, writer, context), /busy with another turn/);
    const result = await runPromise;
    assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  } finally {
    delete process.env.CLOUDCLI_ANTIGRAVITY_IDLE_MINUTES;
    await closeAntigravityAcpSessions();
  }
});

test('an explicit review mode takes precedence over stale skip-permissions settings', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-capture-flags';
  const { messages, writer } = createWriter();
  await runtime.run('review this turn', {
    sessionId: 'sess-acp-explicit-review',
    cwd: workspaceDir,
    permissionMode: 'default',
    skipPermissions: true,
    toolsSettings: { skipPermissions: true },
  }, writer, context);
  assert.ok(messages.some((message) => message.kind === 'stream_delta' && message.content === 'approval process'));
});

test('aborting during initialize settles as an aborted turn', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-silent-init';
  process.env.AGY_ACP_PROMPTS_LOG = promptsLog;
  const sessionId = 'sess-acp-abort-during-init';
  const { messages, writer } = createWriter();
  const run = runtime.run('abort before prompt', { sessionId, cwd: workspaceDir }, writer, context);
  await waitFor(() => fs.existsSync(promptsLog) && fs.readFileSync(promptsLog, 'utf8').includes('startup waiting'));
  assert.equal(await runtime.abort(sessionId), true);
  assert.deepEqual(await run, { sessionId, success: true, aborted: true });
  assert.equal(messages.filter((message) => message.kind === 'complete' && message.aborted).length, 1);
});

test('the prompt watchdog reports the silence that caused termination', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-cancel';
  const { writer } = createWriter();
  await assert.rejects(runtime.run('engine stays silent', {
    sessionId: 'sess-acp-silent-prompt', cwd: workspaceDir, idleTimeout: '150ms',
  }, writer, context), /produced no output for 150ms/);
});

test('a silent wait on an unfinished tool call is not a wedge', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-async-command';
  const { messages, writer } = createWriter();
  // The command outlasts the idle timeout several times over.
  const result = await runtime.run('train the model', {
    sessionId: 'sess-acp-async-command', cwd: workspaceDir, idleTimeout: '200ms',
  }, writer, context);
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  assert.ok(!messages.some((message) => message.kind === 'error'), 'watchdog never fired');
  assert.ok(messages.some((message) => message.kind === 'tool_result' && message.content === 'trained'));
  assert.equal(messages.filter((message) => message.kind === 'complete').length, 1);
});

test('a turn can be aborted while its model catalog is loading', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-turn';
  const { messages, writer } = createWriter();
  const sessionId = 'sess-acp-abort-catalog';
  let loading = false;
  let unblock = () => {};
  const run = runtime.run('must wait for catalog', { sessionId, cwd: workspaceDir, model: 'test-model' }, writer, {
    ...context,
    getProviderModels: () => new Promise((resolve) => {
      unblock = () => resolve({ OPTIONS: [], DEFAULT: 'test-model' });
      loading = true;
    }),
  });
  try {
    await waitFor(() => loading);
    assert.equal(await runtime.abort(sessionId), true);
    assert.deepEqual(await run, { sessionId: 'acp-conv-1', success: true, aborted: true });
    assert.ok(!messages.some((message) => message.kind === 'stream_delta'));
  } finally {
    unblock();
  }
});

test('consumeReplayChunk consumes the tail with a cursor', async () => {
  const { consumeReplayChunk } = await import('../list/antigravity/antigravity-runtime.provider.js');
  const tail = '已完成全部 9 组 Godot 无头测试与核心变更静态排查，正在汇总并行的评审结果。\n标准评审已返回，正等待最后一份独立产品评审结果。';

  // A chunk that continues the tail at the cursor is replay, and it advances
  // the cursor; the fragment that follows the consumed text can never be
  // replay again — even when it occurs elsewhere in the tail. That is the
  // incident shape: a resumed run swallowed the fresh reply's first chunk
  // (“已”) because a global substring match found it inside the tail.
  const first = consumeReplayChunk(tail, 0, tail.slice(0, 10));
  assert.deepEqual(first, { verdict: 'replay', nextCursor: 10 }, 'continuing chunk is replay at the cursor');
  const tailEndChunk = tail.slice(-6);
  const atEnd = consumeReplayChunk(tail, tail.length, tailEndChunk);
  assert.equal(atEnd.verdict, 'live', 'past the tail end everything is fresh output');
  const midTailHit = consumeReplayChunk(tail, tail.length, '已');
  assert.equal(midTailHit.verdict, 'live', 'a short fresh chunk quoted mid-tail is live, not replay');
  const midCursorHit = consumeReplayChunk(tail, 12, tail.slice(0, 4));
  assert.equal(midCursorHit.verdict, 'live', 'a chunk quoting the tail head from a later cursor is live');

  // Whitespace cannot be classified: it holds as replay without advancing.
  const held = consumeReplayChunk(tail, 10, '   ');
  assert.deepEqual(held, { verdict: 'replay', nextCursor: 10 }, 'whitespace holds the guard');

  // No tail (the tail read failed): nothing can be proven replay.
  assert.equal(consumeReplayChunk(null, 0, '任何文本').verdict, 'live', 'no tail means nothing is replay');

  // History cleaning shifts boundaries by whitespace: a chunk found within
  // the skip window ahead of the cursor is still replay.
  const drifted = consumeReplayChunk(tail, 8, tail.slice(16, 30));
  assert.equal(drifted.verdict, 'replay', 'a hit inside the skip window is replay with drift');
  if (drifted.verdict === 'replay') {
    assert.equal(drifted.nextCursor, 30, 'the cursor jumps to the hit end');
  }
  const longTail = Array.from({ length: 30 }, (_, i) => `第${i}段回放文本内容。`).join('');
  const beyondWindow = consumeReplayChunk(longTail, 0, longTail.slice(220, 250));
  assert.equal(beyondWindow.verdict, 'live', 'a hit beyond the skip window is live');

  // The engine repeats already-delivered boundary text: when the duplicated
  // tail ending sits behind the cursor, only the tail-end overlap can prove
  // it replay, and it consumes to the tail's end.
  const overlap = consumeReplayChunk(tail, tail.length - 2, tail.slice(-4));
  assert.equal(overlap.verdict, 'replay', 'a chunk duplicating the tail ending is replay');
  if (overlap.verdict === 'replay') {
    assert.equal(overlap.nextCursor, tail.length, 'the overlap consumes to the tail end');
  }
});

test('classifyBufferedReplay aligns the buffered stretch against the tail', async () => {
  const { classifyBufferedReplay } = await import('../list/antigravity/antigravity-runtime.provider.js');
  const tail = '已完成全部 9 组 Godot 无头测试与核心变更静态排查，正在汇总并行的评审结果。\n标准评审已返回，正等待最后一份独立产品评审结果。';

  // The common path: the tail read lands after the replay streamed past, so
  // the buffer ends exactly where the tail does — all of it is replay. The
  // alignment runs on the longest suffix both texts share, so a long replay
  // ahead of a short tail still lines up.
  const exact = classifyBufferedReplay(tail, `x`.repeat(500) + tail);
  assert.deepEqual(exact, { verdict: 'replay', nextCursor: tail.length }, 'a buffer ending at the tail end is all replay');

  // A buffer whose ending sits mid-tail means the replay stopped partway;
  // later chunks must keep consuming from the match end.
  const midTail = classifyBufferedReplay(tail, tail.slice(20, 60));
  if (midTail.verdict === 'replay') {
    assert.equal(midTail.nextCursor, 60, 'a mid-tail ending hands the cursor to the match end');
  } else {
    assert.fail('a mid-tail quoted buffer is replay');
  }

  // A buffer that already carries fresh output aligns with nothing.
  assert.equal(
    classifyBufferedReplay(tail, `${tail}已把全新回复写出。`).verdict,
    'live',
    'a buffer ending with fresh text is live',
  );

  // No tail (the tail read failed): the buffer cannot be proven replay.
  assert.equal(classifyBufferedReplay(null, tail).verdict, 'live', 'no tail means the buffer is live');
  // Whitespace holds the guard without consuming.
  assert.deepEqual(classifyBufferedReplay(tail, '  '), { verdict: 'replay', nextCursor: 0 }, 'whitespace holds');
});

test('a resumed turn keeps the fresh reply intact while swallowing the replay', async () => {
  // The 2026-11-26 incident, reproduced end to end: the resumed replay ends
  // at the tail's end, then the model's real reply opens with “已” — a
  // character the tail also contains. The cursor-based guard must deliver it.
  const tail = '上一轮回复：已有 24 条有效软链，标准评审已返回。';
  const agyRoot = path.join(process.env.HOME!, '.gemini', 'antigravity-cli');
  // A resumed load is only attempted for conversations the data root knows.
  fs.mkdirSync(path.join(agyRoot, 'conversations', 'acp-conv-1'), { recursive: true });
  const logsDir = path.join(agyRoot, 'brain', 'acp-conv-1', '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), `${JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-26T01:00:00Z',
    content: tail,
  })}\n`);
  process.env.AGY_ACP_STUB_MODE = 'acp-replay-then-live';
  process.env.AGY_ACP_REPLAY_TAIL = tail;
  const resumedContext = {
    ...context,
    resolveProviderSessionId: (sessionId: string) => (sessionId === 'sess-acp-replay' ? 'acp-conv-1' : null),
  } as unknown as ProviderRuntimeContext;
  const { messages, writer, thinkingProgress } = createWriter();
  const result = await runtime.run('继续', { sessionId: 'sess-acp-replay', cwd: workspaceDir }, writer, resumedContext);
  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });

  const streamed = messages
    .filter((message) => message.kind === 'stream_delta')
    .map((message) => String(message.content ?? ''))
    .join('');
  assert.ok(!streamed.includes(tail), 'replayed history text is swallowed');
  assert.deepEqual(thinkingProgress, [], 'replayed thought chunks cannot open a visible activity segment');
  assert.equal(streamed, '已把 zcode 和 opencode 一并对齐完成。', 'the fresh reply keeps every chunk including its first');
  assert.ok(messages.some((message) => message.kind === 'complete'), 'terminal frame present');
});

// Conversation ids as agy mints them: the report a parent receives names its
// sender, and only a UUID-shaped id reads as an agent's report. Every scenario
// spawns fresh agents, as a later turn of one conversation always would.
const REVIEWER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const PARALLEL_REVIEWER = 'cccccccc-3333-4333-8333-cccccccccccc';
const PARALLEL_AUDITOR = 'dddddddd-4444-4444-8444-dddddddddddd';
const ABANDONED_AGENT = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';

const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
/** The compact transcript file of one conversation, under the fixture home. */
const brainLogOf = (conversationId: string) => path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
// The receipt row as agy 1.5.25 writes it: a plain GENERIC row led by its
// timestamps, the agent id only in the body.
const receipt = (conversationId: string) => [
  'Created At: 2026-12-06T10:25:00+08:00',
  'Completed At: 2026-12-06T10:25:01+08:00',
  'Created the following subagent:',
  '{',
  `  "conversationId":  "${conversationId}",`,
  '  "workspaceUris":  ["file:///repo"]',
  '}',
  'The subagent will send you a message when it has completed its task.',
].join('\n');
/** One transcript row as the engine persists it. */
const row = (step_index: number, source: string, type: string, fields: Record<string, unknown>) =>
  JSON.stringify({ step_index, source, type, status: 'DONE', ...fields });
const writeRows = async (file: string, rows: string[], append: boolean) => {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const text = `${rows.join('\n')}\n`;
  if (append) await fs.promises.appendFile(file, text);
  else await fs.promises.writeFile(file, text);
};

for (const [roles, agents] of [
  [['Reviewer'], [REVIEWER]],
  [['Reviewer', 'Auditor'], [PARALLEL_REVIEWER, PARALLEL_AUDITOR]],
] as const) {
test(`${roles.length > 1 ? 'parallel spawn calls each take' : 'a spawned agent is bound from'} its own receipt and run as cards while the prompt stays open`, async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-spawn';
  process.env.AGY_ACP_SPAWN_ROLES = roles.join('|');
  // A session of its own: a resident engine is reused across turns, and with
  // it the environment the stub read when it started.
  const sessionId = `sess-acp-spawn-${roles.length}`;
  const sentMarker = path.join(stubDir, 'spawn-sent');
  const reportedMarker = path.join(stubDir, 'agent-reported');
  process.env.AGY_ACP_SPAWN_SENT = sentMarker;
  process.env.AGY_ACP_REPORTED = reportedMarker;
  const parentLog = brainLogOf('acp-conv-1');
  const spawnCall = (Role: string) => ({ name: 'invoke_subagent', args: { Prompt: 'review the diff', Role } });
  const stripsOf = () => messages.filter((message) => message.kind === 'status' && message.text === 'background_tasks');
  const { messages, writer } = createWriter();
  let runPromise: Promise<unknown> | undefined;
  let settled = false;
  try {
    // An earlier turn's spawn: its receipt predates this run.
    await writeRows(parentLog, [
      row(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>first review</USER_REQUEST>' }),
      row(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [spawnCall('Earlier Reviewer')] }),
      row(2, 'MODEL', 'GENERIC', { content: receipt('old-agent') }),
    ], false);

    runPromise = runtime.run('review it', { sessionId, cwd: workspaceDir }, writer, context);
    await waitFor(() => fs.existsSync(sentMarker), 8000);
    // The receipts land after the calls' completed frames, one row per agent
    // in the order the calls were announced (the shape of a parallel spawn).
    await writeRows(parentLog, [
      row(3, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>review it</USER_REQUEST>' }),
      row(4, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: roles.map(spawnCall) }),
      ...agents.map((agent, position) => row(5 + position, 'MODEL', 'GENERIC', { content: receipt(agent) })),
    ], true);
    for (const agent of agents) {
      await writeRows(brainLogOf(agent), [
        row(0, 'USER_EXPLICIT', 'USER_INPUT', { content: 'review the diff' }),
        row(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'read_file', args: { AbsolutePath: '/tmp/source' } }] }),
        row(2, 'MODEL', 'GENERIC', { content: 'Created At: x\nCompleted At: y\nShowing lines 1-3' }),
      ], false);
    }

    const startedOf = () => messages.filter((message) => message.kind === 'task_status' && message.event === 'started');
    await waitFor(() => startedOf().length === agents.length, 8000);

    // What names a task on the wire and in the registry, in both shapes.
    type TaskWords = { taskId?: string; toolUseId?: string; taskType?: string; description?: string };
    const describe = ({ taskId, toolUseId, taskType, description }: TaskWords) => ({ taskId, toolUseId, taskType, description });
    assert.deepEqual(
      startedOf().map(describe),
      agents.map((agent, position) => ({ taskId: agent, toolUseId: `call_spawn_${position}:${agent}`, taskType: 'local_agent', description: roles[position] })),
      'each agent starts under the card of its own call',
    );
    assert.deepEqual(
      messages.filter((message) => message.kind === 'tool_use' && message.toolName === 'Agent')
        .map((message) => ({ id: message.id, toolId: message.toolId, role: (message.toolInput as Record<string, unknown> | undefined)?.subagent_type })),
      agents.map((agent, position) => ({ id: `msg_acp-conv-1_call_spawn_${position}:${agent}`, toolId: `call_spawn_${position}:${agent}`, role: roles[position] })),
      'the cards are keyed the way history keys them',
    );
    // The tail follows the agent's transcript on its own poll, so its first
    // step trails the card by a moment.
    for (const [position, agent] of agents.entries()) {
      const isStepOfAgent = (message: NormalizedMessage) =>
        message.kind === 'tool_use' && message.toolName === 'read_file' && message.parentToolUseId === `call_spawn_${position}:${agent}`;
      await waitFor(() => messages.some(isStepOfAgent), 8000);
      assert.ok(messages.some(isStepOfAgent), "each agent's own steps stream into its card");
    }
    const stripTasks = () => (stripsOf().slice(-1)[0]?.backgroundTasks as Array<{ toolName: string; description: string }> | undefined)
      ?.map((task) => [task.toolName, task.description]);
    assert.deepEqual(stripTasks(), roles.map((role) => ['Agent', role]), 'the strip lists the running agents');
    const [work] = runtime.listBackgroundWork();
    assert.equal(work?.sessionId, sessionId);
    assert.deepEqual(
      work?.tasks.map(describe),
      agents.map((agent, position) => ({ taskId: agent, toolUseId: `call_spawn_${position}:${agent}`, taskType: 'local_agent', description: roles[position] })),
      'the running-sessions poll can name the agents',
    );
    assert.ok(!messages.some((message) => message.kind === 'task_status' && message.taskId === 'old-agent'), "an earlier turn's receipt is not bound again");
    assert.ok(!messages.some((message) => message.kind === 'complete'), 'the turn stays open while the agents run');

    // The agents report: their cards settle with the report body before the engine ends the turn.
    await writeRows(parentLog, agents.map((agent, position) => row(5 + agents.length + position, 'SYSTEM', 'SYSTEM_MESSAGE', {
      content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. <SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T02:38:29Z sender=${agent} priority=MESSAGE_PRIORITY_HIGH content=REVIEW-OK-${position}\n</SYSTEM_MESSAGE>`,
    })), true);
    for (const [position, agent] of agents.entries()) {
      await writeRows(brainLogOf(agent), [row(3, 'MODEL', 'PLANNER_RESPONSE', { content: `REVIEW-OK-${position}` })], true);
    }
    await waitFor(() => messages.filter((message) => message.kind === 'task_status' && message.status === 'completed').length === agents.length, 8000);
    assert.deepEqual(
      messages
        .filter((message) => message.kind === 'tool_result' && String(message.toolId ?? '').startsWith('call_spawn_'))
        .map((message) => ({ id: message.id, toolId: message.toolId, content: message.content, isError: message.isError })),
      agents.map((agent, position) => ({
        id: `msg_acp-conv-1_call_spawn_${position}:${agent}_result`,
        toolId: `call_spawn_${position}:${agent}`,
        content: `REVIEW-OK-${position}`,
        isError: false,
      })),
      'each settled agent card receives its final report as a tool_result',
    );
    fs.writeFileSync(reportedMarker, '');

    assert.deepEqual(await runPromise, { sessionId: 'acp-conv-1', success: true });
    settled = true;
    assert.deepEqual(runtime.listBackgroundWork(), [], 'the settled agents leave the registry');
    assert.deepEqual(stripsOf().slice(-1)[0]?.backgroundTasks, [], 'strip cleared after completion');
  } finally {
    // A failed assertion must not leave the turn open behind the test.
    if (runPromise && !settled) {
      fs.writeFileSync(reportedMarker, '');
      await runtime.abort(sessionId);
      await runPromise.catch(() => {});
    }
    delete process.env.AGY_ACP_SPAWN_SENT;
    delete process.env.AGY_ACP_REPORTED;
    delete process.env.AGY_ACP_SPAWN_ROLES;
    await fs.promises.rm(sentMarker, { force: true });
    await fs.promises.rm(reportedMarker, { force: true });
    for (const agent of agents) {
      await fs.promises.rm(path.join(brainDir, agent), { recursive: true, force: true });
    }
  }
});
}

test('after the engine ended the turn, a silent agent is settled only once it is between steps', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-spawn';
  process.env.AGY_ACP_END_TURN = '1';
  const sessionId = 'sess-acp-spawn-ended';
  const sentMarker = path.join(stubDir, 'spawn-sent');
  process.env.AGY_ACP_SPAWN_SENT = sentMarker;
  const parentLog = brainLogOf('acp-conv-1');
  const { messages, writer } = createWriter();
  let runPromise: Promise<unknown> | undefined;
  let settled = false;
  process.env.CLOUDCLI_ANTIGRAVITY_AGENT_QUIET_TIMEOUT = '400ms';
  try {
    runPromise = runtime.run('review it', { sessionId, cwd: workspaceDir }, writer, context);
    await waitFor(() => fs.existsSync(sentMarker), 8000);
    await writeRows(parentLog, [
      row(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>review it</USER_REQUEST>' }),
      row(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'invoke_subagent', args: { Prompt: 'review the diff', Role: 'Reviewer' } }] }),
      row(2, 'MODEL', 'GENERIC', { content: receipt(ABANDONED_AGENT) }),
    ], false);
    await writeRows(brainLogOf(ABANDONED_AGENT), [
      row(0, 'USER_EXPLICIT', 'USER_INPUT', { content: 'review the diff' }),
      row(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'read_file', args: { AbsolutePath: '/tmp/source' } }] }),
    ], false);
    await waitFor(() => messages.some((message) => message.kind === 'task_status' && message.event === 'started'), 8000);

    // The engine has already ended the turn, and the agent is inside a step (a
    // command of several minutes): it writes nothing while that runs, and is
    // kept waiting for past the quiet timeout. The settle trails its decision
    // by a 3 s grace, so the wait has to cover a decision and the grace both.
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    assert.ok(!messages.some((message) => message.kind === 'complete'), 'an agent inside a step keeps the ended turn open');

    // Its step returned and it keeps working. A settle trails its decision by
    // up to 2 s of polling and the 3 s grace, so the writes go on for longer
    // than that: a run that ignored them would have settled inside this window.
    for (let step = 2; step < 11; step += 1) {
      await writeRows(brainLogOf(ABANDONED_AGENT), [row(step, 'MODEL', 'GENERIC', { content: `step ${step}` })], true);
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    assert.ok(!messages.some((message) => message.kind === 'complete'), 'an agent still writing keeps the ended turn open');

    // It goes quiet: the run settles it from its transcript and finishes.
    assert.deepEqual(await Promise.race([
      runPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('the run did not settle after its agent went quiet')), 30_000)),
    ]), { sessionId: 'acp-conv-1', success: true });
    settled = true;
    const outcome = messages.find((message) => message.kind === 'task_status' && message.taskId === ABANDONED_AGENT && message.status);
    assert.equal(outcome?.status, 'stopped', 'an agent that never reported reads as stopped');
    assert.ok(messages.some((message) => message.kind === 'complete'), 'the run settles');
    assert.deepEqual(runtime.listBackgroundWork(), [], 'the settled agent leaves the registry');
  } finally {
    if (runPromise && !settled) {
      await runtime.abort(sessionId);
      await runPromise.catch(() => {});
    }
    delete process.env.AGY_ACP_END_TURN;
    delete process.env.AGY_ACP_SPAWN_SENT;
    delete process.env.CLOUDCLI_ANTIGRAVITY_AGENT_QUIET_TIMEOUT;
    await fs.promises.rm(sentMarker, { force: true });
    await fs.promises.rm(path.join(brainDir, ABANDONED_AGENT), { recursive: true, force: true });
  }
});

test('forceNewSession skips resume lookup for synthetic ephemeral session IDs', async () => {
  delete process.env.AGY_ACP_STUB_MODE;
  const syntheticSessionId = 'bot-consolidate-antigravity-fresh-1';
  const fallbackContext: ProviderRuntimeContext = {
    ...context,
    // Mirrors sessionsService.resolveProviderSessionId returning unknown IDs verbatim.
    resolveProviderSessionId: (id: string) => id,
  };

  // Without forceNewSession, the synthetic ID is treated as a resume target and fails disk lookup.
  const withoutFlag = createWriter();
  await assert.rejects(
    runtime.run(
      'hello',
      { sessionId: syntheticSessionId, cwd: workspaceDir, residentBetweenTurns: false, suppressNotifications: true },
      withoutFlag.writer,
      fallbackContext,
    ),
    /was not found in the Antigravity data directory/,
  );

  // With forceNewSession, the runtime opens a fresh ACP conversation via session/new instead.
  const withFlag = createWriter();
  const capturedIds: string[] = [];
  withFlag.writer.setSessionId = (nativeId: string) => {
    capturedIds.push(nativeId);
  };
  const result = await runtime.run(
    'extract summary',
    {
      sessionId: syntheticSessionId,
      forceNewSession: true,
      cwd: workspaceDir,
      residentBetweenTurns: false,
      suppressNotifications: true,
    },
    withFlag.writer,
    fallbackContext,
  );

  assert.deepEqual(result, { sessionId: 'acp-conv-1', success: true });
  assert.deepEqual(capturedIds, ['acp-conv-1']);
});

test('runtime rejects authoritative changes during receipt seeding before first prompt, only for confirmed dimensions', async (t) => {
  const cases = [
    { mode: 'model-only-change-model', model: 'beta', effort: undefined, expectedDefault: 'alpha', expectedEffort: 'low', error: /selected model/ },
    { mode: 'both-change-effort', model: 'beta', effort: 'deep', expectedDefault: 'beta', expectedEffort: 'low', error: /selected effort/ },
    { mode: 'effort-only-change-model', model: undefined, effort: 'deep', expectedDefault: 'alpha', expectedEffort: 'deep', error: /selected model/ },
    { mode: 'both-remove-model', model: 'beta', effort: 'deep', expectedDefault: null, expectedEffort: null, error: /selected model/ },
    { mode: 'model-only-change-effort', model: 'beta', effort: undefined, expectedDefault: 'beta', expectedEffort: 'deep', error: null },
  ];
  const originalCreateReadStream = fs.createReadStream;
  const guardPromptsLog = path.join(stubDir, 'guard-prompts.log');
  const originalPromptLog = process.env.AGY_ACP_PROMPTS_LOG;
  const originalGate = process.env.AGY_ACP_GUARD_PATH;
  t.after(() => {
    if (originalPromptLog === undefined) delete process.env.AGY_ACP_PROMPTS_LOG;
    else process.env.AGY_ACP_PROMPTS_LOG = originalPromptLog;
    if (originalGate === undefined) delete process.env.AGY_ACP_GUARD_PATH;
    else process.env.AGY_ACP_GUARD_PATH = originalGate;
  });
  fs.writeFileSync(guardPromptsLog, '');
  for (const fixture of cases) {
    const sessionId = 'acp-guard-' + fixture.mode;
    const gate = path.join(stubDir, sessionId + '.gate');
    const text = 'run ' + fixture.mode;
    process.env.AGY_ACP_STUB_MODE = 'acp-config-guard-' + fixture.mode;
    process.env.AGY_ACP_GUARD_PATH = gate;
    process.env.AGY_ACP_PROMPTS_LOG = guardPromptsLog;
    let seedStarted = false;
    const pausedSeed = new PassThrough();
    const mock = t.mock.method(fs, 'createReadStream', (...[filename, options]: Parameters<typeof fs.createReadStream>) => {
      if (String(filename).endsWith(path.join('acp-conf', '.system_generated', 'logs', 'cloudcli-fork.jsonl')) && !seedStarted) {
        seedStarted = true;
        return pausedSeed as unknown as fs.ReadStream;
      }
      return originalCreateReadStream(filename, options);
    });
    const { writer, messages } = createWriter();
    const run = runtime.run(text, { sessionId, cwd: workspaceDir, model: fixture.model, effort: fixture.effort,
      suppressNotifications: true, residentBetweenTurns: false }, writer, context)
      .then(result => ({ result, error: null }), (error: Error) => ({ result: null, error }));
    try {
      // The real runtime's transcript receipt read begins only after selecting.
      // Pause it, ask the fake native process to announce a new config, and
      // await the manager's authoritative catalog before allowing dispatch.
      await waitFor(() => seedStarted);
      fs.writeFileSync(gate, 'update');
      await waitFor(() => {
        const catalog = readAntigravitySessionCatalog(sessionId);
        if (fixture.expectedDefault === null) return catalog === null;
        return catalog?.DEFAULT === fixture.expectedDefault
          && catalog.OPTIONS.find(row => row.value === catalog.DEFAULT)?.effort?.default === fixture.expectedEffort;
      });
      pausedSeed.end();
      const outcome = await run;
      const wrotePrompt = fs.readFileSync(guardPromptsLog, 'utf8').split('\n').some(line => line.includes(text));
      if (fixture.error) {
        assert.match(outcome.error?.message ?? '', fixture.error);
        assert.equal(wrotePrompt, false, 'changed selection must never reach session/prompt');
        assert.equal(messages.filter(message => message.kind === 'complete').length, 1);
      } else {
        assert.equal(outcome.error, null);
        assert.equal(wrotePrompt, true, 'unrequested effort change must not block selected model prompt');
      }
    } finally {
      pausedSeed.end();
      mock.mock.restore();
      await run;
    }
  }
});

test('composer model and effort reach the actual ACP subprocess, in order; snapshot is session-only', async () => {
  process.env.AGY_ACP_STUB_MODE = 'acp-config-options';
  const sessionId = 'acp-options-app';
  assert.equal(readAntigravitySessionCatalog(sessionId), null);
  const { writer } = createWriter();
  const result = await runtime.run('fixture only', { sessionId, cwd: workspaceDir, model: 'beta', effort: 'deep' }, writer, context);
  assert.deepEqual(result, { sessionId: 'acp-conf', success: true });
  assert.equal(readAntigravitySessionCatalog(sessionId)?.OPTIONS.find(o => o.value === 'beta')?.effort?.default, 'deep');
  assert.equal(readAntigravitySessionCatalog('another-app-id'), null);
});
