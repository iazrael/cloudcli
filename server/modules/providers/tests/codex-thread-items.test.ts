/**
 * The live and persisted readings of one Codex thread item must agree.
 *
 * Every record below is captured verbatim from a real run: the `APP_SERVER`
 * side from `codex app-server`'s `item/completed` notifications, the `ROLLOUT`
 * side from the `event_msg` → `item_completed` entries the same turn wrote to
 * `~/.codex/sessions`. They are paired by Codex's own item id.
 *
 * Fixtures are captured rather than written by hand on purpose. The previous
 * guard against this class of bug invented a live frame carrying a `msg_…` id,
 * which `codex exec` never emits — the test passed while the product rendered
 * every reply twice.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildCodexQuestionReply,
  codexThreadItemToRows,
  readCodexAnsweredQuestions,
  readCodexAppServerItem,
  readCodexRolloutItem,
} from '@/modules/providers/list/codex/codex-thread-items.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { enforceNormalizedMessageContract } from '@/shared/normalized-message-contract.js';

const TIMESTAMP = '2026-09-21T16:35:41.044Z';

/** One logical item, as each transport spells it. */
type PairedItem = { label: string; appServer: unknown; rollout: unknown };

const PAIRED_ITEMS: readonly PairedItem[] = [
  {
    label: 'user message',
    appServer: {
      type: 'userMessage',
      id: '01a0c4d2-b0a4-7991-85e5-931b865e6ed0',
      clientId: null,
      content: [{ type: 'text', text: 'run `echo hello` in the shell', text_elements: [] }],
    },
    rollout: {
      type: 'UserMessage',
      id: '01a0c4d2-b0a4-7991-85e5-931b865e6ed0',
      content: [{ type: 'text', text: 'run `echo hello` in the shell', text_elements: [] }],
    },
  },
  {
    label: 'assistant text',
    appServer: {
      type: 'agentMessage',
      id: 'msg_02c8dbf5b38a0554016ab15cdac32487d0b8c41f91c58a05b0',
      text: '我会按顺序执行。',
      phase: 'commentary',
      memoryCitation: null,
      delivery: null,
      questions: null,
    },
    rollout: {
      type: 'AgentMessage',
      id: 'msg_02c8dbf5b38a0554016ab15cdac32487d0b8c41f91c58a05b0',
      content: [{ type: 'Text', text: '我会按顺序执行。' }],
      phase: 'commentary',
    },
  },
  {
    label: 'shell command',
    appServer: {
      type: 'commandExecution',
      id: 'exec-894d4147-e8aa-4799-8578-6cc60ce7bbd0',
      pluginId: null,
      scriptPath: null,
      command: "/bin/zsh -lc 'echo hello'",
      cwd: '/tmp/cxprobe/ws2',
      processId: '55360',
      source: 'unifiedExecStartup',
      status: 'completed',
      commandActions: [{ type: 'unknown', command: 'echo hello' }],
      aggregatedOutput: 'hello\n',
      exitCode: 0,
      durationMs: 0,
    },
    rollout: {
      type: 'CommandExecution',
      id: 'exec-894d4147-e8aa-4799-8578-6cc60ce7bbd0',
      process_id: '55360',
      command: ['/bin/zsh', '-lc', 'echo hello'],
      cwd: 'file:///tmp/cxprobe/ws2',
      parsed_cmd: [{ type: 'unknown', cmd: 'echo hello' }],
      source: 'unified_exec_startup',
      status: 'completed',
      stdout: 'hello\n',
      stderr: '',
      aggregated_output: 'hello\n',
      exit_code: 0,
      duration: { secs: 0, nanos: 2208 },
      formatted_output: 'hello\n',
    },
  },
  {
    label: 'file created',
    appServer: {
      type: 'fileChange',
      id: 'exec-5d642a46-2f48-49ec-baa8-4562a919dabb',
      changes: [{ path: '/tmp/cxprobe/ws2/notes.txt', kind: { type: 'add' }, diff: 'ok\n' }],
      status: 'completed',
    },
    rollout: {
      type: 'FileChange',
      id: 'exec-5d642a46-2f48-49ec-baa8-4562a919dabb',
      changes: { '/tmp/cxprobe/ws2/notes.txt': { type: 'add', content: 'ok\n' } },
      status: 'completed',
      stdout: 'Success. Updated the following files:\nA /tmp/cxprobe/ws2/notes.txt\n',
      stderr: '',
    },
  },
];

test('both transports read one item into the same rows', () => {
  for (const { label, appServer, rollout } of PAIRED_ITEMS) {
    const live = readCodexAppServerItem(appServer);
    const persisted = readCodexRolloutItem(rollout);
    assert.ok(live, `${label}: app-server item was not recognized`);
    assert.ok(persisted, `${label}: rollout item was not recognized`);

    assert.deepEqual(
      codexThreadItemToRows(live, TIMESTAMP),
      codexThreadItemToRows(persisted, TIMESTAMP),
      `${label}: the live rows and the persisted rows differ`,
    );
  }
});

test('every row id is derived from the id Codex gave the item', () => {
  for (const { label, rollout } of PAIRED_ITEMS) {
    const item = readCodexRolloutItem(rollout);
    assert.ok(item, `${label}: rollout item was not recognized`);
    for (const row of codexThreadItemToRows(item, TIMESTAMP)) {
      assert.ok(
        String(row.uuid).startsWith(item.id),
        `${label}: row id ${String(row.uuid)} is not derived from item id ${item.id}`,
      );
    }
  }
});

test('a running command keeps its card open until output arrives', () => {
  const item = readCodexAppServerItem({
    type: 'commandExecution',
    id: 'exec-1',
    command: "/bin/zsh -lc 'sleep 5'",
    status: 'inProgress',
    aggregatedOutput: '',
    exitCode: null,
  });
  assert.ok(item);
  assert.deepEqual(codexThreadItemToRows(item, TIMESTAMP).map((row) => row.type), ['tool_use']);

  const streaming = readCodexAppServerItem({
    type: 'commandExecution',
    id: 'exec-1',
    command: "/bin/zsh -lc 'sleep 5'",
    status: 'inProgress',
    aggregatedOutput: 'partial',
    exitCode: null,
  });
  assert.ok(streaming);
  const rows = codexThreadItemToRows(streaming, TIMESTAMP);
  assert.deepEqual(rows.map((row) => row.type), ['tool_use', 'tool_result']);
  // The in-flight result keeps the same id it will have once the command ends,
  // so the finished output replaces the partial one instead of stacking.
  assert.equal(rows[1].uuid, 'exec-1_result');
});

test('a patch reconstructs the before/after text of every file it touched', () => {
  const item = readCodexRolloutItem({
    type: 'FileChange',
    id: 'exec-2',
    status: 'completed',
    changes: {
      '/repo/a.ts': { type: 'update', unified_diff: '@@ -1,3 +1,3 @@\n keep\n-old\n+new\n', move_path: null },
      '/repo/b.ts': { type: 'delete', content: 'gone\n' },
    },
  });
  assert.ok(item);
  const rows = codexThreadItemToRows(item, TIMESTAMP);
  assert.deepEqual(rows.map((row) => row.uuid), [
    'exec-2_0', 'exec-2_0_result', 'exec-2_1', 'exec-2_1_result',
  ]);
  assert.deepEqual(JSON.parse(String(rows[0].toolInput)), {
    file_path: '/repo/a.ts',
    old_string: 'keep\nold',
    new_string: 'keep\nnew',
  });
  assert.equal(rows[2].toolName, 'Edit');
  assert.equal(JSON.parse(String(rows[2].toolInput)).deleted, true);
});

test('orchestration-only collaboration calls never reach the transcript', () => {
  for (const tool of ['wait', 'sendMessage', 'listAgents']) {
    assert.equal(readCodexAppServerItem({ type: 'collabAgentToolCall', id: 'call_1', tool, status: 'completed' }), null);
  }
  const spawn = readCodexAppServerItem({
    type: 'collabAgentToolCall',
    id: 'call_2',
    tool: 'spawnAgent',
    status: 'inProgress',
    prompt: 'audit the reader',
    agentsStates: { '/root/audit': { status: 'running' } },
  });
  assert.ok(spawn);
  const rows = codexThreadItemToRows(spawn, TIMESTAMP);
  assert.deepEqual(rows.map((row) => row.toolName), ['Agent']);
  assert.equal(JSON.parse(String(rows[0].toolInput)).description, 'Audit');
});

test('a context compaction is the shared compaction row, the same from history and live', () => {
  const rows = codexThreadItemToRows({ kind: 'context_compaction', id: 'cmp-1' }, '2026-10-23T00:00:00.000Z');
  assert.deepEqual(rows, [{ uuid: 'cmp-1', type: 'compaction', timestamp: '2026-10-23T00:00:00.000Z' }]);

  const provider = new CodexSessionsProvider();
  const [done] = provider.normalizeMessage(rows[0], 'thread-1');
  assert.equal(done.id, 'cmp-1');
  assert.equal(done.kind, 'text');
  assert.equal(done.role, 'assistant');
  assert.equal(done.content, 'Compacted');
  assert.deepEqual(done.compact, { phase: 'done' });

  const [running] = provider.normalizeMessage({ ...rows[0], phase: 'running' }, 'thread-1');
  assert.equal(running.id, 'cmp-1');
  assert.deepEqual(running.compact, { phase: 'running' });
});

test('a completed spawn acknowledgement keeps its child running in live and rollout records', () => {
  for (const [reader, type] of [[readCodexAppServerItem, 'collabAgentToolCall'], [readCodexRolloutItem, 'CollabAgentToolCall']] as const) {
    const item = reader({ type, id: 'spawn-ack', tool: 'spawn_agent', status: 'completed', receiver_thread_ids: ['child-1'], receiver_agents: [{ thread_id: 'child-1', agent_nickname: 'Boole' }], agents_states: { 'child-1': 'pending_init' } });
    assert.ok(item && item.kind === 'collab_spawn');
    assert.deepEqual(item.receiverThreadIds, ['child-1']);
    const rows = codexThreadItemToRows(item, TIMESTAMP);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, 'in_progress');
    assert.deepEqual(rows[1].toolUseResult, { isAsync: true, agentId: 'child-1' });
  }
});

// A one-pixel PNG: the engine sends generated images as bare base64.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const STORED_PNG = /^\/api\/assets\/images\/inline-[a-f0-9]{64}\.png$/;

function withTemporaryHome(run: () => void): void {
  const home = mkdtempSync(path.join(tmpdir(), 'codex-image-'));
  const previous = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    run();
  } finally {
    process.env.HOME = previous;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(home, { recursive: true, force: true });
  }
}

test('a generated image reads the same live and from history, as a stored image on an assistant row', () => {
  withTemporaryHome(() => {
    const live = readCodexAppServerItem({
      type: 'imageGeneration', id: 'exec-1', status: 'completed', revisedPrompt: 'a menu',
      result: PNG_BASE64, failure: null, savedPath: '/home/u/.codex/generated_images/t/exec-1.png', generationId: null,
    });
    const history = readCodexRolloutItem({
      type: 'Extension', kind: 'image_gen.generation', id: 'exec-1', status: 'completed', revisedPrompt: 'a menu',
      result: PNG_BASE64, transparentBackground: false, failure: null,
      savedPath: '/home/u/.codex/generated_images/t/exec-1.png',
    });
    assert.deepEqual(live, history);

    const [row, ...rest] = codexThreadItemToRows(live!, TIMESTAMP);
    assert.equal(rest.length, 0);
    assert.equal(row.uuid, 'exec-1');
    assert.equal(row.type, 'assistant');
    assert.match(row.images[0].path, STORED_PNG);
    assert.equal(row.images[0].name, 'a menu');

    const [message] = new CodexSessionsProvider().normalizeMessage(row, 's');
    assert.equal(message.kind, 'text');
    assert.equal(message.role, 'assistant');
    assert.deepEqual(message.images, row.images);
  });
});

test('a large generated image is stored whole, not cut down to a text preview', () => {
  withTemporaryHome(() => {
    const padded = Buffer.concat([Buffer.from(PNG_BASE64, 'base64'), Buffer.alloc(300 * 1024, 7)]).toString('base64');
    const item = readCodexAppServerItem({ type: 'imageGeneration', id: 'exec-big', status: 'completed', result: padded });
    assert.ok(item?.kind === 'image_generation');
    assert.match(item.imageUrl ?? '', STORED_PNG);
  });
});

test('a generated image reports the outcomes that have no image bytes', () => {
  const failed = readCodexAppServerItem({
    type: 'imageGeneration', id: 'exec-2', status: 'failed', revisedPrompt: null,
    failure: { type: 'usageLimitExceeded', limitId: 'images', resetsAt: null },
  });
  const [failedRow] = codexThreadItemToRows(failed!, TIMESTAMP);
  assert.equal(failedRow.type, 'error');
  assert.match(failedRow.content, /usage limit/i);

  const savedOnly = readCodexAppServerItem({
    type: 'imageGeneration', id: 'exec-3', status: 'completed', failure: null,
    fileId: 'file-1', savedPath: '/home/u/.codex/generated_images/t/exec-3.png',
  });
  const [savedRow] = codexThreadItemToRows(savedOnly!, TIMESTAMP);
  assert.equal(savedRow.type, 'assistant');
  assert.match(savedRow.message.content, /exec-3\.png/);
  assert.equal(savedRow.images, undefined);
});

test('a generated image in an unknown format is not treated as an image', () => {
  const item = readCodexAppServerItem({ type: 'imageGeneration', id: 'exec-4', status: 'completed', result: 'AAAA' });
  assert.ok(item?.kind === 'image_generation');
  assert.equal(item.imageUrl, undefined);
});

test('viewing an image reads the same live and from history, as a Read of that file', () => {
  const live = readCodexAppServerItem({ type: 'imageView', id: 'exec-5', path: '/work/temp/%E5%9B%BE.png' });
  const history = readCodexRolloutItem({ type: 'ImageView', id: 'exec-5', path: 'file:///work/temp/%25E5%259B%25BE.png' });
  assert.deepEqual(live, history);
  assert.ok(live?.kind === 'image_view');

  const [use, result] = codexThreadItemToRows(live!, TIMESTAMP);
  assert.equal(use.toolName, 'Read');
  assert.deepEqual(JSON.parse(use.toolInput), { file_path: '/work/temp/%E5%9B%BE.png' });
  assert.equal(result.type, 'tool_result');
  assert.equal(result.toolCallId, 'exec-5');
});

//----------------- ASYNC QUESTIONS ------------

/** From a real session (2026-12-12): the tool asked the user to confirm on a web page and carried on. */
const ASYNC_QUESTION_ITEM_ID = 'call_b8080035a9624fd3ae9f037aa4f946bd';
const ASYNC_QUESTION_TITLE = 'Flow 首次上传开场分镜时，要求确认你有权使用该图片并同意 Google 的使用政策。'
  + '请在专用 Chrome 的 Flow 标签页点「I agree」，完成后告诉我，我会继续生成和裁剪。';
const ASYNC_QUESTION = { title: ASYNC_QUESTION_TITLE, options: ['我已在网页确认'] };
/** What the tool assembles for the transcript: each title followed by its options as bullets. */
const ASYNC_QUESTION_VISIBLE_TEXT = `${ASYNC_QUESTION_TITLE}\n- 我已在网页确认`;
const ASYNC_QUESTION_ID = JSON.stringify(['request_user_input_async', ASYNC_QUESTION_ITEM_ID, 0]);

/** The rollout entry the engine wrote for the question. */
const ASYNC_QUESTION_ROLLOUT = {
  type: 'AgentMessage',
  id: ASYNC_QUESTION_ITEM_ID,
  content: [{ type: 'Text', text: ASYNC_QUESTION_VISIBLE_TEXT }],
  phase: 'final_answer',
  delivery: 'async',
  questions: [ASYNC_QUESTION],
};

/**
 * The same item as `item/completed` carries it. Not captured off a live run:
 * the field names are the ones the protocol bindings of codex-cli 0.171.0
 * declare for `agentMessage` (`codex app-server generate-ts --experimental`),
 * which spell `delivery` and `questions` exactly as the rollout does and give
 * the message one `text`.
 */
const ASYNC_QUESTION_APP_SERVER = {
  type: 'agentMessage',
  id: ASYNC_QUESTION_ITEM_ID,
  text: ASYNC_QUESTION_VISIBLE_TEXT,
  phase: 'final_answer',
  memoryCitation: null,
  delivery: 'async',
  questions: [ASYNC_QUESTION],
};

test('an async question reads the same live and from history, with its options lifted out of the text', () => {
  const live = readCodexAppServerItem(ASYNC_QUESTION_APP_SERVER);
  const persisted = readCodexRolloutItem(ASYNC_QUESTION_ROLLOUT);
  assert.ok(live?.kind === 'agent_message');
  assert.deepEqual(live, persisted);

  assert.equal(live.text, ASYNC_QUESTION_TITLE);
  assert.deepEqual(live.questions, [{ id: ASYNC_QUESTION_ID, ...ASYNC_QUESTION }]);

  // The bullets were the only thing the engine drew that the page draws
  // itself; the paragraph is left exactly as the model wrote it.
  const reread = readCodexRolloutItem(ASYNC_QUESTION_ROLLOUT);
  assert.ok(reread?.kind === 'agent_message');
  assert.equal(reread.text, ASYNC_QUESTION_TITLE);
});

test('each question keeps the position the engine gave it, and a free-text one has no options', () => {
  const item = readCodexAppServerItem({
    type: 'agentMessage',
    id: 'call-1',
    text: 'Which environment should I use?\n- Staging\n- Production\n\nWhat deadline should I use?',
    phase: 'final_answer',
    delivery: 'async',
    questions: [
      { title: 'Which environment should I use?', options: ['Staging', 'Production'] },
      { title: 'What deadline should I use?', options: null },
    ],
  });
  assert.ok(item?.kind === 'agent_message');
  assert.deepEqual(item.questions, [
    { id: JSON.stringify(['request_user_input_async', 'call-1', 0]), title: 'Which environment should I use?', options: ['Staging', 'Production'] },
    { id: JSON.stringify(['request_user_input_async', 'call-1', 1]), title: 'What deadline should I use?', options: [] },
  ]);
  assert.equal(item.text, 'Which environment should I use?\n\nWhat deadline should I use?');
});

test('a message that is not an async question keeps its text and carries no questions', () => {
  // Ordinary assistant text reports no delivery and no questions.
  const plain = readCodexAppServerItem({
    type: 'agentMessage', id: 'msg_1', text: '- Staging', phase: 'commentary', delivery: null, questions: null,
  });
  assert.ok(plain?.kind === 'agent_message');
  assert.equal(plain.questions, undefined);

  // Questions without the async delivery are some other message's metadata.
  const undelivered = readCodexRolloutItem({
    type: 'AgentMessage', id: 'call_2', content: [{ type: 'Text', text: 'Which?' }], questions: [ASYNC_QUESTION],
  });
  assert.ok(undelivered?.kind === 'agent_message');
  assert.equal(undelivered.questions, undefined);

  // A text that is not what the tool assembles is some other rendering of the
  // message: it is shown as it is rather than cut.
  const diverged = readCodexAppServerItem({
    type: 'agentMessage',
    id: 'call_3',
    text: 'Which environment should I use?\n\n* Staging\n* Production',
    delivery: 'async',
    questions: [{ title: 'Which environment should I use?', options: ['Staging', 'Production'] }],
  });
  assert.ok(diverged?.kind === 'agent_message');
  assert.equal(diverged.text, 'Which environment should I use?\n\n* Staging\n* Production');
  assert.equal(diverged.questions?.length, 1);
});

test('the question reaches the client as a field the outbound contract lets through', () => {
  const item = readCodexAppServerItem(ASYNC_QUESTION_APP_SERVER);
  assert.ok(item?.kind === 'agent_message');
  const [row, ...rest] = codexThreadItemToRows(item, TIMESTAMP);
  assert.equal(rest.length, 0);
  assert.equal(row.type, 'assistant');
  assert.equal(row.message.content, ASYNC_QUESTION_TITLE);

  const [message, ...more] = new CodexSessionsProvider().normalizeMessage(row, 's');
  assert.equal(more.length, 0);
  assert.equal(message.kind, 'text');
  assert.equal(message.role, 'assistant');
  assert.deepEqual(message.asyncQuestions, [{ id: ASYNC_QUESTION_ID, ...ASYNC_QUESTION }]);

  const gate = enforceNormalizedMessageContract(message);
  assert.ok(gate.ok);
  assert.deepEqual(gate.strippedKeys, []);
  assert.deepEqual(gate.message.asyncQuestions, message.asyncQuestions);
});

/** The answer as the page sends it and the rows carry it. */
const QUESTION_ANSWER = { id: ASYNC_QUESTION_ID, question: ASYNC_QUESTION_TITLE, answer: '我已在网页确认' };
const SECOND_ANSWER = { id: '["request_user_input_async","call-1",1]', question: 'What deadline should I use?', answer: 'Friday' };
/** How the same answer rides inside the envelope, as Codex's own clients spell it. */
const envelopeEntry = ({ id, question, answer }: typeof QUESTION_ANSWER) => ({ answer, question, questionItemId: id });
/** The envelope as Codex's own tests spell it (`tui/src/async_question_reply_tests.rs`). */
const QUESTION_REPLY_TEXT = `<send_user_message_question_reply>\n${JSON.stringify([envelopeEntry(QUESTION_ANSWER)])}\n</send_user_message_question_reply>`;

test('a reply to an async question reads the same live and from history, as the answers it carries', () => {
  const live = readCodexAppServerItem({
    type: 'userMessage',
    id: 'msg-reply-1',
    clientId: '488132f3-a307-4240-a8e2-1e2858d08a6a',
    content: [{ type: 'text', text: QUESTION_REPLY_TEXT, text_elements: [] }],
  });
  const persisted = readCodexRolloutItem({
    type: 'UserMessage',
    id: 'msg-reply-1',
    client_id: '488132f3-a307-4240-a8e2-1e2858d08a6a',
    content: [{ type: 'text', text: QUESTION_REPLY_TEXT, text_elements: [] }],
  });
  assert.ok(live?.kind === 'user_message');
  assert.deepEqual(live, persisted);

  // The envelope is how the engine is told, never something a person reads.
  assert.equal(live.text, '我已在网页确认');
  assert.deepEqual(live.answeredQuestions, [QUESTION_ANSWER]);

  const [row] = codexThreadItemToRows(live, TIMESTAMP);
  assert.equal(row.message.content, '我已在网页确认');
  const [message] = new CodexSessionsProvider().normalizeMessage(row, 's');
  assert.equal(message.role, 'user');
  assert.equal(message.content, '我已在网页确认');
  assert.deepEqual(message.answeredQuestions, [QUESTION_ANSWER]);

  const gate = enforceNormalizedMessageContract(message);
  assert.ok(gate.ok);
  assert.deepEqual(gate.strippedKeys, []);
});

test('a reply envelope is accepted as one object or a list, and nothing short of one is a reply', () => {
  const read = (text: string) => readCodexAppServerItem({
    type: 'userMessage', id: 'msg-reply-2', content: [{ type: 'text', text }],
  });

  // The desktop sends one object where the CLI sends a list of one.
  const single = read(` \n<send_user_message_question_reply>\n${JSON.stringify({ ...envelopeEntry(QUESTION_ANSWER), extra: true })}\n</send_user_message_question_reply>\n `);
  assert.ok(single?.kind === 'user_message');
  assert.deepEqual(single.answeredQuestions, [QUESTION_ANSWER]);

  const batched = read(`<send_user_message_question_reply>${JSON.stringify([envelopeEntry(QUESTION_ANSWER), envelopeEntry(SECOND_ANSWER)])}</send_user_message_question_reply>`);
  assert.ok(batched?.kind === 'user_message');
  assert.equal(batched.text, '我已在网页确认\n\nFriday');
  assert.deepEqual(batched.answeredQuestions, [QUESTION_ANSWER, SECOND_ANSWER]);

  for (const text of [
    '> Which environment?\n\nStaging',
    '<send_user_message_question_reply>[]</send_user_message_question_reply>',
    `<send_user_message_question_reply>${JSON.stringify([envelopeEntry(QUESTION_ANSWER), null])}</send_user_message_question_reply>`,
    `Quoted: <send_user_message_question_reply>${JSON.stringify(envelopeEntry(QUESTION_ANSWER))}</send_user_message_question_reply>`,
    `<send_user_message_question_reply>${JSON.stringify(envelopeEntry(QUESTION_ANSWER))}</send_user_message_question_reply> trailing text`,
    // An answer that names no question cannot be paired with one.
    `<send_user_message_question_reply>${JSON.stringify([{ answer: 'Staging', question: 'Which?' }])}</send_user_message_question_reply>`,
    '<send_user_message_question_reply>not json</send_user_message_question_reply>',
  ]) {
    const item = read(text);
    assert.ok(item?.kind === 'user_message', text);
    assert.equal(item.text, text);
    assert.equal(item.answeredQuestions, undefined);
  }
});

test('a reply the runtime spells for the engine is the envelope, and reads back as the answers it was built from', () => {
  const replies = [QUESTION_ANSWER];
  const text = buildCodexQuestionReply(replies);
  assert.equal(text, QUESTION_REPLY_TEXT);

  const item = readCodexRolloutItem({
    type: 'UserMessage', id: 'msg-reply-3', content: [{ type: 'Text', text }],
  });
  assert.ok(item?.kind === 'user_message');
  assert.deepEqual(item.answeredQuestions, replies);
  assert.equal(item.text, '我已在网页确认');
});

test('answers a message carries are taken as a whole or not at all', () => {
  assert.deepEqual(readCodexAnsweredQuestions([QUESTION_ANSWER, SECOND_ANSWER]), [QUESTION_ANSWER, SECOND_ANSWER]);

  for (const value of [
    undefined,
    'answered',
    [],
    [{ ...QUESTION_ANSWER, id: ' ' }],
    [{ ...QUESTION_ANSWER, question: 7 }],
    [{ ...QUESTION_ANSWER, answer: '' }],
    [QUESTION_ANSWER, { answer: 'Friday', question: 'What deadline should I use?' }],
    [QUESTION_ANSWER, null],
  ]) {
    assert.equal(readCodexAnsweredQuestions(value), undefined, JSON.stringify(value));
  }
});

test('Codex rollout & app-server mcp_tool_call items unwrap proposals and nested errors into tool_result rows', () => {
  const proposal = {
    status: 'proposed',
    botId: 'bot-1',
    botName: '阿菲',
    soulPrompt: 'L0',
    summary: '摘要',
    suggestedGoals: [],
    suggestedWakeupNote: '',
  };

  const liveItem = readCodexAppServerItem({
    id: 'mcp-1',
    type: 'mcpToolCall',
    server: 'cloudcli-bot',
    tool: 'bot_profile_propose',
    arguments: { soulPrompt: 'L0', summary: '摘要' },
    status: 'completed',
    result: {
      content: [{ type: 'text', text: JSON.stringify(proposal) }],
      structuredContent: proposal,
    },
  });
  assert.ok(liveItem && liveItem.kind === 'mcp_tool_call');
  assert.equal(liveItem.isError, false);
  assert.deepEqual(liveItem.toolUseResult, proposal);

  const liveRows = codexThreadItemToRows(liveItem, '2026-12-22T05:00:00.000Z');
  assert.equal(liveRows[1]?.type, 'tool_result');
  assert.equal(liveRows[1]?.isError, false);
  assert.deepEqual(liveRows[1]?.toolUseResult, proposal);

  const rolloutErrItem = readCodexRolloutItem({
    id: 'mcp-2',
    type: 'McpToolCall',
    server: 'cloudcli-bot',
    tool: 'bot_profile_propose',
    arguments: { soulPrompt: 'L0', summary: '摘要' },
    status: 'completed',
    result: {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'too large', code: 'BOT_WORKING_STATE_TOO_LARGE' }) }],
    },
  });
  assert.ok(rolloutErrItem && rolloutErrItem.kind === 'mcp_tool_call');
  assert.equal(rolloutErrItem.isError, true);
  assert.deepEqual(rolloutErrItem.toolUseResult, { error: 'too large', code: 'BOT_WORKING_STATE_TOO_LARGE' });
});

test('app-server plan items normalize to ExitPlanMode cards with or without an outer proposed_plan envelope', () => {
  const plain = readCodexAppServerItem({
    id: 'plan-item-1',
    type: 'plan',
    text: '# Rollout\n\n1. Verify schema\n2. Ship',
  });
  assert.ok(plain);
  const plainRows = codexThreadItemToRows(plain, '2026-12-22T05:00:00.000Z');
  assert.equal(plainRows.length, 1);
  assert.equal(plainRows[0].toolName, 'ExitPlanMode');
  assert.deepEqual(plainRows[0].toolInput, { plan: '# Rollout\n\n1. Verify schema\n2. Ship' });

  const wrapped = readCodexAppServerItem({
    id: 'plan-item-2',
    type: 'plan',
    text: '<proposed_plan>\n# Wrapped Plan\n</proposed_plan>',
  });
  assert.ok(wrapped);
  const wrappedRows = codexThreadItemToRows(wrapped, '2026-12-22T05:00:01.000Z');
  assert.equal(wrappedRows.length, 1);
  assert.equal(wrappedRows[0].toolName, 'ExitPlanMode');
  assert.deepEqual(wrappedRows[0].toolInput, { plan: '# Wrapped Plan' });
});
