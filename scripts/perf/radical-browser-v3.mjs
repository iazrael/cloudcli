// Synthetic-only browser performance experiment. Never point at a running server.
// Usage: PLAYWRIGHT_MODULE=/.../playwright node this.mjs CLEAN_BUILD REPORT.json [cold-blocks] [warm-repetitions]
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir, cpus, release } from 'node:os';
import { fileURLToPath,pathToFileURL } from 'node:url';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
const SELF=fileURLToPath(import.meta.url), BASE='70b98159a0229a98d4c33e957ee0831ded67051f';
const sha=x=>createHash('sha256').update(x).digest('hex');
const folder=async p=>{await mkdir(p,{recursive:true});return p;};
const title='Synthetic forest';
const fixtureDate='2026-01-01T00:00:00.000Z';
const profiles=[['short',[30]],['long',Array(6).fill(1200)]];
const q=(xs,p)=>xs.slice().sort((a,b)=>a-b)[Math.ceil(xs.length*p)-1];
const state={messageSelector:'.chat-message',paneSelector:'.chat-messages-pane',composer:'textarea:visible'};
async function seed(repo,home) {
 const mod=await import(pathToFileURL(path.join(repo,'dist-server/server/modules/database/index.js')));
 await mod.initializeDatabase();
 try{
  const work=await folder(path.join(home,'projects','forest'));
  await folder(path.join(work,'notes'));
  for(let i=0;i<400;i++)await writeFile(path.join(work,'notes','note-'+String(i).padStart(4,'0')+'.txt'),'synthetic note '+i+'\n');
  await writeFile(path.join(work,'hello.txt'),'synthetic file');
  const db=mod.getConnection();db.prepare('INSERT INTO projects(project_id,project_path,custom_project_name) VALUES (?,?,?)').run('fixture-project',work,title);
  for(const [group,sizes] of profiles){
   for(const [s,size] of sizes.entries()){
    const id=group+'-'+s, app=group+'-0', file=path.join(home,id+'.jsonl');
    await writeFile(file,Array.from({length:size},(_,i)=>{
     const role=i%2?'assistant':'user';
     return JSON.stringify({type:role,uuid:id+'-'+i,parentUuid:i?id+'-'+(i-1):null,
      timestamp:fixtureDate,sessionId:id,cwd:work,message:{role,content:[{type:'text',text:id+' message '+i+'\n'+('Synthetic context for measuring chat render. '.repeat(5))+(i%4===1?'\n```ts\nconst n = '+i+';\n```':'')}] }});
    }).join('\n')+'\n');
    if(s)mod.sessionsDb.assignProviderSessionId(app,id);
    mod.sessionsDb.createSession(id,'claude',work,group==='short'?'Synthetic short chat':'Synthetic long chat',fixtureDate,fixtureDate,file);
    if(s<sizes.length-1)assert.ok(mod.sessionsDb.clearProviderSessionContext(app));
   }
  }
  db.prepare('UPDATE superseded_provider_sessions SET created_at=?').run(fixtureDate);
  const add=db.prepare('INSERT INTO sessions(session_id,provider,project_path,custom_name,created_at,updated_at) VALUES (?,?,?,?,?,?)');
  db.transaction(()=>{for(let i=0;i<518;i++) {const id='s'+i,t=new Date(1700000000000+i*1000).toISOString();add.run(id,'claude',work,'Synthetic background '+i,t,t);}})();
 }finally{mod.closeConnection();}
}
if(process.argv[2]==='--seed'){await seed(process.argv[3],process.argv[4]);process.exit(0);}
const [repoArg,outArg,cold='30',warm='4']=process.argv.slice(2);
assert(repoArg&&outArg,'expected clean build and fresh report file');
const repo=path.resolve(repoArg),out=path.resolve(outArg), coldBlocks=Number(cold), warmRepetitions=Number(warm);
assert(Number.isInteger(coldBlocks)&&coldBlocks>0&&Number.isInteger(warmRepetitions)&&warmRepetitions>0);
const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
const build=JSON.parse(await readFile(path.join(repo,'dist/build-info.json'))), id=build.commit, packageDigest=process.env.V3_PACKAGE_SHA256||null;
assert.equal(build.dirty,false);
if(!packageDigest){assert.equal(git('rev-parse','HEAD'),id);assert.equal(git('status','--porcelain'),'');}
const seedRepo=path.resolve(process.env.V3_SEED_REPO||repo);
const seedInfo=JSON.parse(await readFile(path.join(seedRepo,'dist/build-info.json')));
assert.equal(seedInfo.commit,BASE);assert.equal(seedInfo.dirty,false);

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const observations=[];
// CloudCLI deliberately excludes system temporary workspace paths from sidebar discovery.
// Use this isolated harness checkout, never a normal user workspace.
const base=await mkdtemp(path.join(path.dirname(SELF),'..','..','node_modules','.radical-v3-perf-'));
const bin=await folder(path.join(base,'bin'));await symlink(process.execPath,path.join(bin,'node'));
 // Never inspect a developer’s login keychain or dispatch a real provider CLI.
 await writeFile(path.join(bin,'security'),'#!/bin/sh\nexit 44\n',{mode:0o700});
 for(const [name,version] of [['claude','2.1.0'],['codex','0.177.1'],['opencode','1.0.0'],['agy','1.0.0']]){
  await writeFile(path.join(bin,name),'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "'+version+'"; exit 0; fi\nexit 1\n',{mode:0o700});
 }
 await writeFile(path.join(bin,'zcode.cjs'),"if(['--version','version'].includes(process.argv[2]))console.log('0.18.4');else process.exitCode=1;");

const envFor=home=>({PATH:bin+':/usr/bin:/bin',HOME:home,USERPROFILE:home,CI:'true',HOST:'127.0.0.1',SERVER_PORT:'0',NODE_ENV:'production',
 DATABASE_PATH:path.join(home,'auth.db'),CLOUDCLI_DATA_DIR:home,CLOUDCLI_SYNC_MANAGED_MCP:'false',CLOUDCLI_SKIP_KEYCHAIN:'1',CLOUDCLI_ANTIGRAVITY_SKIP_KEYCHAIN:'1',
 CLAUDE_CLI_PATH:path.join(bin,'claude'),CODEX_CLI_PATH:path.join(bin,'codex'),CLOUDCLI_OPENCODE_CLI:path.join(bin,'opencode'),
 CLOUDCLI_AGY_PATH:path.join(bin,'agy'),CLOUDCLI_ZCODE_ENGINE:path.join(bin,'zcode.cjs'),
 XDG_CACHE_HOME:path.join(home,'cache'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_DATA_HOME:path.join(home,'data'),GIT_CONFIG_NOSYSTEM:'1'});
async function start(home){
 const rssFile=path.join(home,'resource.json'),preload=path.join(home,'resource.mjs');
 await writeFile(preload,"import {writeFileSync} from 'node:fs'; process.on('exit',()=>writeFileSync(process.env.GUARD_RESOURCE,JSON.stringify(process.resourceUsage())));");
 const launch=performance.now(), entry=JSON.parse(await readFile(path.join(repo,'package.json'))).bin.cloudcli;
 const args=['--import',pathToFileURL(preload).href];if(process.env.V3_NODE_PROFILE==='1')args.push('--cpu-prof','--cpu-prof-dir='+home);
 const child=spawn(process.execPath,[...args,path.join(repo,entry),'--port','0'],{cwd:home,env:{...envFor(home),GUARD_RESOURCE:rssFile},stdio:['ignore','pipe','pipe']});
 const ended=once(child,'close');let logs='';child.stdout.on('data',v=>logs=(logs+v).slice(-32768));child.stderr.on('data',()=>{});
 const stop=async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),5000);try{await ended;}finally{clearTimeout(timer);}};
 try{const until=Date.now()+45000;
  while(!/Server listening on bound port (\d+)/.test(logs)){assert(child.exitCode===null&&Date.now()<until,'isolated CLI failed to bind');await wait(10);}
  const origin='http://127.0.0.1:'+logs.match(/Server listening on bound port (\d+)/)[1], startupMs=performance.now()-launch;
  const reg=await fetch(origin+'/api/auth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'bench',password:randomBytes(16).toString('hex')})});
  assert(reg.ok);const token=(await reg.json()).token;assert(token);
  assert((await fetch(origin+'/api/user/complete-onboarding',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:'{}'})).ok);
  return {origin,token,startupMs,stop,rssFile};
 }catch(e){await stop();throw e;}
}
const init=token=>({token});
async function pageHarness(browser,h,mobile=false){
 const ctx=await browser.newContext({viewport:mobile?{width:393,height:852}:{width:1440,height:900},locale:'en-US',reducedMotion:'no-preference',serviceWorkers:'block',isMobile:mobile,hasTouch:mobile});
 await ctx.route('**/*',r=>{const u=r.request().url();return u.startsWith(h.origin+'/')||u.startsWith('data:')?r.continue():r.abort();});
 await ctx.addInitScript(({token})=>{if(location.protocol==='http:')localStorage.setItem('auth-token',token);
  window.__perfLong=[];new PerformanceObserver(l=>window.__perfLong.push(...l.getEntries().map(e=>e.duration))).observe({entryTypes:['longtask']});},init(h.token));
 const page=await ctx.newPage();page.setDefaultTimeout(10000);
 const cdp=await ctx.newCDPSession(page);await cdp.send('Network.enable');await cdp.send('Performance.enable');
 let requests=0,bytes=0,ws=0,frames=0,wsOpen=0;const errors=[],networkTimings=[],networkStart=new Map();let wsResolve;const connected=new Promise(r=>{wsResolve=r;});
 page.on('pageerror',e=>errors.push(e.message));cdp.on('Network.requestWillBeSent',x=>{requests++;const u=new URL(x.request.url);networkStart.set(x.requestId,{route:u.origin===h.origin?u.pathname:'non-local',kind:x.type,start:x.timestamp});});
 cdp.on('Network.loadingFinished',x=>{bytes+=x.encodedDataLength;const r=networkStart.get(x.requestId);if(r){networkTimings.push({route:r.route,kind:r.kind,ms:(x.timestamp-r.start)*1000,encodedBytes:x.encodedDataLength});networkStart.delete(x.requestId);}});
 cdp.on('Network.loadingFailed',x=>networkStart.delete(x.requestId));
 cdp.on('Network.webSocketCreated',()=>ws++);cdp.on('Network.webSocketHandshakeResponseReceived',()=>{wsOpen++;wsResolve();});cdp.on('Network.webSocketFrameReceived',()=>frames++);
 const meter=async()=>({requests,bytes,ws,wsOpen,frames,...Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x=>[x.name,x.value]))});
 const measure=async(name,action)=>{
  const before=await meter(),netStart=networkTimings.length,longStart=await page.evaluate(()=>window.__perfLong?.length||0),t=performance.now();await action();const ms=performance.now()-t,after=await meter();
  const pageState=await page.evaluate(()=>({dom:document.querySelectorAll('*').length,longTasks:window.__perfLong||[],messages:document.querySelectorAll('.chat-message').length}));
  assert.equal(errors.length,0,errors.join(';'));return {name,ms,requests:after.requests-before.requests,encodedBytes:after.bytes-before.bytes,ws:after.ws-before.ws,frames:after.frames-before.frames,dom:pageState.dom,msgCount:pageState.messages,heap:after.JSHeapUsedSize,scriptMs:(after.ScriptDuration-before.ScriptDuration)*1000,layoutMs:(after.LayoutDuration-before.LayoutDuration)*1000,taskMs:(after.TaskDuration-before.TaskDuration)*1000,network:networkTimings.slice(netStart),longTasks:pageState.longTasks.slice(name==='cold-restore'?0:longStart)};
 };
 const ready=async(g)=>{await page.locator(state.paneSelector).waitFor();await page.locator(state.messageSelector).filter({hasText:g+'-'}).first().waitFor();assert(await page.locator(state.composer).first().isEnabled());await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));};
 const clickSession=async(g)=>{await page.locator('a[href="/session/'+g+'-0"]:visible').first().click();await ready(g);};
 const nav=async(g)=>{await page.goto(h.origin+'/session/'+g+'-0',{waitUntil:'domcontentloaded'});await ready(g);};
 const visibleButton=(name)=>page.locator('button:visible').filter({hasText:new RegExp('^'+name+'$')}).or(page.locator('button[aria-label="'+name+'"]:visible,button[title="'+name+'"]:visible')).first();
 return {ctx,page,measure,ready,nav,clickSession,visibleButton,wsReady:async()=>{if(wsOpen)return;let timer;try{await Promise.race([connected,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('WS not connected')),10000);})]);}finally{clearTimeout(timer);}},cdp};
}
try{
 for(let block=0;block<coldBlocks;block++){
  const home=await folder(path.join(base,'cold-'+block));execFileSync(process.execPath,[SELF,'--seed',seedRepo,home],{env:envFor(home),cwd:home,stdio:'pipe',timeout:90000});
  const h=await start(home);let browser;
  try{
   browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-component-update','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
   const d=await pageHarness(browser,h),{page}=d;
   const c=await d.measure('cold-restore',async()=>{await d.nav('short');await d.wsReady();});c.browserMs=c.ms;c.serverMs=h.startupMs;
   const results=[c];const throughput=[];
   if(process.env.V3_THROUGHPUT==='1'){
    for(const clients of [1,4]){
     const contexts=await Promise.all(Array.from({length:clients},()=>pageHarness(browser,h)));
     for(const client of contexts){await client.nav('short');for(let w=0;w<5;w++){await client.clickSession('long');await client.clickSession('short');}}
     const begin=performance.now();
     const runs=await Promise.all(contexts.map(async client=>{
      const rows=[];
      for(let j=0;j<30;j++){
       const t=performance.now();try{await client.clickSession('long');await client.clickSession('short');rows.push({ok:true,ms:performance.now()-t});}catch{rows.push({ok:false,ms:performance.now()-t});break;}
      }
      return rows;
     }));
     const elapsedMs=performance.now()-begin, successes=runs.flat().filter(x=>x.ok),planned=clients*30;
     throughput.push({clients,planned,successes:successes.length,errorRate:1-successes.length/planned,elapsedMs,p95:successes.length?q(successes.map(x=>x.ms),.95):null,operationsPerSecond:successes.length*1000/elapsedMs,runs});
     for(const client of contexts)await client.ctx.close();
    }
   }
   for(let w=-(process.env.V3_SMOKE==='1'?0:5);w<warmRepetitions;w++){
    const batch=[];
    batch.push(await d.measure('warm-switch',async()=>{await d.clickSession('long');await d.clickSession('short');}));
    await d.nav('long');
    // Each history-load sample begins from the latest page, not prior iterations’ prepended cache.
    await page.locator(state.paneSelector).evaluate(el=>{el.scrollTop=el.scrollHeight;});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    batch.push(await d.measure('history-scroll-compose',async()=>{
     const oldest=await page.locator(state.messageSelector).evaluateAll(nodes=>Math.min(...nodes.flatMap(e=>[...e.textContent.matchAll(/long-(\d+) message (\d+)/g)].map(m=>1200*Number(m[1])+Number(m[2])))));
     assert(Number.isFinite(oldest)&&oldest>0,'fixture must be browsing newest history');
     const pane=page.locator(state.paneSelector);await pane.hover();await page.mouse.wheel(0,-100000);
     // A virtualized implementation may render fewer nodes; use actual older message content, not DOM count.
     await page.waitForFunction(n=>Array.from(document.querySelectorAll('.chat-message')).some(e=>[...e.textContent.matchAll(/long-(\d+) message (\d+)/g)].some(m=>1200*Number(m[1])+Number(m[2])<n)),oldest);
     await page.locator(state.composer).first().fill('synthetic draft');await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));assert.equal(await page.locator(state.composer).first().inputValue(),'synthetic draft');
    }));
    await page.locator(state.composer).first().clear();
    batch.push(await d.measure('file-tree',async()=>{
     await d.visibleButton('Files').click();await page.getByText('hello.txt',{exact:true}).waitFor();await page.getByText('notes',{exact:true}).first().click();await page.getByText('note-0000.txt',{exact:true}).waitFor();
    }));
    await d.visibleButton('Chat').click();await d.ready('long');await d.clickSession('short');
    if(w>=0)results.push(...batch);
   }
   await d.ctx.close();
   const m=await pageHarness(browser,h,true);
   // Each mobile sample is independent warm-server/new browser tab. Initial route is excluded.
   for(let w=-(process.env.V3_SMOKE==='1'?0:5);w<warmRepetitions;w++){
    await m.nav('short');
    const z=await m.measure('mobile-sidebar',async()=>{
     const menu=m.page.getByRole('button',{name:/open sidebar|show sidebar|open menu|show menu/i}).first();
     if(await menu.count())await menu.click();else await m.visibleButton('Menu').click();
     const target=m.page.getByText('Synthetic long chat',{exact:true}).first();
     await target.waitFor();await target.tap();await m.ready('long');
    });if(w>=0)results.push(z);
   }
   await m.ctx.close();
   await browser.close();browser=undefined;await h.stop();
   const resource=JSON.parse(await readFile(h.rssFile,'utf8'));
   observations.push({block,resource,results,throughput});console.log('block',block+1,'/',coldBlocks,results.map(r=>r.name+':'+r.ms.toFixed(1)).join(','));
  }finally{await browser?.close();await h.stop();}
 }
 const names=['cold-restore','warm-switch','history-scroll-compose','file-tree','mobile-sidebar'];
 const metrics=Object.fromEntries(names.map(n=>{const v=observations.flatMap(b=>b.results.filter(r=>r.name===n).map(r=>r.ms));return[n,{n:v.length,p50:q(v,.5),p95:q(v,.95),p99:q(v,.99)}]}));
 const report={schema:1,sha:id,baseline:BASE,machine:cpus()[0].model,os:release(),node:process.version,runnerSHA:sha(await readFile(SELF)),seedBase:seedInfo.commit,packageDigest,isolatedProviders:'version-only stubs; macOS keychain disabled',smoke:process.env.V3_SMOKE==='1',coldBlocks,warmRepetitions,metrics,observations};
 await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
 console.log(metrics);
}finally{await rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200});}
