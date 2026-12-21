import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, isInMemoryDatabasePath } from '@/modules/database/index.js';

async function withFileDatabasePath(runTest: () => void): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'connection-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

function withInMemoryDatabasePath(runTest: () => void): void {
  const previousDatabasePath = process.env.DATABASE_PATH;

  closeConnection();
  process.env.DATABASE_PATH = ':memory:';

  try {
    runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
  }
}

test('a file-backed connection runs WAL with a 5s busy timeout', async () => {
  await withFileDatabasePath(() => {
    const db = getConnection();

    assert.equal(String(db.pragma('journal_mode', { simple: true })).toLowerCase(), 'wal');
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  });
});

test('an in-memory connection keeps journal_mode memory, gets busy timeout, and never writes a :memory: file to cwd', () => {
  const literalMemoryPath = path.join(process.cwd(), ':memory:');
  assert.equal(existsSync(literalMemoryPath), false);

  withInMemoryDatabasePath(() => {
    const db = getConnection();

    assert.equal(db.pragma('journal_mode', { simple: true }), 'memory');
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  });

  assert.equal(existsSync(literalMemoryPath), false);
  assert.equal(isInMemoryDatabasePath(':memory:'), true);
  assert.equal(isInMemoryDatabasePath('file::memory:?cache=shared'), true);
  assert.equal(isInMemoryDatabasePath('file:memdb1?mode=memory&cache=shared'), true);
  assert.equal(isInMemoryDatabasePath('/tmp/auth.db'), false);
});
