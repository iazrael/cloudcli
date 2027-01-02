import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildLookupMap,
  extractFirstValidJsonlData,
  readNewlineDelimitedLines,
  readPositiveNumber,
} from '@/shared/utils.js';

const LINE_SEPARATOR = '\u2028';
const PARAGRAPH_SEPARATOR = '\u2029';

async function withTempFile(content: string, run: (filePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'newline-lines-'));
  try {
    const filePath = path.join(directory, 'rows.jsonl');
    await writeFile(filePath, content, 'utf8');
    await run(filePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function collectLines(filePath: string, highWaterMark?: number): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readNewlineDelimitedLines(createReadStream(filePath, { highWaterMark }))) {
    lines.push(line);
  }
  return lines;
}

test('a row with a Unicode line or paragraph separator stays one line', async () => {
  const first = JSON.stringify({ text: `line one${LINE_SEPARATOR}line two` });
  const second = JSON.stringify({ text: `first${PARAGRAPH_SEPARATOR}second` });

  await withTempFile(`${first}\n${second}\n`, async (filePath) => {
    const lines = await collectLines(filePath);
    assert.deepEqual(lines, [first, second]);
    assert.equal(JSON.parse(lines[0]).text, `line one${LINE_SEPARATOR}line two`);
  });
});

test('lines end at LF, CRLF, or standalone CR, blank lines are kept, and multi-byte chunks stay intact', async () => {
  const row = JSON.stringify({ text: `é${LINE_SEPARATOR}日本語`.repeat(100) });
  await withTempFile(`${row}\r\n\n{"b":2}\r{"c":3}`, async (filePath) => {
    assert.deepEqual(await collectLines(filePath, 7), [row, '', '{"b":2}', '{"c":3}']);
  });
});

test('a CRLF split across chunks ends one line and a missing file propagates ENOENT', async () => {
  async function* feed() {
    yield '{"a":1}\r';
    yield '\n{"b":2}\r';
    yield '\n';
    yield '{"c":3}\r';
  }
  const lines: string[] = [];
  for await (const line of readNewlineDelimitedLines(feed())) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
  await assert.rejects(collectLines(path.join(os.tmpdir(), 'no-such-dir-newline-test', 'rows.jsonl')), { code: 'ENOENT' });
});

test('session indexer helpers preserve rows containing U+2028', async () => {
  const row = JSON.stringify({
    type: 'user',
    sessionId: 'session-1',
    cwd: '/workspace/demo',
    message: { role: 'user', content: `pasted${LINE_SEPARATOR}text` },
  });
  await withTempFile(`${row}\n`, async (filePath) => {
    const found = await extractFirstValidJsonlData(filePath, (parsed) => {
      const record = parsed as { cwd?: string };
      return typeof record.cwd === 'string' ? record.cwd : null;
    });
    assert.equal(found, '/workspace/demo');
    const lookup = await buildLookupMap(filePath, 'sessionId', 'cwd');
    assert.equal(lookup.get('session-1'), '/workspace/demo');
  });
});

test('readJsonlRows skips unreadable files and rethrows unexpected runtime errors', async () => {
  const missingPath = path.join(os.tmpdir(), 'no-such-dir-jsonl-rows', 'rows.jsonl');
  assert.equal((await buildLookupMap(missingPath, 'id', 'value')).size, 0);
  assert.equal(await extractFirstValidJsonlData(missingPath, (row) => row), null);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-rows-dir-'));
  try {
    assert.equal((await buildLookupMap(dir, 'id', 'value')).size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  await withTempFile('{"id":"1","value":"ok"}\n', async (filePath) => {
    const originalParse = JSON.parse;
    JSON.parse = () => {
      throw new TypeError('unexpected JSON.parse failure');
    };
    try {
      await assert.rejects(
        buildLookupMap(filePath, 'id', 'value'),
        { name: 'TypeError', message: 'unexpected JSON.parse failure' },
      );
    } finally {
      JSON.parse = originalParse;
    }
  });
});

test('readPositiveNumber accepts finite positive numbers and rejects zero, negatives, and non-numbers', () => {
  assert.equal(readPositiveNumber(1), 1);
  assert.equal(readPositiveNumber(42.5), 42.5);
  assert.equal(readPositiveNumber(0), undefined);
  assert.equal(readPositiveNumber(-5), undefined);
  assert.equal(readPositiveNumber(Number.NaN), undefined);
  assert.equal(readPositiveNumber(Number.POSITIVE_INFINITY), undefined);
  assert.equal(readPositiveNumber('42'), undefined);
  assert.equal(readPositiveNumber(null), undefined);
});
