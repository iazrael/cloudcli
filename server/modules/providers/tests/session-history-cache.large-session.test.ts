import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import type { FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';

function largeHistoryResult(contentLength: number): FetchHistoryResult {
  const message = {
    id: 'large-user',
    sessionId: 'session',
    timestamp: '2026-01-01T00:00:00.000Z',
    provider: 'claude',
    kind: 'text',
    role: 'user',
    content: 'x'.repeat(contentLength),
  } as NormalizedMessage;

  return { messages: [message], total: 1, hasMore: false, offset: 0, limit: null };
}

test('the default cache budget retains one very large normalized history', async () => {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-history-cache-large-'));
  const transcriptPath = path.join(tempDirectory, 'session.jsonl');
  await writeFile(transcriptPath, '{"type":"user"}\n', 'utf8');
  try {
    const cache = createSessionHistoryCache();
    let loads = 0;
    // Serialized payload ~17.8 MB, retained estimate ~35.6 MB: over the old
    // 32 MB budget, within the current 64 MB one.
    const loadFull = async () => {
      loads += 1;
      return largeHistoryResult(17 * 1024 * 1024);
    };

    const first = await cache.getFullHistory({ sessionId: 'huge', transcriptPath, loadFull });
    const second = await cache.getFullHistory({ sessionId: 'huge', transcriptPath, loadFull });

    assert.equal(loads, 1);
    assert.equal(second, first);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
