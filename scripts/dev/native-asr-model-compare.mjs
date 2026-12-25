#!/usr/bin/env node
// Controlled decoder/padding comparison, intentionally separate from pass/fail
// packaged-worker benchmark. Only local files and official native API.
import path from 'node:path';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
const [installed, model, corpus, scope='selected',decoder='both',paddingList='300,0'] = process.argv.slice(2);
if(!corpus) throw new Error('Usage: node native-asr-model-compare.mjs <runtime root> <model dir> <corpus dir> [selected|all] [both|beam|greedy] [comma-separated padding ms]');
const native=createRequire(path.resolve(installed,'package.json'))('sherpa-onnx-node');
let entries=JSON.parse(readFileSync(path.resolve(corpus,'manifest.json'),'utf8'));
if(scope!=='all')entries=entries.filter(e=>/(00|01|02)\.wav$/.test(e.wav));
const units=(x,l)=>l==='en'?x.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,' ').trim().split(/\s+/u).filter(Boolean):[...x.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')];
function edits(a,b){
  let prev=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){
    const curr=[i];
    for(let j=1;j<=b.length;j++) curr[j]=Math.min(curr[j-1]+1,prev[j]+1,prev[j-1]+Number(a[i-1]!==b[j-1]));
    prev=curr;
  }
  return prev[b.length];
}
const paddingMs=paddingList.split(',').map(Number);
if(!paddingMs.length||paddingMs.some(n=>!Number.isInteger(n)||n<0||n>2000))throw new Error('invalid padding milliseconds');
for(const decodingMethod of decoder==='beam'?['modified_beam_search']:decoder==='greedy'?['greedy_search']:['greedy_search','modified_beam_search']){
  const recognizer=new native.OnlineRecognizer({featConfig:{sampleRate:16000,featureDim:80},modelConfig:{transducer:Object.fromEntries(['encoder','decoder','joiner'].map(n=>[n,path.resolve(model,n+'-epoch-99-avg-1.int8.onnx')])),tokens:path.resolve(model,'tokens.txt'),numThreads:2,provider:'cpu',debug:0},decodingMethod,maxActivePaths:4,enableEndpoint:1});
  for(const padMs of paddingMs){
    const output=[];
    for(const entry of entries){
      const wave=native.readWave(path.resolve(corpus,entry.wav));
      const stream=recognizer.createStream(), pieces=[];
      if(padMs)stream.acceptWaveform({samples:new Float32Array(padMs*16),sampleRate:16000});
      let onset=0,first=null;
      for(let i=0;i+160<=wave.samples.length;i+=160){
        const frame=wave.samples.subarray(i,i+160);
        if(Math.sqrt(frame.reduce((a,x)=>a+x*x,0)/160)>=0.01){onset=i/16;break;}
      }
      let totalDecodeMs=0;
      for(let i=0;i<wave.samples.length;i+=640){
        const start=performance.now();
        stream.acceptWaveform({samples:wave.samples.subarray(i,i+640),sampleRate:16000});
        while(recognizer.isReady(stream))recognizer.decode(stream);
        const elapsed=performance.now()-start;
        totalDecodeMs+=elapsed;
        const partial=recognizer.getResult(stream).text.trim();
        if(first===null&&partial) first=Math.max(0,Math.min(i+640,wave.samples.length)/16-onset)+elapsed;
        if(recognizer.isEndpoint(stream)){pieces.push(partial);recognizer.reset(stream);}
      }
      stream.acceptWaveform({samples:new Float32Array(8000),sampleRate:16000});
      stream.inputFinished();
      while(recognizer.isReady(stream))recognizer.decode(stream);
      pieces.push(recognizer.getResult(stream).text.trim());
      const text=pieces.filter(Boolean).join(' ');
      const ref=units(entry.reference,entry.language);
      output.push({wav:entry.wav,language:entry.language,text,errors:edits(ref,units(text,entry.language)),units:ref.length,estimatedFirstMs:first,rtf:totalDecodeMs/(wave.samples.length/16)});
    }
    const summary={};
    for(const row of output){
      const s=summary[row.language]??={errors:0,units:0};
      s.errors+=row.errors;s.units+=row.units;
    }
    console.log(JSON.stringify({decodingMethod,padMs,summary,output}));
  }
}
