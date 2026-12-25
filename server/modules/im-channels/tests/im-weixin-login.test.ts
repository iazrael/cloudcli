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
    db: {createWeixinOwnerConnection: () => ({connection_id:'connection',enabled:0})},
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
