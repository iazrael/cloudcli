import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { probeCliVersion, runCliVersionProbe } from '@/shared/utils.js';

test('concurrent version readers share one asynchronous child without blocking the event loop', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-cli-version-'));
  try {
    const script = path.join(dir, 'version.cjs');
    const count = path.join(dir, 'calls');
    await writeFile(script, `require('node:fs').appendFileSync(${JSON.stringify(count)}, 'x');setTimeout(()=>console.log('fixture 1.2.3'),200)`);
    let timerRan = false;
    const first = probeCliVersion(process.execPath, [script]);
    setTimeout(() => { timerRan = true; }, 0);
    const second = probeCliVersion(process.execPath, [script]);
    assert.ok(first instanceof Promise, 'version probes must not synchronously block the gateway');
    const [a,b] = await Promise.all([first,second]);
    assert.equal(timerRan, true);
    assert.deepEqual(a, { installed: true, exitCode: 0, version: '1.2.3' });
    assert.deepEqual(a,b);
    assert.equal(await readFile(count,'utf8'),'x','one concurrent probe, not two child processes');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('an unrelated real provider API request finishes while a cold CLI version probe is waiting', { skip: process.platform === 'win32' }, async () => {
  const { chmod } = await import('node:fs/promises');
  const { default: express } = await import('express');
  const { default: providerRouter } = await import('@/modules/providers/provider.routes.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-cli-route-'));
  const cliPath = path.join(dir, 'claude-fixture');
  const marker = path.join(dir, 'started');
  const release = path.join(dir, 'release');
  const previousCli = process.env.CLAUDE_CLI_PATH;
  const previousSkip = process.env.CLOUDCLI_SKIP_KEYCHAIN;
  let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
  try {
    await writeFile(cliPath, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)},'');
const fs=require('node:fs');
const interval=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(interval);console.log('2.1.123');}},5);
setTimeout(()=>{clearInterval(interval);process.exit(2);},4500).unref();
`);
    await chmod(cliPath,0o755);
    process.env.CLAUDE_CLI_PATH=cliPath;
    process.env.CLOUDCLI_SKIP_KEYCHAIN='1';
    server=express().use('/api/providers',providerRouter).listen(0,'127.0.0.1');
    await new Promise<void>(resolve => server!.once('listening', resolve));
    const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/providers';
    let slowDone=false;
    const slow=fetch(base+'/claude/auth/status').then(async(r)=>{
      const body=await r.json();slowDone=true;return body;
    });
    for(let i=0;i<400;i++){
      try{await readFile(marker);break;}catch{await new Promise(r=>setTimeout(r,5));}
    }
    assert.equal(await readFile(marker,'utf8'),'');
    const fast=await fetch(base+'/capabilities');
    assert.equal(fast.status,200);
    assert.equal(slowDone,false,'the unrelated request must not wait for the CLI');
    await writeFile(release,'');
    const body=await slow as {data?:{installedVersion?:string}};
    assert.equal(body.data?.installedVersion,'2.1.123');
  } finally {
    await writeFile(release,'').catch(()=>undefined);
    if(server) await new Promise<void>(r=>server!.close(()=>r()));
    if(previousCli===undefined)delete process.env.CLAUDE_CLI_PATH;else process.env.CLAUDE_CLI_PATH=previousCli;
    if(previousSkip===undefined)delete process.env.CLOUDCLI_SKIP_KEYCHAIN;else process.env.CLOUDCLI_SKIP_KEYCHAIN=previousSkip;
    await rm(dir,{recursive:true,force:true});
  }
});

test('a cleared engine resolver discards an older async probe result', async () => {
  const { createCliEnginePathResolver } = await import('@/modules/providers/shared/engine-path/cli-engine-path.js');
  const previous = process.env.CLOUDCLI_TEST_ASYNC_ENGINE;
  process.env.CLOUDCLI_TEST_ASYNC_ENGINE='/fixture/old';
  const pending: Array<(value:any)=>void>=[];
  const resolver=createCliEnginePathResolver({
    envVars:['CLOUDCLI_TEST_ASYNC_ENGINE'], whichBinary:'fixture', logTag:'[fixture]',
    platformCandidates:{},isValidPath:()=>true,eagerVersionProbe:true,
    versionProbe:{invocations:[enginePath=>({command:enginePath,args:['--version']})],timeoutMs:5000,parse:o=>o},
  },{probeVersion:async()=>new Promise(resolve=>pending.push(resolve))});
  try{
    resolver.tryResolveEnginePath();
    const old=resolver.waitForVersionProbe();
    await new Promise<void>(r=>setImmediate(r));
    process.env.CLOUDCLI_TEST_ASYNC_ENGINE='/fixture/new';
    resolver.clearEnginePathCache();
    resolver.tryResolveEnginePath();
    const fresh=resolver.waitForVersionProbe();
    await new Promise<void>(r=>setImmediate(r));
    assert.equal(pending.length,2);
    pending[1]({status:0,stdout:'2.0.0',stderr:'',failed:false,timedOut:false});
    await fresh;
    pending[0]({status:0,stdout:'1.0.0',stderr:'',failed:false,timedOut:false});
    await old;
    assert.equal(resolver.getEngineVersion(),'2.0.0');
  }finally{
    if(previous===undefined)delete process.env.CLOUDCLI_TEST_ASYNC_ENGINE;else process.env.CLOUDCLI_TEST_ASYNC_ENGINE=previous;
  }
});

test('clearing a resolver during a real child version read cannot reuse that child snapshot', { timeout: 10_000 }, async () => {
  const { createCliEnginePathResolver } = await import('@/modules/providers/shared/engine-path/cli-engine-path.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-cli-generation-'));
  const script = path.join(dir, 'version.cjs');
  const version = path.join(dir, 'source');
  const marker = path.join(dir, 'first-started');
  const release = path.join(dir, 'release');
  const previous = process.env.CLOUDCLI_TEST_REAL_ENGINE;
  let old: Promise<void> | undefined;
  let fresh: Promise<string | null> | undefined;
  try {
    await writeFile(version, '1.0.0');
    await writeFile(script, `const fs=require('node:fs');const snapshot=fs.readFileSync(${JSON.stringify(version)},'utf8');
      if(snapshot==='1.0.0'){
        fs.writeFileSync(${JSON.stringify(marker)},'');
        const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);console.log(snapshot);}},10);
      }else console.log(snapshot);`);
    process.env.CLOUDCLI_TEST_REAL_ENGINE = script;
    const resolver = createCliEnginePathResolver({
      envVars: ['CLOUDCLI_TEST_REAL_ENGINE'], whichBinary: 'fixture', logTag: '[fixture]',
      platformCandidates: {}, isValidPath: () => true, eagerVersionProbe: true,
      versionProbe: { invocations: [p => ({command:process.execPath,args:[p]})], timeoutMs: 5000, parse: s => s.trim() },
    });
    resolver.tryResolveEnginePath();
    old = resolver.waitForVersionProbe();
    for(let i=0;i<400;i++){
      try{await readFile(marker);break;}catch{await new Promise(r=>setTimeout(r,5));}
    }
    assert.equal(await readFile(marker,'utf8'),'');
    await writeFile(version, '2.0.0');
    resolver.clearEnginePathCache();
    fresh = resolver.readEngineVersion();
    assert.equal(await fresh,'2.0.0','fresh resolver generation runs its own child, even with identical command and args');
    await writeFile(release,'');
    await old;
    assert.equal(resolver.getEngineVersion(),'2.0.0');
  } finally {
    await writeFile(release,'').catch(()=>undefined);
    await Promise.allSettled([old, fresh]);
    if(previous===undefined)delete process.env.CLOUDCLI_TEST_REAL_ENGINE;else process.env.CLOUDCLI_TEST_REAL_ENGINE=previous;
    await rm(dir,{recursive:true,force:true});
  }
});

test('version output keeps the original per-stream bound rather than rejecting two legal outputs', async () => {
  const result = await runCliVersionProbe(process.execPath, ['-e', "process.stdout.write('x'.repeat(600000));process.stderr.write('y'.repeat(600000))"], 5000, true);
  assert.equal(result.status, 0);
  assert.equal(result.failed, false);
  assert.equal(result.stdout.length, 600000);
  assert.equal(result.stderr.length, 600000);
  const oversized = await runCliVersionProbe(process.execPath, ['-e', "process.stdout.write('x'.repeat(1100000))"], 5000);
  assert.equal(oversized.failed, true);
  assert.equal(oversized.timedOut, false);
});
