/**
 * Antigravity durable summary-store cleanup tests.
 *
 * `conversation_summaries.db` is rebuilt from `jetbox_summaries_proto.pb` on
 * every engine startup, so a hard delete must also prune the protobuf record
 * (and the workspace's last-conversation pointer) or the session comes back.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  AntigravitySessionsProvider,
  pruneAntigravityConversationMetadata,
  pruneAntigravityConversationPointers,
  pruneAntigravitySummaryRecords,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';

/** Encodes one protobuf varint. */
function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 0x7f) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

/** Encodes one length-delimited protobuf field. */
function encodeField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(payload.length), payload]);
}

/** Minimal protobuf message whose only field is a string id, as the engine writes it. */
function conversationRecord(id: string): Buffer {
  return encodeField(1, Buffer.from(id, 'utf8'));
}

/** Reads the top-level field numbers of a protobuf buffer. */
function topLevelFieldNumbers(buffer: Buffer): number[] {
  const numbers: number[] = [];
  let cursor = 0;
  let value = 0;
  let shift = 0;

  const nextVarint = (): number => {
    value = 0;
    shift = 0;
    for (;;) {
      const byte = buffer[cursor];
      cursor += 1;
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return value;
      }
      shift += 7;
    }
  };

  while (cursor < buffer.length) {
    const key = nextVarint();
    const fieldNumber = Math.floor(key / 8);
    const wireType = key % 8;
    numbers.push(fieldNumber);
    if (wireType === 0) {
      nextVarint();
    } else if (wireType === 2) {
      const length = nextVarint();
      cursor += length;
    } else {
      throw new Error(`unexpected wire type ${wireType}`);
    }
  }

  return numbers;
}

test('pruning a summary record drops only the matching conversation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-pb-'));
  try {
    const filePath = path.join(dir, 'jetbox_summaries_proto.pb');
    const keepId = 'd1dc89e8-2b6a-4e3a-b5a9-c9132a6a49e5';
    const dropId = '197c5eb5-4626-478c-a002-693bed71c98a';
    await writeFile(filePath, Buffer.concat([
      encodeField(1, conversationRecord(keepId)),
      encodeField(1, conversationRecord(dropId)),
      encodeField(2, Buffer.from('unrelated', 'utf8')),
    ]));

    const pruned = pruneAntigravitySummaryRecords(filePath, new Set([dropId]));

    assert.equal(pruned, true);
    const rewritten = await readFile(filePath);
    assert.deepEqual(topLevelFieldNumbers(rewritten), [1, 2]);
    const text = rewritten.toString('latin1');
    assert.ok(text.includes(keepId));
    assert.equal(text.includes(dropId), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a record that merely mentions the id in another field is kept', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-pb-mention-'));
  try {
    const filePath = path.join(dir, 'jetbox_summaries_proto.pb');
    const dropId = '197c5eb5-4626-478c-a002-693bed71c98a';
    const keepId = 'd1dc89e8-2b6a-4e3a-b5a9-c9132a6a49e5';
    // A parent/child record whose payload quotes the deleted id must not be
    // pruned: only the record whose own id field matches is the deleted one.
    const mentionRecord = encodeField(1, Buffer.concat([
      conversationRecord(keepId),
      encodeField(2, Buffer.from(`resumed from ${dropId}`, 'utf8')),
    ]));
    await writeFile(filePath, Buffer.concat([
      encodeField(1, mentionRecord),
      encodeField(1, conversationRecord(dropId)),
    ]));

    assert.equal(pruneAntigravitySummaryRecords(filePath, new Set([dropId])), true);

    const rewritten = await readFile(filePath);
    assert.equal(topLevelFieldNumbers(rewritten).length, 1);
    const text = rewritten.toString('latin1');
    assert.ok(text.includes(keepId));
    assert.ok(text.includes(`resumed from ${dropId}`));
    // The durable store's pre-rewrite bytes stay next to it for recovery.
    assert.deepEqual(await readFile(`${filePath}.cloudcli-bak`), Buffer.concat([
      encodeField(1, mentionRecord),
      encodeField(1, conversationRecord(dropId)),
    ]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanupSession prunes the durable summary store end to end', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-cleanup-'));
  const previousRoot = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = dir;
  try {
    const dropId = '197c5eb5-4626-478c-a002-693bed71c98a';
    const keepId = 'd1dc89e8-2b6a-4e3a-b5a9-c9132a6a49e5';
    const filePath = path.join(dir, 'jetbox_summaries_proto.pb');
    await writeFile(filePath, Buffer.concat([
      encodeField(1, conversationRecord(dropId)),
      encodeField(1, conversationRecord(keepId)),
    ]));

    const removed = await new AntigravitySessionsProvider().cleanupSession(dropId);

    assert.equal(removed, true);
    const text = (await readFile(filePath)).toString('latin1');
    assert.equal(text.includes(dropId), false);
    assert.ok(text.includes(keepId));
  } finally {
    if (previousRoot === undefined) delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
    else process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = previousRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a malformed protobuf is left untouched', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-pb-bad-'));
  try {
    const filePath = path.join(dir, 'jetbox_summaries_proto.pb');
    const original = Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x01, 0x02]);
    await writeFile(filePath, original);

    const pruned = pruneAntigravitySummaryRecords(filePath, new Set(['some-id']));

    assert.equal(pruned, false);
    assert.deepEqual(await readFile(filePath), original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pruning conversation pointers removes only the deleted workspace entries', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-cache-'));
  try {
    const filePath = path.join(dir, 'last_conversations.json');
    const dropId = '197c5eb5-4626-478c-a002-693bed71c98a';
    const keepId = 'd1dc89e8-2b6a-4e3a-b5a9-c9132a6a49e5';
    await writeFile(filePath, JSON.stringify({
      'E:\\Projects': keepId,
      'C:\\Temp\\test': dropId,
    }));

    const pruned = pruneAntigravityConversationPointers(filePath, new Set([dropId]));

    assert.equal(pruned, true);
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, string>;
    assert.deepEqual(parsed, { 'E:\\Projects': keepId });

    // A second pass has nothing left to change.
    assert.equal(pruneAntigravityConversationPointers(filePath, new Set([dropId])), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pruning conversation metadata removes only deleted conversation entries and tolerates corrupt JSON', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-meta-'));
  try {
    const filePath = path.join(dir, 'conversation_metadata.json');
    const dropId = 'a1281365-4008-43d1-a38d-651ff5a10c7e';
    const keepId = 'd1dc89e8-2b6a-4e3a-b5a9-c9132a6a49e5';
    await writeFile(filePath, JSON.stringify({
      conversations: {
        [keepId]: { summary: { ID: keepId, Title: 'Keep' }, is_internal: false },
        [dropId]: { summary: { ID: dropId, Title: 'Plan bot follow-ups in JSON' }, is_internal: false },
      },
      extra: true,
    }));

    assert.equal(pruneAntigravityConversationMetadata(filePath, new Set([dropId])), true);
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as {
      conversations: Record<string, unknown>;
      extra: boolean;
    };
    assert.deepEqual(Object.keys(parsed.conversations), [keepId]);
    assert.equal(parsed.extra, true);
    assert.equal(pruneAntigravityConversationMetadata(filePath, new Set([dropId])), false);

    // Corrupt JSON fails open without throwing or clobbering the file.
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      await writeFile(filePath, '{not valid json');
      assert.equal(pruneAntigravityConversationMetadata(filePath, new Set([dropId])), false);
    } finally {
      console.warn = originalWarn;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanupSession also removes auxiliary FTS and parent rows from conversation_summaries.db', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-fts-cleanup-'));
  const previousRoot = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = dir;

  try {
    const dbPath = path.join(dir, 'conversation_summaries.db');
    const dropId = '7218c364-5a41-4638-b1a8-a1b67658dbea';
    const keepId = '8f27aa66-08c6-4cb1-a25a-5d9efe7143e6';
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);
        CREATE TABLE conversations_fts (conversation_id TEXT, title TEXT);
        CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
      `);
      db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(dropId, 'Consolidate');
      db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(keepId, 'Keep');
      db.prepare('INSERT INTO conversations_fts (conversation_id, title) VALUES (?, ?)').run(dropId, '/plan consolidator');
      db.prepare('INSERT INTO conversations_fts (conversation_id, title) VALUES (?, ?)').run(keepId, 'normal chat');
      db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(dropId, 'parent-1');
      db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(keepId, 'parent-2');
    } finally {
      db.close();
    }

    const provider = new AntigravitySessionsProvider();
    const removed = await provider.cleanupSession(dropId);
    assert.equal(removed, true);

    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const summaryIds = (checkDb.prepare('SELECT conversation_id FROM conversation_summaries').all() as Array<{ conversation_id: string }>).map((r) => r.conversation_id);
      const ftsIds = (checkDb.prepare('SELECT conversation_id FROM conversations_fts').all() as Array<{ conversation_id: string }>).map((r) => r.conversation_id);
      const parentIds = (checkDb.prepare('SELECT conversation_id FROM conversation_parents').all() as Array<{ conversation_id: string }>).map((r) => r.conversation_id);
      assert.deepEqual(summaryIds, [keepId]);
      assert.deepEqual(ftsIds, [keepId]);
      assert.deepEqual(parentIds, [keepId]);
    } finally {
      checkDb.close();
    }
  } finally {
    if (previousRoot === undefined) delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
    else process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = previousRoot;
    await rm(dir, { recursive: true, force: true });
  }
});
