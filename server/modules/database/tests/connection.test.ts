import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/index.js';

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

test('an in-memory connection keeps journal_mode memory but still gets the busy timeout', () => {
  withInMemoryDatabasePath(() => {
    const db = getConnection();

    assert.equal(db.pragma('journal_mode', { simple: true }), 'memory');
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  });
});
