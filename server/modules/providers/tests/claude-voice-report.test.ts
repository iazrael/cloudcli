import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createVoiceReportTool } from '../list/claude/claude-voice-report.js';
test('Claude SDK built-in server speaks real MCP over linked transports; denial is not bypassed', async () => {
  let allowed = true;
  let accepted = '';
  const local = createVoiceReportTool((text) => {
    if (!allowed || accepted) return false;
    accepted = text;
    return true;
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'acceptance', version: '1' });
  await local.instance.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ['report_voice_summary'],
    );
    const call = () => client.callTool({ name: 'report_voice_summary', arguments: { text: '构建通过。' } });
    allowed = false;
    assert.equal((await call()).isError, true);
    allowed = true;
    assert.equal((await call()).isError, false);
    assert.equal(accepted, '构建通过。');
    assert.equal((await call()).isError, true);
  } finally {
    await client.close();
    await local.instance.close();
  }
});
