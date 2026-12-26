#!/usr/bin/env node
// Runs only against a caller-provided local model, test corpus and installed
// package. No microphone, model download, remote service or real Agent.
import { createRequire } from 'node:module';
import { fork, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [runtimeArg, modelArg, corpusArg, workerArg, mode, requestedModel] = process.argv.slice(2);
if (!workerArg) throw new Error('Usage: node native-asr-benchmark.mjs <installed package root> <verified model dir> <corpus dir containing manifest.json> <compiled worker.js> [warm-only] [model-id]');
const runtime = path.resolve(runtimeArg);
const model = path.resolve(modelArg);
const corpus = path.resolve(corpusArg);
const worker = path.resolve(workerArg);
const { defaultModel, findModel } = await import(pathToFileURL(path.join(path.dirname(worker), 'model-manifest.js')).href);
const spec = requestedModel ? findModel(requestedModel) : defaultModel;
if (!spec) throw new Error('Unknown built-in model ID');
const [encoder, decoder, joiner, tokens] = spec.files.map(([name]) => path.join(model, name));
const require = createRequire(path.join(runtime, 'package.json'));
const nodePkg = require('sherpa-onnx-node');
const platform = process.platform === 'win32' ? 'win' : process.platform;
const platformPkg = 'sherpa-onnx-' + platform + '-' + process.arch;
const loader = path.dirname(createRequire(require.resolve('sherpa-onnx-node/package.json')).resolve(platformPkg + '/package.json'));
const env = process.platform === 'darwin' ? { DYLD_LIBRARY_PATH: loader }
  : process.platform === 'win32' ? { PATH:loader, SystemRoot:process.env.SystemRoot }
    : { LD_LIBRARY_PATH:loader };
const m = JSON.parse(readFileSync(path.join(corpus, 'manifest.json'), 'utf8'));
const config = {
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: { transducer: { encoder, decoder, joiner }, tokens,numThreads:2,provider:'cpu',debug:0 },
  decodingMethod:'greedy_search',enableEndpoint:1,
};
const files = m.map(entry => {
  const wave = nodePkg.readWave(path.join(corpus, entry.wav));
  if (wave.sampleRate !== 16000) throw new Error('expected 16 kHz');
  const pcm = Buffer.alloc(wave.samples.length * 2);
  for (let i = 0; i < wave.samples.length; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(wave.samples[i]*32768))),i*2);
  // Approximate detectable onset: first 10 ms window whose RMS >= -40 dBFS.
  // Not a human-labeled Voicing Onset, and excludes network/browser scheduling.
  let onsetMs = 0;
  for (let i = 0; i+160<=wave.samples.length; i+=160) {
    const window = wave.samples.subarray(i,i+160);
    if (Math.sqrt(window.reduce((a, x) => a+x*x,0)/160)>=0.01) {onsetMs=i/16;break;}
  }
  let offsetMs = wave.samples.length / 16;
  for (let i = wave.samples.length - 160; i >= 0; i -= 160) {
    const window = wave.samples.subarray(i,i+160);
    if (Math.sqrt(window.reduce((a,x)=>a+x*x,0)/160) >= .01) { offsetMs=(i+160)/16; break; }
  }
  return {...entry, wave, pcm, onsetMs, offsetMs};
});
function direct(recognizer, file) {
  const stream = recognizer.createStream();
  const pieces=[];
  for(let i=0;i<file.wave.samples.length;i+=640) {
    stream.acceptWaveform({ samples:file.wave.samples.subarray(i,i+640),sampleRate:16000 });
    while(recognizer.isReady(stream)) recognizer.decode(stream);
    if(recognizer.isEndpoint(stream)) {pieces.push(recognizer.getResult(stream).text.trim());recognizer.reset(stream);}
  }
  stream.acceptWaveform({samples:new Float32Array(16 * (spec.tailPaddingMs ?? 500)),sampleRate:16000});
  stream.inputFinished();
  while(recognizer.isReady(stream))recognizer.decode(stream);
  pieces.push(recognizer.getResult(stream).text.trim());
  return pieces.filter(Boolean).join(' ');
}
class Worker {
  constructor(){
    this.generation=randomUUID(); this.id=0; this.pending=new Map();
    this.started=performance.now();
    this.child=fork(worker,[model,this.generation,spec.id],{execPath:process.execPath,execArgv:[],cwd:model,env,serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']});
    this.ready=new Promise((resolve,reject)=>{
      const alarm=setTimeout(()=>reject(new Error('worker startup timed out')),20000);
      this.child.on('message',packet=>{
        if(packet.generation!==this.generation)return;
        if(packet.kind==='ready'){clearTimeout(alarm);this.startMs=performance.now()-this.started;resolve();}
        else if(packet.kind==='subtitle')this.subtitle?.(packet.event);
        else {const call=this.pending.get(packet.id);if(!call)return;this.pending.delete(packet.id);clearTimeout(call.timeout);packet.kind==='ack'?call.resolve(packet.text):call.reject(new Error('worker failure'));}
      });
      this.child.on('error',reject);
      this.child.on('exit',()=>{
        clearTimeout(alarm);reject(new Error('worker exited'));
        for(const call of this.pending.values()){clearTimeout(call.timeout);call.reject(new Error('worker exited'));}
      });
    });
  }
  call(operation,turnId,pcm){
    return new Promise((resolve,reject)=>{
      const id=++this.id;
      this.pending.set(id,{resolve,reject,timeout:setTimeout(()=>reject(new Error('worker call timed out')),5000)});
      this.child.send({id,operation,turnId,pcm});
    });
  }
  async recognize(file){
    await this.ready;
    const turnId=randomUUID();
    const open=performance.now();
    await this.call('open',turnId);
    const openMs=performance.now()-open;
    let firstPartialAudioMs=null, firstPartialFrameMs=null, audioTime=0, frameStart=0, totalFrameMs=0,maxFrameMs=0;
    this.subtitle=event=>{
      if(firstPartialAudioMs===null&&event.text.trim()){firstPartialAudioMs=Math.max(0,audioTime-file.onsetMs);firstPartialFrameMs=performance.now()-frameStart;}
    };
    for(let i=0;i<file.pcm.length;i+=1280){
      audioTime=Math.min(i+1280,file.pcm.length)/32;
      frameStart=performance.now();
      await this.call('audio',turnId,file.pcm.subarray(i,i+1280));
      const ms=performance.now()-frameStart;totalFrameMs+=ms;maxFrameMs=Math.max(ms,maxFrameMs);
    }
    const finish=performance.now();
    const text=await this.call('finish',turnId);
    const finishMs=performance.now()-finish;
    const rssKiB=process.platform==='win32'?null:Number(spawnSync('/bin/ps',['-o','rss=','-p',String(this.child.pid)],{encoding:'utf8'}).stdout?.trim())||null;
    return {text,startMs:this.startMs,openMs,finishMs,rssKiB,firstPartialAudioMs, firstPartialFrameMs,
      // Virtual audio time + processing latency for the frame triggering the first subtitle; not a live-RTT measurement.
      firstPartialEstimateMs:firstPartialAudioMs===null?null:firstPartialAudioMs+firstPartialFrameMs, RTF:totalFrameMs/(file.wave.samples.length/16),maxFrameMs, finalVsSpeechEndMs:file.wave.samples.length/16+finishMs-file.offsetMs};
  }
  async close(){if(this.child.exitCode!==null||this.child.signalCode!==null)return;const exit=new Promise(resolve=>this.child.once('exit',resolve));this.child.kill();await exit;}
}
function editDist(a,b){
  let prev=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){
    const curr=[i];
    for(let j=1;j<=b.length;j++)curr[j]=Math.min(curr[j-1]+1,prev[j]+1,prev[j-1]+Number(a[i-1]!==b[j-1]));
    prev=curr;
  }
  return prev[b.length];
}
function units(text,language){
  const normalized=text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,' ');
  return language==='en'?normalized.trim().split(/\s+/u).filter(Boolean):[...normalized.replace(/\s/gu,'')];
}
const baseline=new nodePkg.OnlineRecognizer(config);
const results=[];
if(mode!=='warm-only')for(const file of files){
  const expected=direct(baseline,file);
  const coldWorker=new Worker();
  try {
    const metrics=await coldWorker.recognize(file);
    results.push({wav:file.wav,language:file.language,mode:'cold',reference:file.reference,expected,...metrics});
  } finally {await coldWorker.close();}
}
const warmWorker=new Worker();
try {
  await warmWorker.ready;
  for(const file of files){
    const metrics=await warmWorker.recognize(file);
    const expected=results.find(row=>row.wav===file.wav&&row.mode==='cold')?.expected??direct(baseline,file);
    results.push({wav:file.wav,language:file.language,mode:'warm',reference:file.reference,expected,...metrics});
  }
} finally {await warmWorker.close();}
function describe(values){
  const rows=values.filter(v=>v!==null).sort((a,b)=>a-b);
  const percentile=p=>rows.length?rows[Math.ceil(p*rows.length)-1]:null;
  return {p50:percentile(.5),p95:percentile(.95),max:rows.at(-1)??null};
}
const summary={};
for(const mode of ['cold','warm']){
  const rows=results.filter(r=>r.mode===mode);
  if(!rows.length) continue;
  summary[mode]=Object.fromEntries(['startMs','openMs','finishMs','firstPartialEstimateMs','RTF','maxFrameMs','rssKiB','finalVsSpeechEndMs'].map(k=>[k,describe(rows.map(r=>r[k]))]));
  for(const language of ['en','zh','mix']){
    const subset=rows.filter(r=>r.language===language);
    let baselineErrors=0,workerErrors=0,denom=0,diff=0;
    for(const row of subset){
      const ref=units(row.reference,language), expected=units(row.expected,language), actual=units(row.text,language);
      denom+=ref.length;baselineErrors+=editDist(ref,expected);workerErrors+=editDist(ref,actual);diff+=editDist(expected,actual);
    }
    summary[mode][language]={metric:language==='en'?'WER':'CER',baseline:baselineErrors/denom,worker:workerErrors/denom,deltaPercentagePoints:100*(workerErrors-baselineErrors)/denom,baselineWorkerEdits:diff};
  }
}
console.log(JSON.stringify({modelId:spec.id, revision:spec.revision, tailPaddingMs:spec.tailPaddingMs ?? 500, runtime:process.version,arch:process.arch,platform:process.platform,summary,results},null,2));
