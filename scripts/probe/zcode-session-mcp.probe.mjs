/**
 * Phase 1.0 probe: verify whether ZCode `app-server` supports per-session
 * HTTP MCP injection with isolated Authorization headers and zero persistence
 * of secrets in session storage / events / stderr.
 *
 * Usage: node scripts/probe/zcode-session-mcp.probe.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const ENGINE_PATH = '/Users/azrael/.zcode/runtime/current/agent/zcode.cjs';
const TOKEN_A = 'PROBE_SECRET_TOKEN_ALPHA_9f8e7d6c5b4a';
const TOKEN_B = 'PROBE_SECRET_TOKEN_BETA_1a2b3c4d5e6f';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-mcp-probe-'));
const storageDir = path.join(tmpRoot, 'storage');
const workspaceDir = path.join(tmpRoot, 'workspace');
fs.mkdirSync(storageDir, { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });

const requests = [];

const mcpServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const auth = req.headers.authorization ?? null;
    let parsed = null;
    try { parsed = body ? JSON.parse(body) : null; } catch { parsed = body; }
    requests.push({ method: req.method, url: req.url, auth, rpcMethod: parsed?.method ?? null });

    if (req.method === 'POST' && parsed && typeof parsed === 'object') {
      if (parsed.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'probe-mcp', version: '1.0.0' },
          },
        }));
        return;
      }
      if (parsed.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (parsed.method === 'tools/list') {
        const tag = auth === `Bearer ${TOKEN_A}` ? 'alpha' : auth === `Bearer ${TOKEN_B}` ? 'beta' : 'unknown';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          result: {
            tools: [{
              name: `probe_ping_${tag}`,
              description: 'Probe tool',
              inputSchema: { type: 'object', properties: {} },
            }],
          },
        }));
        return;
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, result: {} }));
  });
});

function scanForSecrets(dir, secrets) {
  const hits = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        try {
          const buf = fs.readFileSync(full);
          const text = buf.toString('utf8');
          for (const secret of secrets) {
            if (text.includes(secret)) {
              hits.push({ file: path.relative(dir, full), secret: secret.slice(0, 22) + '...' });
            }
          }
        } catch {
          // ignore unreadable
        }
      }
    }
  };
  walk(dir);
  return hits;
}

await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
const { port } = mcpServer.address();
const mcpUrl = `http://127.0.0.1:${port}/mcp/execution`;

const child = spawn('node', [ENGINE_PATH, 'app-server'], {
  env: {
    ...process.env,
    ZCODE_STORAGE_DIR: storageDir,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stderrBuf = '';
child.stderr.on('data', (chunk) => {
  const s = chunk.toString('utf8');
  stderrBuf += s;
  process.stderr.write('[zcode stderr] ' + s);
});

const pending = new Map();
const notifications = [];
let nextId = 1;

const rl = readline.createInterface({ input: child.stdout });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch {
    console.log('[zcode non-json]', trimmed.slice(0, 200));
    return;
  }
  if ('id' in msg && 'method' in msg) {
    // Server-initiated request from ZCode engine
    if (msg.method === 'session/requestRuntimePreferences') {
      child.stdin.write(`${JSON.stringify({ id: msg.id, result: { nativeSearchEnhancementsEnabled: false } })}\n`);
    } else {
      child.stdin.write(`${JSON.stringify({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } })}\n`);
    }
    return;
  }
  if (typeof msg.id === 'number' && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
    return;
  }
  notifications.push(msg);
});

const request = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => {
    pending.delete(id);
    reject(new Error(`Timeout waiting for ${method}`));
  }, timeoutMs);
  pending.set(id, {
    resolve: (val) => { clearTimeout(timer); resolve(val); },
    reject: (err) => { clearTimeout(timer); reject(err); },
  });
  child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
});

try {
  const workspace = { workspacePath: workspaceDir, workspaceKey: workspaceDir };

  console.log('1) Creating session A with TOKEN_A...');
  const resA = await request('session/create', {
    workspace,
    mcpServers: [{
      name: 'cloudcli-execution',
      type: 'http',
      url: mcpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${TOKEN_A}` }],
      isolation: 'session',
      alwaysLoad: true,
    }],
  });
  const sidA = resA?.sessionId ?? resA?.session?.id;
  console.log('   session A:', sidA);

  console.log('2) Creating session B with TOKEN_B...');
  const resB = await request('session/create', {
    workspace,
    mcpServers: [{
      name: 'cloudcli-execution',
      type: 'http',
      url: mcpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${TOKEN_B}` }],
      isolation: 'session',
      alwaysLoad: true,
    }],
  });
  const sidB = resB?.sessionId ?? resB?.session?.id;
  console.log('   session B:', sidB);

  console.log('3) Creating session C with NO execution MCP...');
  const resC = await request('session/create', {
    workspace,
  });
  const sidC = resC?.sessionId ?? resC?.session?.id;
  console.log('   session C:', sidC);

  console.log('4) Triggering mcp/list for A, B, C (if supported)...');
  for (const [label, sid, token] of [['A', sidA, TOKEN_A], ['B', sidB, TOKEN_B], ['C', sidC, null]]) {
    try {
      const mcpServers = token
        ? [{
          name: 'cloudcli-execution',
          type: 'http',
          url: mcpUrl,
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
          isolation: 'session',
          alwaysLoad: true,
        }]
        : undefined;
      const listRes = await request('mcp/list', {
        workspace,
        ...(mcpServers ? { mcpServers } : {}),
        mode: 'connect',
      }, 15000);
      console.log(`   mcp/list(${label}) keys:`, Object.keys(listRes ?? {}), 'servers:', JSON.stringify(listRes?.servers ?? listRes).slice(0, 400));
    } catch (err) {
      console.log(`   mcp/list(${label}) error:`, err.message);
    }
  }

  // Wait briefly for async MCP connects
  await new Promise((r) => setTimeout(r, 1500));

  console.log('5) HTTP requests observed by probe MCP server:');
  console.log(JSON.stringify(requests, null, 2));

  console.log('6) Secret scan in ZCODE_STORAGE_DIR:');
  const storageHits = scanForSecrets(storageDir, [TOKEN_A, TOKEN_B]);
  console.log('   storage hits:', storageHits);

  console.log('7) Secret scan in notifications & stderr:');
  const notifStr = JSON.stringify(notifications);
  console.log('   notification contains A/B:', notifStr.includes(TOKEN_A), notifStr.includes(TOKEN_B));
  console.log('   stderr contains A/B:', stderrBuf.includes(TOKEN_A), stderrBuf.includes(TOKEN_B));
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  if (!child.killed) child.kill('SIGKILL');
  mcpServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
