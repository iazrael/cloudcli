#!/usr/bin/env node
// Isolated native worker lifetime probe. Only prerecorded local WAV data.
import {fork, spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
const [packageRoot,modelDir,wav,worker]=process.argv.slice(2).map(p=>path.resolve(p));
if(!worker)throw new Error('Usage: node native-asr-stress.mjs <installed package root> <verified model dir> <local WAV> <compiled worker.js>');
const require=createRequire(path.join(packageRoot,'package.json'));
const native=require('sherpa-onnx-node');
const platform=process.platform==='win32'?'win':process.platform;
const loader=path.dirname(createRequire(require.resolve('sherpa-onnx-node/package.json')).resolve('sherpa-onnx-'+platform+'-'+process.arch+'/package.json'));
const env=process.platform==='darwin'?{DYLD_LIBRARY_PATH:loader}:process.platform==='win32'?{PATH:loader,SystemRoot:process.env.SystemRoot}:{LD_LIBRARY_PATH:loader};
const audio=native.readWave(wav);
if(audio.sampleRate!==16000)throw new Error('expected 16 kHz');
const pcm=Buffer.alloc(audio.samples.length*2);
for(let i=0;i<audio.samples.length;i++)pcm.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round(audio.samples[i]*32768))),i*2);
const generation=randomUUID();
const child=fork(worker,[modelDir,generation],{execPath:process.execPath,execArgv:[],cwd:modelDir,env,serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']});
const pending=new Map();
let id=0,accept;
const ready=new Promise((resolve,reject)=>{accept=resolve;setTimeout(()=>reject(new Error('startup timeout')),20000).unref()});
child.on('message',m=>{
  if(m.generation!==generation)return;
  if(m.kind==='ready')accept();
  if(m.kind==='ack'||m.kind==='error'){
    const call=pending.get(m.id);
    if(!call)return;
    clearTimeout(call.alarm); pending.delete(m.id);
    m.kind==='ack'?call.resolve(m.text):call.reject(new Error('worker rejected operation'));
  }
});
child.on('exit',()=>{for(const call of pending.values()) {clearTimeout(call.alarm);call.reject(new Error('worker exited'));}pending.clear()});
async function operation(operation,turnId,pcm){
  const token=++id;
  return new Promise((resolve,reject)=>{const alarm=setTimeout(()=>reject(new Error('operation timeout')),5000);pending.set(token,{resolve,reject,alarm});child.send({id:token,operation,turnId,pcm});});
}
async function turn(cancel){
  const turnId=randomUUID();
  await operation('open',turnId);
  for(let i=0;i<pcm.length;i+=1280)await operation('audio',turnId,pcm.subarray(i,i+1280));
  const text=await operation(cancel?'cancel':'finish',turnId);
  if(!cancel&&!text.trim())throw new Error('expected recognized text');
}
const rss=()=>process.platform==='win32'?null:Number(spawnSync('/bin/ps',['-o','rss=','-p',String(child.pid)],{encoding:'utf8'}).stdout?.trim())||null;
const samples=[];
let finished=0,cancelled=0;
try{
  await ready;
  for(let i=0;i<50;i++){
    // Alternate mixed finish and cancel. Every pair keeps two real streams open.
    await Promise.all([turn(false),turn(true)]);
    finished++;cancelled++;
    if((i+1)%5===0){const row={finished,cancelled,rssKiB:rss()};samples.push(row);console.error(JSON.stringify(row))}
  }
  console.log(JSON.stringify({finished,cancelled,pending:pending.size,samples}));
}finally{
  if(child.exitCode===null&&child.signalCode===null){
    const exit=new Promise(resolve=>child.once('exit',resolve));child.kill();await exit;
  }
}
