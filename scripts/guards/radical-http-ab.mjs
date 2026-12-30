// Compare clean builds previously validated by radical-pack-ab.py. No real account, provider or network beyond loopback.
// Usage: node radical-http-ab.mjs BASE_CHECKOUT CANDIDATE_CHECKOUT NEW_REPORT.json
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
const self = fileURLToPath(import.meta.url);
const BASE = '70b98159a0229a98d4c33e957ee0831ded67051f';
const sha = x => createHash('sha256').update(x).digest('hex');
const q = (xs, p) => xs.slice().sort((a,b) => a-b)[Math.ceil(xs.length*p)-1];
const folder = async p => { await mkdir(p, { recursive: true }); return p; };
const fixtureDate = '2026-01-01T00:00:00.000Z';
const historyUrl = (id,n) => '/api/providers/sessions/' + id + '-0/messages?limit=20&offset=' + n;
const scenarios = [
  ['short-30', historyUrl('short',0)], ['long-latest', historyUrl('long',0)],
  ['long-boundary', historyUrl('long',1195)], ['long-oldest-page', historyUrl('long',6000)],
  ['sidebar-20','/api/projects/sidebar/sessions?limit=20&offset=0'],
  ['sidebar-200','/api/projects/sidebar/sessions?limit=200&offset=20'],
  ['empty-bots','/api/bots'], ['capabilities','/api/providers/capabilities']
];

async function seed(repo, scratch) {
  const { initializeDatabase, getConnection, sessionsDb, closeConnection } =
    await import(pathToFileURL(path.join(repo,'dist-server/server/modules/database/index.js')));
  await initializeDatabase();
  try {
    for (const [group, sizes] of [['short',[30]],['long',Array(6).fill(1200)]]) {
      for (const [segment,size] of sizes.entries()) {
        const id = group+'-'+segment, app = group+'-0', file = path.join(scratch,id+'.jsonl');
        await writeFile(file, Array.from({length:size},(_,i) => {
          const role = i%2 ? 'assistant' : 'user';
          return JSON.stringify({type:role, uuid:id+'-'+i, parentUuid:i?id+'-'+(i-1):null,
            timestamp:fixtureDate, sessionId:id, cwd:'/fixture', message:{role,content:[{type:'text',text:'fixture '+i}]}});
        }).join('\n')+'\n');
        if (segment) sessionsDb.assignProviderSessionId(app,id);
        sessionsDb.createSession(id,'claude','/fixture','Fixture',fixtureDate,fixtureDate,file);
        if (segment < sizes.length-1) assert.ok(sessionsDb.clearProviderSessionContext(app));
      }
    }
    const db = getConnection();
    db.prepare('UPDATE superseded_provider_sessions SET created_at=?').run(fixtureDate);
    const workspace = path.join(scratch,'side');
    db.prepare('INSERT INTO projects(project_id,project_path) VALUES (?,?)').run('sidebar',workspace);
    const add = db.prepare('INSERT INTO sessions(session_id,provider,project_path,custom_name,created_at,updated_at) VALUES (?,?,?,?,?,?)');
    db.transaction(() => { for(let i=0;i<520;i++) {
      const id='s'+String(i).padStart(3,'0'), t=new Date(1700000000000+i*1000).toISOString();
      add.run(id,'claude',workspace,id,t,t);
    }})();
  } finally { closeConnection(); }
}

// Preserve pairing and the adjacent AB/BA pair; do not treat 800 requests as 800 independent runs.
function speedupInterval(a,b,quantile) {
  let seed=19231;
  const next=()=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed/4294967296;};
  const ratios=[];
  for(let i=0; i<1200; i++) {
    const aa=[],bb=[];
    while(aa.length<a.length) {
      const j=2*Math.floor(next()*(a.length/2));
      aa.push(a[j],a[j+1]); bb.push(b[j],b[j+1]);
    }
    ratios.push(q(aa,quantile)/q(bb,quantile));
  }
  return [q(ratios,.025),q(ratios,.975)];
}

async function stop({runner,ended}) {
  if(runner.exitCode===null && !runner.signalCode) runner.kill('SIGTERM');
  const t=setTimeout(()=>runner.kill('SIGKILL'),4000);try{await ended;}finally{clearTimeout(t);}
}

async function runAandB(base,candidate,report,selfTest=false) {
  const ids = selfTest ? [] : await Promise.all([base,candidate].map(async repo => {
    const git = (...args) => execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
    const id = git('rev-parse','HEAD'), build=JSON.parse(await readFile(path.join(repo,'dist/build-info.json')));
    assert.equal(git('status','--porcelain'),''); assert.equal(build.commit,id); assert.equal(build.dirty,false);
    return id;
  }));
  if (!selfTest) { assert.equal(ids[0],BASE); assert.notEqual(ids[0],ids[1]); }
  const tmp=await mkdtemp(path.join(tmpdir(),'cloudcli-http-pair-'));
  const handles=[];
  try {
    const bin=await folder(path.join(tmp,'bin')); await symlink(process.execPath,path.join(bin,'node'));
    const envFor = home => ({ PATH:bin+':/usr/bin:/bin', HOME:home, USERPROFILE:home, CI:'true',
      HOST:'127.0.0.1', SERVER_PORT:'0', NODE_ENV:'production', GIT_CONFIG_NOSYSTEM:'1',
      DATABASE_PATH:path.join(home,'auth.db'), CLOUDCLI_DATA_DIR:home, CLOUDCLI_SYNC_MANAGED_MCP:'false',
      XDG_CACHE_HOME:path.join(home,'cache'), XDG_CONFIG_HOME:path.join(home,'config'), XDG_DATA_HOME:path.join(home,'data') });
    const seeded = await folder(path.join(tmp,'seed'));
    execFileSync(process.execPath,[self,'--seed',base,tmp],{cwd:tmp,env:envFor(seeded),timeout:90000});
    const preload=path.join(tmp,'rss.mjs');
    await writeFile(preload, "import {writeFileSync} from 'node:fs'; process.on('exit',()=>writeFileSync(process.env.GUARD_RSS, String(process.resourceUsage().maxRSS)));");
    for (const [i,repo] of [base,candidate].entries()) {
      const home=await folder(path.join(tmp,'side-'+i));
      await copyFile(path.join(seeded,'auth.db'), path.join(home,'auth.db'));
      const entry=JSON.parse(await readFile(path.join(repo,'package.json'))).bin.cloudcli;
      const rssFile=path.join(home,'rss.kib');
      const runner=spawn(process.execPath,['--import',pathToFileURL(preload).href,path.join(repo,entry),'--port','0'],
        {cwd:home,env:{...envFor(home),GUARD_RSS:rssFile},stdio:['ignore','pipe','pipe']});
      const ended=once(runner,'close').catch(()=>{});
      const h={runner,ended,rssFile}; handles.push(h);
      let stdout='',err='';
      runner.stdout.on('data',v=>{stdout=(stdout+v).slice(-32768);});
      runner.stderr.on('data',v=>{err=(err+v).slice(-2048);});
      const start=Date.now();
      for (;;) {
        const port=stdout.match(/Server listening on bound port (\d+)/)?.[1];
        if(port){h.url='http://127.0.0.1:'+port;break;}
        assert(runner.exitCode===null && !runner.signalCode && Date.now()-start<45000,'isolated CLI failed to bind: '+err);
        await wait(30);
      }
      const reg=await fetch(h.url+'/api/auth/register',{method:'POST',headers:{'content-type':'application/json'},
        signal:AbortSignal.timeout(10000),body:JSON.stringify({username:'bench',password:randomBytes(16).toString('hex')})});
      assert(reg.ok,'registration '+reg.status); h.token=(await reg.json()).token; assert(h.token);
    }
    const n=selfTest?1:100, hashes={}, samples=[[],[]];
    for(let r=selfTest?0:-5;r<n;r++) {
      for(const s of (r%2===0?[0,1]:[1,0])) {
        const h=handles[s], row={};
        for (const [label,route] of scenarios) {
          const start=performance.now();
          const res=await fetch(h.url+route,{headers:{authorization:'Bearer '+h.token},signal:AbortSignal.timeout(30000)});
          const raw=await res.text(); row[label]=performance.now()-start;
          assert.equal(res.status,200,label+': '+raw.slice(0,140));
          const obj=JSON.parse(raw);
          if(label.startsWith('long')||label.startsWith('short')) {
            assert.equal(obj.data.total,label==='short-30'?30:7205);
            assert.equal(obj.data.messages.length,20);
          } else if (label.startsWith('sidebar')) {
            assert.equal(obj.sessionMeta.total,520); assert.equal(obj.sessions.length,Number(label.split('-')[1]));
          } else if (label==='capabilities') {
            assert.deepEqual(obj.data.providers.map(p=>p.provider).sort(),['antigravity','claude','codex','opencode','zcode']);
          }
          const digest=sha(raw); hashes[label]??=digest; assert.equal(digest, hashes[label],label+' response differs within/between revisions');
        }
        if (r>=0) samples[s].push(row);
      }
    }
    for(const h of handles) { await stop(h); }
    const maxRssKb=await Promise.all(handles.map(async h=>Number(await readFile(h.rssFile,'utf8'))));
    assert(maxRssKb.every(x=>Number.isFinite(x)&&x>0),'missing child RSS');
    if(selfTest) { console.log('HARNESS SELF-TEST ONLY: verified A/A HTTP contracts on '+scenarios.length+' routes; no performance report produced.'); return; }
    const metrics={};
    for(const name of [...scenarios.map(([k])=>k),'fixed-mix']) {
      const values=samples.map(side=>side.map(row=>name==='fixed-mix'?Object.values(row).reduce((s,v)=>s+v,0):row[name]));
      const [a,b]=values.map(v=>({p50:q(v,.5),p95:q(v,.95)}));
      metrics[name]={baseMs:a,candidateMs:b,p50Speedup:a.p50/b.p50,p95Speedup:a.p95/b.p95,
        p50Speedup95CI:speedupInterval(...values,.5),p95Speedup95CI:speedupInterval(...values,.95)};
    }
    const info={base:ids[0],candidate:ids[1],machine:cpus()[0].model,os:process.platform+' '+release(),node:process.version,
      harnessSHA256:sha(await readFile(self)),contractDigests:hashes,workload:scenarios,loopbackAuthenticated:true,
      warmupPerSide:5,pairedBlocks:n,order:'AB,BA alternating; full response consumed',processPeakCliRssKiB:maxRssKb,
      scope:'warm authenticated single-user HTTP, equal count per listed scenario; not browser UI, cold start, agent generation or model inference',
      fixedMix2x:metrics['fixed-mix'].p50Speedup95CI[0]>=2 && metrics['fixed-mix'].p95Speedup95CI[0]>=2,
      repeatableP95Slowdowns:scenarios.map(([k])=>k).filter(k=>metrics[k].p95Speedup95CI[1]<1/1.05),
      metrics,samples};
    await writeFile(report, JSON.stringify(info,null,2)+'\n',{flag:'wx'});
    console.log(JSON.stringify(metrics,null,2));
  } finally {
    await Promise.all(handles.map(stop));
    await rm(tmp,{recursive:true,force:true});
  }
}
if(process.argv[2]==='--seed') await seed(process.argv[3],process.argv[4]);
else if(process.argv[2]==='--self-test') { assert.equal(process.argv.length,4); const repo=path.resolve(process.argv[3]); await runAandB(repo,repo,null,true); }
else { assert.equal(process.argv.length,5,'usage: node radical-http-ab.mjs BASE CANDIDATE NEW_REPORT'); await runAandB(...process.argv.slice(2).map(p=>path.resolve(p))); }
