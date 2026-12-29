import assert from 'node:assert/strict';
import test from 'node:test';

import { createWeixinLoginService } from '../im-weixin-login.service.js';

type Deps = Parameters<typeof createWeixinLoginService>[0];
type Login = Awaited<ReturnType<NonNullable<Deps['loadLogin']>>>;
const flush = () => new Promise(resolve => setImmediate(resolve));
const owner = { userId: 'own', accountId:'wx', token:'not-public', baseUrl:'https://example.invalid' };

function fixture(login: Login) {
  const saves: unknown[] = [];
  const deps = {
    canManage: () => true, loadLogin: async () => login,
    db: {createVerifiedOwnerConnection: () => ({connection_id:'connection',enabled:0})},
    credentials: {saveWeixinCredentials: (v: unknown) => { saves.push(v); return {credentialRef:'ref',credentialMask:'***'}; }},
    connectionManager: {},
  };
  return { service:createWeixinLoginService(deps as unknown as Deps), saves };
}

test('QR/PIN and verified grant require same web user and bot; only commit persists', async () => {
  let next!: () => void;
  const {service,saves} = fixture(async opts => {
    assert.equal(opts.bindOwnerMode,'self'); assert.equal(opts.verifyPin,true);
    opts.onQRCode('private-challenge');
    await new Promise<void>(r => { next = r; });
    assert.equal(await opts.onVerifyCode({signal:opts.signal,retry:false}),'0731');
    return owner;
  });
  const {id} = await service.start('b',1); await flush();
  assert.throws(() => service.status('b',2,id)); assert.throws(() => service.status('other',1,id));
  assert.throws(() => service.cancel('b',2,id));
  assert.equal(service.status('b',1,id).qr,'private-challenge');
  next(); await flush(); assert.equal(service.status('b',1,id).qr,undefined);
  assert.throws(() => service.pin('b',2,id,'0731'));
  service.pin('b',1,id,'0731'); assert.throws(() => service.pin('b',1,id,'0731'));
  await flush(); const result=service.status('b',1,id);
  assert.equal(result.phase,'verified'); assert.ok(!JSON.stringify(result).includes(owner.token));
  assert.equal(saves.length,0); assert.deepEqual(await service.commit('b',1,id),{connectionId:'connection'});
  assert.equal(saves.length,1); await assert.rejects(service.commit('b',1,id));
});
test('abandoned challenge cannot persist a late grant; missing owner never becomes verified', async () => {
  let done!: (v:typeof owner)=>void;
  const {service,saves}=fixture(() => new Promise(r => {done=r;}));
  const {id}=await service.start('b',1); service.cancel('b',1,id); done(owner); await flush();
  assert.throws(() => service.status('b',1,id)); assert.equal(saves.length,0);
  const missing=fixture(async () => ({...owner,userId:undefined}));
  const c=await missing.service.start('b',1); await flush();
  assert.equal(missing.service.status('b',1,c.id).phase,'failed'); await assert.rejects(missing.service.commit('b',1,c.id));
  missing.service.cancel('b',1,c.id);
});

test('a login that fails on its own logs the SDK error; an abandoned challenge stays silent', async (t) => {
  const warn = t.mock.method(console, 'warn');
  const failing = fixture(async () => { throw new Error('sdk exploded'); });
  const {id} = await failing.service.start('b',1); await flush();
  assert.equal(failing.service.status('b',1,id).phase,'failed');
  const logged = JSON.stringify(warn.mock.calls.map(call => call.arguments));
  assert.match(logged, /sdk exploded/);
  assert.doesNotMatch(logged, /not-public/);
  warn.mock.resetCalls();
  let fail!: (e:Error) => void;
  const cancelled = fixture(() => new Promise((_,rej) => {fail=rej;}));
  const k = await cancelled.service.start('b',1); cancelled.service.cancel('b',1,k.id);
  fail(new Error('cancelled')); await flush();
  assert.equal(warn.mock.calls.length,0);
});

test('Bot settings HTTP flow rejects absent identity, isolates QR, and consumes verification once', async () => {
  const {default:express} = await import('express');
  const {closeConnection,initializeDatabase,userDb,getConnection}=await import('@/modules/database/index.js');
  const previous=process.env.DATABASE_PATH;
  process.env.DATABASE_PATH=':memory:'; closeConnection(); await initializeDatabase();
  const installOwner=Number(userDb.createUser('installation-owner','test-hash').id);
  const other=Number(userDb.createUser('other-web-user','test-hash').id);
  assert.notEqual(installOwner,other);
  const {createImChannelsRouter,normalizeImConnectionId} = await import('../im-channels.routes.js');
  assert.equal(normalizeImConnectionId('  fixture-id  '),'fixture-id');
  assert.equal(normalizeImConnectionId(undefined),'');
  const login:Login = async opts => {
    opts.onQRCode('local-qr-fixture');
    await new Promise<void>(r => { release = r; });
    await opts.onVerifyCode({signal:opts.signal,retry:false});
    return owner;
  };
  let release!:()=>void;
  let saves=0;
  const app=express(); app.use(express.json());
  // Represents the already authenticated web principal supplied by the production router mount.
  app.use((req,_res,next) => { if(req.headers['x-test-principal']) Object.assign(req,{user:{id:Number(req.headers['x-test-principal'])}}); next(); });
  app.use('/api/im-channels',createImChannelsRouter({
    getHealthStatus: () => ({ status: 'enabled' }),
    db: {
      getConnectionById: (id: string) => id === 'example' ? { platform: 'weixin' } : null,
      listConnectionsByBotId: () => ['first', 'second'].map(connection_id => ({
        connection_id, platform: 'weixin', allowed_channel_ids_json: '[]',
      })),
      createVerifiedOwnerConnection: () => ({ connection_id: 'created', enabled: 0 }),
    },
    credentials:{saveWeixinCredentials:()=>{saves++; return {credentialRef:'private',credentialMask:'***'};}},
    connectionManager:{}, weixinLogin:{loadLogin:async()=>login,canManage:()=>true},
  } as unknown as Parameters<typeof createImChannelsRouter>[0]));
  app.use((err:{statusCode?:number},_req: import('express').Request,res: import('express').Response,_next: import('express').NextFunction) => {
    res.status(err.statusCode ?? 500).json({error:'request failed'});
  });
  const server=app.listen(0,'127.0.0.1'); await new Promise<void>(resolve=>server.once('listening',resolve));
  const port=(server.address() as {port:number}).port;
  const url='http://127.0.0.1:'+port+'/api/im-channels/bots/b/weixin/login';
  const read = async (response:Response) => (await response.json()) as {connections?:unknown[];qr?:string;phase?:string;id:string};
  const call=(path:string,method:string,who?:number,body?:unknown)=>fetch(url+path,{method,headers:{'content-type':'application/json',...(who?{'x-test-principal':String(who)}:{})},body:body===undefined?undefined:JSON.stringify(body)});
  try {
    assert.equal((await call('','POST')).status,401);
    // A synthetic/platform-style request has no independently authenticated principal.
    const prefix=url.split('/bots/')[0];
    assert.equal((await fetch(prefix+'/connections/example/issues')).status,404);
    assert.deepEqual((await read(await fetch(prefix+'/bots/b/connections'))).connections,[]);
    const stranger={headers:{'x-test-principal':String(other)}};
    assert.equal((await fetch(prefix+'/connections/example/issues',stranger)).status,404);
    assert.equal((await fetch(prefix+'/connections/example',{...stranger,method:'DELETE'})).status,404);
    assert.deepEqual((await read(await fetch(prefix+'/bots/b/connections',stranger))).connections,[]);

    assert.equal(userDb.isActiveInstallationOwner(installOwner),true);
    getConnection().prepare('UPDATE users SET is_active=0 WHERE id=?').run(installOwner);
    assert.equal(userDb.isActiveInstallationOwner(installOwner),false);
    assert.equal(userDb.isActiveInstallationOwner(other),false);
    assert.deepEqual((await read(await fetch(prefix+'/bots/b/connections',stranger))).connections,[]);
    getConnection().prepare('UPDATE users SET is_active=1 WHERE id=?').run(installOwner);
    const start=await call('','POST',1,{}); assert.equal(start.status,201);
    const {id}=await read(start); const path='/'+id;
    const qr=await call(path,'GET',1); assert.match(qr.headers.get('cache-control')!,/no-store/); assert.equal((await read(qr)).qr,'local-qr-fixture');
    assert.equal((await call(path,'GET',2)).status,404);
    release(); await flush(); assert.equal((await read(await call(path,'GET',1))).phase,'pin');
    assert.equal((await call(path+'/pin','POST',1,{pin:'1234'})).status,200);
    assert.equal((await call(path+'/pin','POST',1,{pin:'1234'})).status,409); assert.equal(saves,0);
    assert.equal((await call(path+'/commit','POST',1)).status,200); assert.equal(saves,1);
    assert.equal((await call(path+'/commit','POST',1)).status,404);
    // Deleting the verified owner binding of a Weixin connection must be rejected even for the owner.
    const ownerHeaders = { headers: { 'x-test-principal': String(installOwner) } };
    const visible = await read(await fetch(prefix+'/bots/b/connections', ownerHeaders));
    assert.ok(visible.connections);
    assert.equal(visible.connections.length, 2);
    assert.equal((await fetch(prefix+'/connections/example/bindings/b1', { ...ownerHeaders, method: 'DELETE' })).status, 400);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve())); closeConnection();
    if(previous===undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH=previous;
  }
});

test('PIN retry flag is surfaced to caller and cleared after resubmission', async () => {
  const { service } = fixture(async opts => {
    const first = await opts.onVerifyCode({ signal: opts.signal, retry: false });
    assert.equal(first, '1111');
    const second = await opts.onVerifyCode({ signal: opts.signal, retry: true });
    assert.equal(second, '2222');
    return owner;
  });
  const { id } = await service.start('b', 1);
  await flush();
  assert.equal(service.status('b', 1, id).phase, 'pin');
  assert.equal(service.status('b', 1, id).pinRetry, undefined);
  service.pin('b', 1, id, '1111');
  await flush();
  const retryView = service.status('b', 1, id);
  assert.equal(retryView.phase, 'pin');
  assert.equal(retryView.pinRetry, true);
  service.pin('b', 1, id, '2222');
  await flush();
  assert.equal(service.status('b', 1, id).phase, 'verified');
  service.cancel('b', 1, id);
});
