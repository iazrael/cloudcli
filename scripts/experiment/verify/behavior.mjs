/** Black-box behavior characterization against a clean, already-built CloudCLI checkout. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {values:a}=parseArgs({options:{repo:{type:'string'},scratch:{type:'string'},out:{type:'string'},seed:{type:'string',default:'271828'},compare:{type:'string'},'fast-check':{type:'string'},'playwright':{type:'string'},chrome:{type:'string'}}});
assert(a.repo&&a.scratch&&a.out&&a['fast-check']); const fc=require(path.resolve(a['fast-check']));
assert.equal(fc.__version,'4.3.0'); const repo=path.resolve(a.repo), scratch=fs.mkdtempSync(path.join(path.resolve(a.scratch),'run-'));
const sha=execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim();
assert.equal(JSON.parse(fs.readFileSync(path.join(repo,'dist/build-info.json'),'utf8')).commit,sha);
const home=path.join(scratch,'home'),data=path.join(home,'data'),project=path.join(home,'workspace'),bin=path.join(scratch,'bin'),temp=path.join(scratch,'tmp');
for(const dir of [home,data,project,bin,temp])fs.mkdirSync(dir,{recursive:true});fs.symlinkSync(process.execPath,path.join(bin,'node'));fs.writeFileSync(path.join(project,'readme.md'),'fixture\n');
const env={PATH:bin+':/usr/bin:/bin',HOME:home,USERPROFILE:home,TMPDIR:temp,HOST:'127.0.0.1',SERVER_PORT:'0',NODE_ENV:'production',CI:'true',GIT_CONFIG_NOSYSTEM:'1',CLOUDCLI_SYNC_MANAGED_MCP:'false',DATABASE_PATH:path.join(data,'auth.db'),CLOUDCLI_DATA_DIR:data,XDG_DATA_HOME:path.join(home,'data'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache'),npm_config_offline:'true'};
if(a.playwright){execFileSync('/usr/bin/git',['init','-q','-b','main'],{cwd:project,env});execFileSync('/usr/bin/git',['add','readme.md'],{cwd:project,env});execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@invalid.local','commit','-qm','seed'],{cwd:project,env});fs.writeFileSync(path.join(project,'readme.md'),'fixture modified\n');}
const seeded='ab62915d-449d-4ca3-a816-89606ed39d73',file=path.join(home,'review.jsonl');
const entries=Array.from({length:70},(_,i)=>{const role=i%2?'assistant':'user';return {type:role,uuid:seeded+'-'+i,parentUuid:i?seeded+'-'+(i-1):null,timestamp:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString(),sessionId:seeded,cwd:project,message:{role,content:[{type:'text',text:`Review message ${i}: 中文👋_${i%7}`}]}}});
fs.writeFileSync(file,entries.map(JSON.stringify).join('\n')+'\n');
const source=`import {initializeDatabase,sessionsDb,closeConnection} from ${JSON.stringify(path.join(repo,'dist-server/server/modules/database/index.js'))}; await initializeDatabase(); sessionsDb.createSession(${JSON.stringify(seeded)},'claude',${JSON.stringify(project)},'Archive fixture','2026-01-01T00:00:00Z','2026-01-01T00:01:09Z',${JSON.stringify(file)}); closeConnection();`;
const init=spawnSync(process.execPath,['--input-type=module','-e',source],{cwd:repo,env,encoding:'utf8'});assert.equal(init.status,0,init.stderr);
let server,base,token,idx=0; const aliases=new Map(),raw=[]; const epochs=new Map(); const ids=new Set();const trace=[];
const credentials={username:'fixture',password:'local-only-test-pass-91'};
function alias(id){if(!aliases.has(id))aliases.set(id,'$UUID'+aliases.size);return aliases.get(id)}
const started=Date.now();
const timestampKeys=new Set(['timestamp','createdAt','updatedAt','created_at','updated_at','lastActivity','lastActivityAt','lastSeenAt','last_active_at','lastActivityTime','last_activity_at','lastUpdated']);
function norm(value,key=''){
 if(Array.isArray(value))return value.map(x=>norm(x,key));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,norm(v,k)]));
 if(typeof value==='string'){
  if(key==='token'&&value===token)return '$AUTH_TOKEN';
  if(key==='streamEpoch'&&value){if(!epochs.has(value))epochs.set(value,'$EPOCH'+epochs.size);return epochs.get(value)}
  if(timestampKeys.has(key)&&/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/.test(value)&&!value.startsWith('2026-01-01')){const n=Date.parse(value.includes('T')?value:value.replace(' ','T')+'Z');assert(Number.isFinite(n)&&n>=started-60000&&n<=Date.now()+3000,`unexpected generated timestamp ${key}: ${value}`);return '$GENERATED_TIME';}
  for(const [id,label] of aliases)value=value.replaceAll(id,label);
  return value.replaceAll(scratch,'$FIXTURE');
 }
 return value;
}
const save=(label,value)=>{trace.push({label,value});return value};
async function start(){
 const proc=spawn(process.execPath,['dist-server/server/modules/cli/cli.js','--port','0'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});server=proc;let buf='';const log=fs.createWriteStream(path.join(scratch,'server-'+(++idx)+'.log'));for(const s of [proc.stdout,proc.stderr])s.on('data',x=>{buf=(buf+x).slice(-50000);log.write(x)});proc.on('close',()=>log.end());
 for(let loop=0;loop<450;loop++){const m=buf.match(/Server listening on bound port (\d+)/);if(m){base='http://127.0.0.1:'+m[1];return}assert.equal(proc.exitCode,null,buf);await delay(100)}throw Error('server timed out '+buf);
}
async function stop(){if(!server||server.exitCode!==null)return;const done=once(server,'close');server.kill('SIGTERM');const t=setTimeout(()=>server.kill('SIGKILL'),5000);await done;clearTimeout(t)}
async function request(label,route,method='GET',body,auth=true,expected=200,record=true){const res=await fetch(base+route,{method,headers:{...(body!==undefined?{'content-type':'application/json'}:{}),...(auth?{authorization:'Bearer '+token}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(10000)});const text=await res.text();let value;try{value=JSON.parse(text)}catch{value=text}assert.equal(res.status,expected,`${label}: ${text}`);if(value?.token&&!token)token=value.token;if(value?.token){aliases.set(value.token,'$AUTH_TOKEN');}if(record)save(label,{status:res.status,body:value});return value;}
function sql(query){const out=execFileSync('/usr/bin/sqlite3',['-json',env.DATABASE_PATH,query],{encoding:'utf8'});return out.trim()?JSON.parse(out):[];}
const snapshot=()=>({sessions:sql('SELECT * FROM sessions ORDER BY custom_name, session_id'),projects:sql('SELECT * FROM projects ORDER BY project_path')});
async function connect(){const ws=new WebSocket(base.replace('http:','ws:')+'/ws?token='+encodeURIComponent(token));const events=[];ws.addEventListener('message',e=>{const v=JSON.parse(e.data);events.push(v);raw.push(v)});await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=()=>fail(Error('WS open failed'));setTimeout(()=>fail(Error('WS open timeout')),7000).unref()});return {ws,events};}
async function exchange(c,label,command,kinds){const start=c.events.length;c.ws.send(typeof command==='string'?command:JSON.stringify(command));for(let i=0;i<200;i++){const incoming=c.events.slice(start).filter(x=>['protocol_error','chat_subscribed'].includes(x.kind));if(incoming.length>=kinds.length){assert.deepEqual(incoming.map(x=>x.kind),kinds,label);save(label,incoming);return incoming}await delay(15)}throw Error('WS timeout '+label+' '+JSON.stringify(c.events.slice(start)));}
function assertError(x,code){assert.equal(x.error?.code,code)}
const ops=fc.sample(fc.array(fc.record({slot:fc.integer({min:0,max:4}),mode:fc.integer({min:0,max:3}),value:fc.boolean(),name:fc.string({unit:'grapheme-ascii',minLength:1,maxLength:16})}),{minLength:30,maxLength:30}),{seed:Number(a.seed),numRuns:1})[0];
assert(ops.every(x=>x.name.length>0));
async function browserJourney(){
 if(!a.playwright)return;
 assert(a.chrome,'Chrome executable required for UI gate');const {chromium}=require(path.resolve(a.playwright));
 const browser=await chromium.launch({executablePath:a.chrome,headless:true,args:['--disable-dev-shm-usage']});
 try{
  const context=await browser.newContext({viewport:{width:1280,height:850},locale:'en-US',serviceWorkers:'block'});
  // Only this app is reachable by the browser; no live provider or externally hosted assets.
  await context.route('**/*',route=>{const u=new URL(route.request().url());return u.origin===base||u.protocol==='data:'?route.continue():route.abort()});
  await context.addInitScript(x=>{window.__qaSockets=[];const Native=window.WebSocket;window.WebSocket=class extends Native{constructor(...args){super(...args);window.__qaSockets.push(this)}};localStorage.setItem('auth-token',x);localStorage.setItem('i18nextLng','en')},token);
  const page=await context.newPage(), errors=[],sockets=[];page.on('pageerror',e=>errors.push(e.message));page.on('websocket',ws=>sockets.push(ws.url().split('?')[0]));page.setDefaultTimeout(10000);await page.goto(base);await page.waitForTimeout(800);
  const skip=page.getByRole('button',{name:/skip/i}).first();if(await skip.isVisible()){await skip.click();await page.waitForTimeout(200)}const finish=page.getByRole('button',{name:/complete setup/i});if(await finish.isVisible()){await finish.click();await page.waitForTimeout(200)};
  await page.screenshot({path:path.join(scratch,'ui-initial.png')});console.log('UI initial',await page.locator('body').innerText());const projectLink=page.getByText('workspace',{exact:true}).first();if(!await page.getByRole('tab',{name:'Source Control'}).isVisible()){await projectLink.waitFor();await projectLink.click()};await page.getByRole('tab',{name:'Source Control'}).click();await page.getByText('readme.md',{exact:true}).waitFor();
  const git=cmd=>execFileSync('/usr/bin/git',['diff',...cmd,'--name-only'],{cwd:project,env,encoding:'utf8'}).trim();
  await page.getByRole('button',{name:'Stage All',exact:true}).press('Enter');await page.getByRole('button',{name:'Unstage All',exact:true}).waitFor();await page.waitForTimeout(300);assert.equal(git(['--cached']),'readme.md');
  await page.getByRole('button',{name:'Unstage All',exact:true}).press('Enter');await page.getByRole('button',{name:'Stage All',exact:true}).waitFor();await page.waitForTimeout(300);assert.equal(git(['--cached']),'');assert.equal(git([]),'readme.md');save('ui-git-staging',{stage:'readme.md',unstage:'readme.md',indexEmpty:true});
  await page.getByRole('button',{name:'Settings',exact:true}).first().click();await page.getByRole('tab',{name:'Permissions'}).click();const codex=page.getByText(/Controls how Codex handles file modifications/);await codex.waitFor();const codexText=await codex.innerText();await page.getByText('ZCode',{exact:true}).first().click();const zcode=page.getByText(/Controls how ZCode handles/);await zcode.waitFor();await page.locator('summary').filter({hasText:'Technical details'}).click();assert(await page.getByText(/Plan Mode|Plan mode|Plan:/i).count()>0);save('ui-permissions',{codex:codexText,zcode:await zcode.innerText(),technicalDetails:true});await page.screenshot({path:path.join(scratch,'ui-settings.png')});await page.keyboard.press('Escape');
  await page.getByText('Archive fixture',{exact:true}).first().click();await page.getByRole('tab',{name:'Chat'}).click();const last=page.getByText(entries.at(-1).message.content[0].text,{exact:true});await last.waitFor();assert.equal(await last.count(),1);await page.screenshot({path:path.join(scratch,'ui-desktop.png')});
  await page.setViewportSize({width:393,height:852});await page.waitForTimeout(200);await last.waitFor();const before=sockets.length;await page.evaluate(()=>window.__qaSockets.filter(s=>s.url.includes('/ws?')&&s.readyState===1).forEach(s=>s.close(4000,'isolated connectivity test')));await page.waitForFunction(()=>window.__qaSockets.filter(s=>s.url.includes('/ws?')).length>=2&&window.__qaSockets.some(s=>s.url.includes('/ws?')&&s.readyState===1),null,{timeout:15000});await last.waitFor();assert.equal(await last.count(),1);assert(sockets.length>before);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);assert.deepEqual(errors,[]);save('ui-mobile-reconnect',{latest:await last.innerText(),rows:await last.count(),reconnected:true,overflow:false,errors});await page.screenshot({path:path.join(scratch,'ui-mobile.png')});
 }finally{await browser.close()}
}

try{
 await start(); await request('anonymous','/api/providers/capabilities','GET',undefined,false,401);await request('fresh-auth','/api/auth/status','GET',undefined,false);await request('register','/api/auth/register','POST',credentials,false,200);assert(token);
 const capabilities=await request('capabilities','/api/providers/capabilities');assert.equal(capabilities.data.providers.length,5);
 await request('retired','/api/providers/cursor/cli','GET',undefined,true,410);
 const newIds=[];for(const [i,provider] of ['codex','claude','opencode','zcode','antigravity'].entries()){
  const body={provider,projectPath:project,initialMessage:`Fixture ${i}: 真实标题 ${provider}`,clientRequestId:'req-'+i};
  // Concurrent repeated first-submit. Only the two direct responses are compared (same attempt, no scheduling assumption).
  const pair=await Promise.all([request('allocate-'+provider+'-a','/api/providers/sessions','POST',body,true,201,false),request('allocate-'+provider+'-b','/api/providers/sessions','POST',body,true,201,false)]);assert.deepEqual(pair[0],pair[1]);save('allocate-'+provider+'-identical-replies',pair);const id=pair[0].data.sessionId;assert(!newIds.includes(id));alias(id);newIds.push(id);ids.add(id);
 }
 let expected=newIds.map((id,i)=>({id,title:`Title ${i}`,pinned:false,archived:false}));
 for(const [i,x] of expected.entries())await request('name-'+i,`/api/providers/sessions/${x.id}`,'PUT',{summary:x.title});
 const existing=snapshot();assert.equal(existing.sessions.length,6);assert(existing.sessions.filter(x=>ids.has(x.session_id)).every(x=>x.provider_session_id===null));alias(existing.projects[0].project_id);
 let c=await connect();const ws1=await exchange(c,'ws-subscribe-batch',{type:'chat.subscribe',sessions:[{sessionId:newIds[0],lastSeq:0},{sessionId:newIds[4],lastSeq:0}]},['chat_subscribed','chat_subscribed']);assert.deepEqual(ws1.map(x=>x.sessionId),[newIds[0],newIds[4]]);assert(ws1.every(x=>x.isProcessing===false&&x.lastSeq===0));
 const pe=await exchange(c,'ws-invalid-cursor',{type:'chat.subscribe',sessions:[{sessionId:newIds[0],lastSeq:-1},{sessionId:newIds[1],lastSeq:0}]},['protocol_error','chat_subscribed']);assert.equal(pe[0].code,'INVALID_SUBSCRIPTION');assert.equal(pe[1].sessionId,newIds[1]);
 const unknown=await exchange(c,'ws-unknown',{type:'fixture.nothing'},['protocol_error']);assert.equal(unknown[0].code,'UNKNOWN_MESSAGE_TYPE');const missing=await exchange(c,'ws-no-run',{type:'chat.abort',sessionId:newIds[3]},['protocol_error']);assert.equal(missing[0].code,'NO_ACTIVE_RUN');
 c.ws.close();c=await connect();const rr=await exchange(c,'ws-reconnect',{type:'chat.subscribe',sessions:[{sessionId:newIds[0],lastSeq:0,streamEpoch:ws1[0].streamEpoch}]},['chat_subscribed']);assert.equal(rr[0].streamEpoch,ws1[0].streamEpoch);assert.equal(rr[0].stale,false);c.ws.close();
 for(const [i,op] of ops.entries()){const x=expected[op.slot],mode=op.mode;const p=`/api/providers/sessions/${x.id}`;
  if(mode===0){x.title=`New-${i}: 例子👋 ${op.name.trim()}!`;await request('operation-'+i,p,'PUT',{summary:x.title})}
  else if(mode===1){x.pinned=op.value;await request('operation-'+i,p+'/pin','PUT',{isPinned:x.pinned})}
  else if(mode===2){const response=await request('operation-'+i,p+'/pin','PUT',{isPinned:'false'},true,400);assertError(response,'INVALID_SESSION_PINNED')}
  else{const response=await request('operation-'+i,p,'PUT',{summary:'   '},true,400);assertError(response,'INVALID_SESSION_SUMMARY')}
  const row=sql(`SELECT custom_name,isPinned,title_source,name_locked FROM sessions WHERE session_id='${x.id}'`)[0];assert.deepEqual(row,{custom_name:x.title,isPinned:Number(x.pinned),title_source:'user',name_locked:1},'repository side effect '+i);
 }
 for(const [i,limit,offset] of [[0,20,0],[1,20,20],[2,11,63],[3,0,0],[4,1,69],[5,1,70],[6,999,0]]){const h=await request('history-'+i,`/api/providers/sessions/${seeded}/messages?limit=${limit}&offset=${offset}`);assert(Array.isArray(h.data.messages));assert.equal(h.data.total,70);if(limit>0){assert.equal(h.data.messages.length,Math.max(0,Math.min(limit,70-offset)));assert.deepEqual(h.data.messages.map(m=>m.content),entries.slice(Math.max(0,70-offset-limit),Math.max(0,70-offset)).map(e=>e.message.content[0].text),'history order');}}
 await request('bad-history',`/api/providers/sessions/${seeded}/messages?limit=-1`,'GET',undefined,true,400);
 // archive, restore and persistence across server restart (the seeded native file must survive).
 await request('archive',`/api/providers/sessions/${newIds[2]}`,'DELETE');const archived=sql(`SELECT isArchived FROM sessions WHERE session_id='${newIds[2]}'`)[0];assert.equal(archived.isArchived,1);await request('restore',`/api/providers/sessions/${newIds[2]}/restore`,'POST');assert.equal(sql(`SELECT isArchived FROM sessions WHERE session_id='${newIds[2]}'`)[0].isArchived,0);
 await browserJourney();save('database-before-restart',snapshot());await stop();await start();await request('not-fresh-auth','/api/auth/status','GET',undefined,false);const login=await request('relogin','/api/auth/login','POST',credentials,false);token=login.token;assert(token);await request('history-restarted',`/api/providers/sessions/${seeded}/messages?limit=20&offset=0`);save('database-after-restart',snapshot());assert.equal(fs.readFileSync(file,'utf8'),entries.map(JSON.stringify).join('\n')+'\n');save('transcript-exact',true);
 const result={schema:1,sha,seed:a.seed,trace:trace.map(x=>norm(x))};fs.writeFileSync(a.out,JSON.stringify(result,null,2)+'\n');if(a.compare){const b=JSON.parse(fs.readFileSync(a.compare,'utf8'));assert.equal(b.seed,result.seed);assert.deepEqual(result.trace,b.trace,'Behavior delta');}
 console.log('PASS',sha,trace.length,'observations',createHash('sha256').update(JSON.stringify(result.trace)).digest('hex'));
}finally{await stop();console.log('Scratch',scratch)}
