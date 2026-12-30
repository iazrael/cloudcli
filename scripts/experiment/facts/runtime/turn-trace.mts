/** Isolated deterministic runtime boundary; actual socket and gateway, no LLMs or persisted user data. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const root=process.cwd(), dir=await mkdtemp(join(tmpdir(),'cloudcli-turn-trace-'));
process.env.DATABASE_PATH=join(dir,'auth.db');
const load=(file:string)=>import(pathToFileURL(join(root,file)).href);
const {createWebSocketServer,chatRunRegistry,runDetachedChatTurn,validateInteractiveVoiceTurn,submitInteractiveVoiceTurn,abortDetachedChatTurn,setExecutionSessionHook,setBotSessionTurnHook}=await load('server/modules/websocket/index.ts');
const {initializeDatabase,closeConnection,sessionsDb,userDb,botsDb}=await load('server/modules/database/index.ts');
const {WebSocket}=await load('node_modules/ws/wrapper.mjs');
const originalConsoleLog=console.log;
console.log=()=>{};
await initializeDatabase();
const user=Number(userDb.createUser('runtime-fixture','unused').id);
const bot=botsDb.create({botId:'fixture-bot',projectPath:dir,slug:'fixture',name:'Fixture',defaultProvider:'claude',permissionMode:'default'});
const trace:any[]=[];
const measuredRounds=Number(process.env.BENCH_ROUNDS??1);
const warmupRounds=Number(process.env.BENCH_WARMUP??0);
let round=0;
let next:{caseId:string,provider:string,mode:string,resolveApproval?:(a:boolean)=>void,active?:boolean,allowAbort?:boolean};
const canonical=(v:any):any=>{
 if(typeof v==='function')return '<callback>';
 if(typeof v==='string')return v.replaceAll(dir,'<fixture>').replaceAll(basename(dir),'<fixture-name>').replaceAll('round'+round+'-','').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,'<uuid>');
 if(Array.isArray(v))return v.map(canonical);
 if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,val])=>[k,['timestamp','lastActivity'].includes(k) && typeof val==='string' && !Number.isNaN(Date.parse(val)) ? '<time>' : canonical(val)]));
 return v;
};
const runtime={
 hasRuntime:()=>true,
 hasBackgroundWork:()=>false,isBackgroundWorkPending:()=>false,hasSessionWork:()=>false,
 getPendingApprovalsForSession:(id:string)=>next?.active&&next.resolveApproval?[{requestId:'approval-'+id}]:[],
 supportsInputAcceptance:(provider:string)=>provider==='claude',
 resolveToolApproval:(requestId:string,decision:any)=>{trace.push(['approval',requestId,decision]);next.resolveApproval?.(decision.allow===true);next.resolveApproval=undefined;},
 abort:async(provider:string,id:string)=>{trace.push(['abort',provider,id]);if(!next.allowAbort)return false;next.resolveApproval?.(false);next.resolveApproval=undefined;next.active=false;return true;},
 run:async(provider:string,prompt:string,options:any,writer:any)=>{
  trace.push(['runtime',provider,prompt,canonical(options)]);
  next.active=true;
  if(typeof options.onBeforeInputAccepted==='function' && !options.onBeforeInputAccepted())throw new Error('claim not accepted');
  if(typeof options.onInputAccepted==='function'){trace.push(['input-consumed']);options.onInputAccepted();}
  writer.setSessionId('native-'+next.caseId);
  writer.send({id:'assistant-'+next.caseId,kind:'text',provider,role:'assistant',content:'Deterministic answer'});
  if(next.mode==='error'){next.active=false;throw new Error('deterministic failure');}
  if(next.mode==='approval'||next.mode==='cancel'){
   const answer=new Promise<boolean>(r=>{next.resolveApproval=r;});
   writer.send({kind:'permission_request',provider,requestId:'approval-'+next.caseId,toolName:'Read',input:{path:'fixture.txt'}});
   const allowed=await answer;
   if(!next.active){writer.send({kind:'complete',provider,exitCode:0,aborted:true});return {success:false,terminalStatus:'interrupted'};}
   writer.send({kind:'permission_resolved',provider,requestId:'approval-'+next.caseId});
   trace.push(['engine-allowed',allowed]);
  }
  if(typeof options.onUserInputPersisted==='function')options.onUserInputPersisted(true);
  writer.send({kind:'complete',provider,exitCode:0});
  next.active=false;
  return {success:true,terminalStatus:'completed',engineTurnId:'engine-'+next.caseId};
 },
};
const deps={runtime};
setExecutionSessionHook(async(id:string,prompt:string,mode?:string)=>{
 trace.push(['execution-hook',id,prompt,mode]);return {settle:async(outcome:any)=>{trace.push(['execution-settle',outcome]);}};
});
setBotSessionTurnHook(async(input:any)=>{
 trace.push(['bot-hook',canonical(input)]);
 return {allowed:true,command:input.command,sessionMcpServers:[],permissionMode:'default', release:(outcome:any)=>{trace.push(['bot-release',outcome]);}};
});
const server=createServer();
const wss=createWebSocketServer(server,{verifyClient:{isPlatform:false,authenticateWebSocket:(token:string)=>token==='fixture-token'?{id:user,username:'fixture'}:null},chat:deps,shell:{},getPluginPort:()=>null});
await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
const url='ws://127.0.0.1:'+(server.address() as any).port+'/ws?token=fixture-token';
const socket=async()=>{
 const ws=new WebSocket(url), frames:any[]=[];ws.on('message',(b:any)=>frames.push(JSON.parse(String(b))));await once(ws,'open');
 return {ws,frames};
};
async function waitUntil(fn:()=>boolean,desc:string){for(let i=0;i<2000;i++){if(fn())return; await new Promise(r=>setTimeout(r,1));} throw new Error('Timeout waiting for '+desc);}
async function waitFrame(s:any,predicate:()=>boolean,desc:string){
 if(predicate())return;
 await new Promise<void>((resolve,reject)=>{
  const timer=setTimeout(()=>{s.ws.off('message',onMessage);reject(new Error('Timeout waiting for '+desc));},5000);
  function onMessage(){if(predicate()){clearTimeout(timer);s.ws.off('message',onMessage);resolve();}}
  s.ws.on('message',onMessage);onMessage();
 });
}
async function close(s:any){const closing=once(s.ws,'close');s.ws.close();await closing;}
const samples:any[]=[]; let cases:any[]=[];
const digest=(rows:any[])=>createHash('sha256').update(JSON.stringify(rows.map(c=>[c.id,c.item]))).digest('hex');
let baselineDigest:string|undefined;
try{
 for(round=0;round<warmupRounds+measuredRounds;round++){
 cases=[];
 for(const source of ['web','voice','scheduled','im'] as const){
  for(const mode of ['normal','approval','cancel','error'] as const){
   if(source==='voice'&&(mode==='approval'||mode==='cancel'))continue;
   if(source==='im'&&mode==='approval')continue;
   const caseId=source+'-'+mode,id='round'+round+'-'+caseId,provider='claude';next={caseId:id,provider,mode,allowAbort:true};
   sessionsDb.createAppSession(id,provider,dir,'fixture');
   if(source==='im')sessionsDb.setSessionBotId(id,bot.bot_id);
   trace.length=0;
   const first=await socket();
   first.ws.send(JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:id,lastSeq:0}]}));
   await waitFrame(first,()=>first.frames.some((f:any)=>f.kind==='chat_subscribed'),'initial subscribe');
   // Control timing starts at the externally visible submit and ends after terminal delivery.
   const start=performance.now();
   let receipt:Promise<any>|undefined;
   if(source==='web')first.ws.send(JSON.stringify({type:'chat.send',sessionId:id,content:' fixture prompt ',options:{permissionMode:'default'}}));
   else if(source==='voice'){
    const validation=await validateInteractiveVoiceTurn({userId:user,sessionId:id,options:{permissionMode:'default'}},deps);assert.ok(validation.allowed);
    receipt=submitInteractiveVoiceTurn({userId:user,sessionId:id,content:' fixture prompt ',...validation,
      onBeforeEngineLaunch:(info:any)=>{trace.push(['voice-claim',info]);return true;},onLaunchAccepted:(runId:string)=>{trace.push(['voice-accepted',runId]);}},deps);
   }else{
    receipt=runDetachedChatTurn({sessionId:id,userId:user,content:' fixture prompt ',options:{permissionMode:'default'},botRunSource:source,
     ...(source==='im'?{permissionCeiling:'default',unattendedApprovalTimeoutMs:10000}:{}),
     onRunCreated:(info:any)=>trace.push(['run-created',info]),
     onBeforeEngineLaunch:()=>{trace.push(['prelaunch']);return{allowed:true};},
     onBeforeInputAccepted:()=>{trace.push(['claim-input']);return true;},
     onRunStarted:()=>trace.push(['accepted'])},deps);
   }
   let replay:any[]=[], abortResult:unknown;
   if(mode==='approval'||mode==='cancel'){
    await waitFrame(first,()=>first.frames.some((f:any)=>f.kind==='permission_request'),'approval request');
    const lastSeq=first.frames.find((f:any)=>f.kind==='permission_request').seq;
    await close(first);
    const reconnect=await socket();
    reconnect.ws.send(JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:id,lastSeq:lastSeq-1}]}));
    await waitFrame(reconnect,()=>reconnect.frames.length>=2,'replay');
    assert.ok(reconnect.frames.some((f:any)=>f.kind==='permission_request'));
    if(mode==='cancel'){
     next.allowAbort=false;
     if(source==='web'){
      reconnect.ws.send(JSON.stringify({type:'chat.abort',sessionId:id}));
      await waitFrame(reconnect,()=>reconnect.frames.some((f:any)=>f.kind==='protocol_error'),'refused abort');
     }else{const rejected=await abortDetachedChatTurn({sessionId:id},deps);assert.equal(rejected.aborted,false);}
     next.allowAbort=true;
     if(source==='web')reconnect.ws.send(JSON.stringify({type:'chat.abort',sessionId:id}));
     else abortResult=await abortDetachedChatTurn({sessionId:id},deps);
    }else reconnect.ws.send(JSON.stringify({type:'chat.permission-response',requestId:'approval-'+id,allow:true}));
    await waitFrame(reconnect,()=>reconnect.frames.some((f:any)=>f.kind==='complete'),'terminal after reconnect');
    replay=reconnect.frames;await close(reconnect);
   }else{await waitFrame(first,()=>first.frames.some((f:any)=>f.kind==='complete'),'terminal');await close(first);}
   const elapsedMs=performance.now()-start;
   const result=receipt?await receipt:null;
   await waitUntil(()=>!chatRunRegistry.isProcessing(id),'run settlement');
   if(mode==='cancel'){const frames=first.frames.concat(replay);assert.ok(frames.some(f=>f.kind==='complete'&&f.aborted));}
   const row=sessionsDb.getSessionById(id);
   const item=canonical({source,mode,trace,first:first.frames,replay,result,abortResult,
      row:{provider:row.provider,providerSessionId:row.provider_session_id,permissionMode:row.permission_mode,model:row.model,effort:row.effort}});
   cases.push({id:caseId,item,elapsedMs});
   chatRunRegistry.clearAll();
  }
 }
 const hash=digest(cases);
 if(baselineDigest)assert.equal(hash,baselineDigest,'Repeated behavior trace mismatch');
 baselineDigest=hash;
 samples.push({round, warmup:round<warmupRounds, wallMs:cases.filter(c=>c.id==='web-normal'||c.id==='web-approval').reduce((t,c)=>t+c.elapsedMs,0), elapsedMs:Object.fromEntries(cases.map(c=>[c.id,c.elapsedMs]))});
 }
}finally{
 setExecutionSessionHook(null);setBotSessionTurnHook(null);chatRunRegistry.clearAll();
 await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));closeConnection();await rm(dir,{recursive:true,force:true});console.log=originalConsoleLog;
}
console.log(JSON.stringify({digest:baselineDigest,cases,samples}));
