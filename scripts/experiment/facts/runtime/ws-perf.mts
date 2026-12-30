import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const root = process.cwd(), dir = await mkdtemp(join(tmpdir(), 'cloudcli-v3-ws-fixture-'));
process.env.DATABASE_PATH = join(dir,'auth.db');
const importFrom = (p:string) => import(pathToFileURL(join(root,p)).href);
const { createWebSocketServer, chatRunRegistry } = await importFrom('server/modules/websocket/index.ts');
const { initializeDatabase, closeConnection, sessionsDb } = await importFrom('server/modules/database/index.ts');
const { WebSocket } = await importFrom('node_modules/ws/wrapper.mjs');
const token='isolated-test-token';
const verifyClient={isPlatform:false, authenticateWebSocket:(given:string) => given===token ? {id:1,username:'fixture'} : null};
const server=createServer();
const runtime={ hasBackgroundWork:()=>false,isBackgroundWorkPending:()=>false,getPendingApprovalsForSession:()=>[] };
const wss=createWebSocketServer(server,{verifyClient,chat:{runtime},shell:{},getPluginPort:()=>null});
const oldLog=console.log;
console.log=()=>{};
await initializeDatabase(); sessionsDb.createAppSession('bench','codex',dir);
await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
const url='ws://127.0.0.1:'+(server.address() as any).port+'/ws?token='+token;
const socket=async()=>{const s=new WebSocket(url);await once(s,'open');return s;};
const collect=(s:any,n:number)=>new Promise<any[]>((resolve,reject)=>{
 const frames:any[]=[]; const timer=setTimeout(()=>{s.off('message',recv);reject(new Error('Expected '+n+' frames, got '+frames.length));},10000);
 function recv(data:any){frames.push(String(data));if(frames.length===n){clearTimeout(timer);s.off('message',recv);resolve(frames);}}
 s.on('message',recv);
});
const close=async(s:any)=>{const p=once(s,'close');s.close();await p;};
const rows:any[]=[];
const summarize=(xs:number[])=>{const a=[...xs].sort((x,y)=>x-y);const p=(x:number)=>a[Math.ceil(a.length*x)-1];return {n:a.length,p50:p(.5),p95:p(.95),p99:p(.99),samples:xs};};
try{
 const scenarios=[['short',20,96],['long',1000,1024],['large',80,48*1024]] as const;
 const iterations=Number(process.env.BENCH_RUNS??100);
 for (const [name,count,size] of scenarios){
  const data=Array.from({length:count},(_,i)=>({kind:'stream_delta',provider:'codex',id:'row'+i,content:('a中🙂1234'.repeat(size)).slice(0,size),timestamp:'2026-01-01T00:00:00Z'}));
  const liveMs:number[]=[],replayMs:number[]=[],cpuMs:number[]=[];let digest='';
  for(let i=0;i<iterations+1;i++){
   chatRunRegistry.clearAll();
   const live=await socket(), run=chatRunRegistry.startRun({ appSessionId:'bench',provider:'codex',providerSessionId:null,connection:null,userId:null });
   const ack=collect(live,1);live.send(JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:'bench',lastSeq:0}]}));await ack;
   const out=collect(live,count); const before=performance.now(), ub=process.cpuUsage();
   for(const frame of data)run.writer.send(frame);
   const cpu=process.cpuUsage(ub);const got=await out;const liveTime=performance.now()-before;
   await close(live);
   const reconnect=await socket(); const tail=Math.min(count,Math.max(2,Math.floor(count/4)));
   const replay=collect(reconnect,tail+1);const start=performance.now();reconnect.send(JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:'bench',lastSeq:count-tail}]}));
   const caught=await replay;const replayTime=performance.now()-start;
   const ackData=JSON.parse(caught[0]);assert.equal(ackData.kind,'chat_subscribed');assert.equal(ackData.lastSeq,count);assert.equal(ackData.stale,false);
   assert.deepEqual(caught.slice(1),got.slice(-tail));
   const canonical=got.map(x=>{const p=JSON.parse(x);delete p.streamEpoch;return JSON.stringify(p);}).join('\n');
   const next=createHash('sha256').update(canonical).digest('hex');if(digest)assert.equal(next,digest);digest=next;
   await close(reconnect);
   if(i){liveMs.push(liveTime);replayMs.push(replayTime);cpuMs.push((cpu.user+cpu.system)/1000);}
  }
  chatRunRegistry.clearAll();
  // Count serialization calls on the real stamped events, outside timing.
  const s=await socket(), run=chatRunRegistry.startRun({appSessionId:'bench',provider:'codex',providerSessionId:null,connection:null,userId:null });
  const ack=collect(s,1);s.send(JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:'bench',lastSeq:0}]}));await ack;
  const out=collect(s,count);
  let serializations=0; const orig=JSON.stringify;
  JSON.stringify=function(this:any,value:any,...args:any[]){ if(value?.kind==='stream_delta'&&value?.sessionId==='bench'&&typeof value?.seq==='number')serializations+=1;return orig.apply(this,[value,...args] as any);};
  try{for(const f of data)run.writer.send(f);}finally{JSON.stringify=orig;}
  await out;await close(s);
  rows.push({name,count,size,digest,live:summarize(liveMs),replay:summarize(replayMs),producerCpu:summarize(cpuMs),serializations});
 }
}finally{chatRunRegistry.clearAll();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));closeConnection();await rm(dir,{recursive:true,force:true});console.log=oldLog;}
console.log(JSON.stringify({rows,rss:process.memoryUsage().rss}));
