import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  beginAntigravityAccountObservation,
  readAntigravityAccountObservation,
} from '../list/antigravity/antigravity-account-observation.js';
import { AntigravityAcpSessionManager } from '../list/antigravity/antigravity-acp-session-manager.js';
import { AntigravityProviderAuth } from '../list/antigravity/antigravity-auth.provider.js';
import { clearEnginePathCache } from '../list/antigravity/antigravity-engine-path.js';

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { process.stdout.write('fixture-version'); process.exit(0); }
if (process.argv.includes('login') && process.argv.includes('--status')) {
  if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) {
    process.stdout.write('SSH env leaked into agy login --status');
    process.exit(0);
  }
  process.stdout.write(process.env.ACCOUNT_FIXTURE_OUTCOME === 'success'
    ? 'Signed in as live@example.test (Google OAuth).'
    : 'Unrelated output: other@example.test');
  process.exit(0);
}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const frame = JSON.parse(line);
  fs.appendFileSync(process.env.ACCOUNT_FIXTURE_LOG, frame.method + '\\n');
  const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: frame.id, ...payload }) + '\\n');
  if (frame.method === 'initialize') send({result:{protocolVersion:1}});
  else if (frame.method === 'session/new') {
    if (process.env.ACCOUNT_FIXTURE_OUTCOME === 'auth') send({error:{code:-32000,message:'Authentication required'}});
    else if (process.env.ACCOUNT_FIXTURE_OUTCOME === 'transient') send({error:{code:-32000,message:'quota unavailable'}});
    else send({result:{sessionId:'fixture-conversation',_meta:{antigravity:{tier:{name:'Google AI Pro'},secret:'never returned'}}}});
  }
});
`;

async function fixture<T>(body: (fixture: { root: string; engine: string; token: string; log: string }) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-observation-'));
  const engine = path.join(root, 'agy');
  const token = path.join(root, 'antigravity-oauth-token');
  const log = path.join(root, 'calls.log');
  const env = {
    CLOUDCLI_ANTIGRAVITY_DATA_DIR: root,
    CLOUDCLI_ANTIGRAVITY_PATH: engine,
    CLOUDCLI_ANTIGRAVITY_SKIP_CREDENTIAL_STORE: '1',
    ACCOUNT_FIXTURE_LOG: log,
    ACCOUNT_FIXTURE_OUTCOME: 'success',
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  clearEnginePathCache();
  try {
    await fs.writeFile(engine, stub, { mode: 0o755 });
    await fs.writeFile(token, JSON.stringify({ email: 'fixture@example.test', refresh_token: 'synthetic' }));
    return await body({ root, engine, token, log });
  } finally {
    clearEnginePathCache();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('status reads passive real session evidence without opening extra conversations, and distinguishes auth from generic failure', async () => {
  await fixture(async ({ root, engine, log }) => {
    const auth = new AntigravityProviderAuth();
    const createManager = () => new AntigravityAcpSessionManager({onSessionExit() {}}, engine);
    let manager = createManager();
    try {
      const statuses = await Promise.all(Array.from({length: 20}, () => auth.getStatus()));
      assert.ok(statuses.every(status => status.antigravityAccount?.state === 'stored' && status.authenticated));
      await assert.rejects(fs.readFile(log), { code: 'ENOENT' });

      await manager.acquire('verified', {cwd: root});
      const verified = await auth.getStatus();
      assert.equal(verified.authenticated, true);
      assert.equal(verified.antigravityAccount?.state, 'verified');
      assert.equal(verified.antigravityAccount?.tier, 'Google AI Pro');
      assert.equal(verified.email, 'fixture@example.test');
      assert.doesNotMatch(JSON.stringify(verified), /synthetic|never returned/);
      await Promise.all(Array.from({length: 20}, () => auth.getStatus()));
      assert.equal(await fs.readFile(log, 'utf8'), 'initialize\nsession/new\n');
      await manager.destroyAll();

      manager = createManager();
      process.env.ACCOUNT_FIXTURE_OUTCOME = 'transient';
      await assert.rejects(manager.acquire('transient', {cwd: root}), /quota unavailable/);
      const unknown = await auth.getStatus();
      assert.equal(unknown.authenticated, true, 'fallback locally valid, not sign-out');
      assert.equal(unknown.antigravityAccount?.state, 'unknown');
      assert.equal(unknown.antigravityAccount?.tier, 'Google AI Pro');
      assert.equal(unknown.antigravityAccount?.tierExpiresAt, verified.antigravityAccount?.tierExpiresAt);
      await manager.destroyAll();

      manager = createManager();
      process.env.ACCOUNT_FIXTURE_OUTCOME = 'auth';
      await assert.rejects(manager.acquire('auth-required', {cwd: root}), /Authentication required/);
      const required = await auth.getStatus();
      assert.equal(required.authenticated, false);
      assert.equal(required.antigravityAccount?.state, 'auth_required');
      assert.equal(required.antigravityAccount?.tier, undefined);
      assert.equal(required.email, null);
      assert.doesNotMatch(JSON.stringify(required), /synthetic/);
    } finally {
      await manager.destroyAll();
    }
  });
});

test('observations reject stale accounts, concurrent stale results, opaque plan values and expired evidence', async () => {
  await fixture(async ({ engine, token }) => {
    const old = beginAntigravityAccountObservation(engine);
    const recent = beginAntigravityAccountObservation(engine);
    recent.succeeded({_meta:{antigravity:{tier:{name:'Recent Plan'}}}});
    old.succeeded({_meta:{antigravity:{tier:{name:'Old Plan'}}}});
    assert.equal(readAntigravityAccountObservation(engine)?.tier, 'Recent Plan');

    // Credentials can be replaced during an in-flight request.
    const changing = beginAntigravityAccountObservation(engine);
    await fs.writeFile(token, JSON.stringify({email: 'new@example.test', refresh_token: 'different-synthetic'}));
    changing.succeeded({_meta:{antigravity:{tier:{name:'Old Plan'}}}});
    assert.equal(readAntigravityAccountObservation(engine), undefined);

    const opaque = beginAntigravityAccountObservation(engine);
    opaque.succeeded({_meta:{antigravity:{tier:{name:'private@example.test'}}}});
    assert.equal(readAntigravityAccountObservation(engine)?.state, 'verified');
    assert.equal(readAntigravityAccountObservation(engine)?.tier, undefined);

    const valid = beginAntigravityAccountObservation(engine);
    valid.succeeded({_meta:{antigravity:{tier:{name:'New Plan'}}}});
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 5 * 60_000;
      assert.equal(readAntigravityAccountObservation(engine)?.state, 'stored');
      assert.equal(readAntigravityAccountObservation(engine)?.tier, 'New Plan');
      const expiry = readAntigravityAccountObservation(engine)?.tierExpiresAt;
      beginAntigravityAccountObservation(engine).succeeded({});
      assert.equal(readAntigravityAccountObservation(engine)?.tierExpiresAt, expiry);
      Date.now = () => realNow() + 24 * 60 * 60_000;
      assert.equal(readAntigravityAccountObservation(engine), undefined);
    } finally {
      Date.now = realNow;
    }

    // An opaque token file can preserve legacy login compatibility, but
    // cannot tie an account-specific plan to the current credential.
    await fs.writeFile(token, 'opaque-token-file');
    beginAntigravityAccountObservation(engine).succeeded({_meta:{antigravity:{tier:{name:'Unscoped Plan'}}}});
    const opaqueStatus = await new AntigravityProviderAuth().getStatus();
    assert.equal(opaqueStatus.antigravityAccount?.state, 'stored');
    assert.equal(opaqueStatus.antigravityAccount?.tier, undefined);

    await fs.rm(token);
    const keychainOnly = beginAntigravityAccountObservation(engine);
    keychainOnly.succeeded({_meta:{antigravity:{tier:{name:'Unscoped Plan'}}}});
    assert.equal(readAntigravityAccountObservation(engine), undefined);
  });
});

test('account details accept only an explicit signed-in email from login --status', async () => {
  const prevSsh = process.env.SSH_CONNECTION;
  process.env.SSH_CONNECTION = '10.0.0.1 54321 10.0.0.2 22';
  try {
    await fixture(async ({ token }) => {
      await fs.writeFile(token, JSON.stringify({refresh_token: 'synthetic'}));
      const auth = new AntigravityProviderAuth();
      assert.equal((await auth.getStatus()).email, null);
      const result = await auth.getAccountDetails();
      assert.equal(result.email, 'live@example.test');
      assert.ok(result.expiresAt && result.expiresAt > Date.now());
      process.env.ACCOUNT_FIXTURE_OUTCOME = 'transient';
      assert.deepEqual(await auth.getAccountDetails(), result);
      await fs.writeFile(token, JSON.stringify({refresh_token: 'different-synthetic'}));
      assert.deepEqual(await auth.getAccountDetails(), {});
    });
  } finally {
    if (prevSsh === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = prevSsh;
  }
});
