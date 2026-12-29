import fs from 'node:fs';
import vm from 'node:vm';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { clearVoiceDiagnostics, readVoiceDiagnostics } from '@/shared/diagnostics/voiceDiagnostics';
import { VOICE_MAX_DRAFT_CHARS } from '@shared/protocol/voice';

const api = vi.hoisted(() => ({ asrTicket: vi.fn(), asrStatus: vi.fn() }));
vi.mock('@/shared/api', () => ({api:{voice:api}}));

const stop = vi.fn();
let permission: ReturnType<typeof Promise.resolve>;
const sockets: FakeSocket[] = [];
const nodes: FakeNode[] = [];
const latest = () => sockets.at(-1)!;
const node = () => nodes.at(-1)!;
class FakeSocket {
  static OPEN = 1;
  static CLOSING = 2;
  readyState = 0;
  bufferedAmount = 0;
  sent: unknown[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onerror?: () => void;
  onmessage?: (event:{data:string}) => void;
  constructor(public url:string, public protocols:string[]) { sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() {this.readyState = 3; this.onclose?.();}
  send(data:unknown) {this.sent.push(data);}
  deliver(data:Record<string,unknown>) {this.onmessage?.({data:JSON.stringify(data)});}
}
class FakeContext {
  static instances: FakeContext[] = [];
  state = 'running';
  audioWorklet = {addModule:vi.fn(async () => undefined)};
  destination = {};
  resume = vi.fn(async () => { this.state = 'running'; });
  suspend = vi.fn(async () => { this.state = 'suspended'; });
  close = vi.fn(async () => {this.state = 'closed';});
  constructor() { FakeContext.instances.push(this); }
  createMediaStreamSource() {return {connect:vi.fn(),disconnect:vi.fn()};}
}
class FakeNode {
  port = {onmessage: null as null | ((e:{data:unknown})=>void),postMessage:vi.fn()};
  connect = vi.fn();
  disconnect = vi.fn();
  constructor(){nodes.push(this);}
  emit(data:unknown){this.port.onmessage?.({data});}
}
const stream = {getTracks:()=>[{stop,onended:null}]};
const target = async () => ({sessionId:'session-1',options:{model:'test'}});
const ok = (value:unknown)=>new Response(JSON.stringify(value));
beforeEach(() => {
  vi.clearAllMocks();
  FakeContext.instances.length = 0;
  clearVoiceDiagnostics();
  localStorage.clear();
  permission = Promise.resolve(stream);
  api.asrTicket.mockImplementation(async () => ok({ticket:'single-use'}));
  vi.stubGlobal('isSecureContext',true);
  vi.stubGlobal('WebSocket',FakeSocket);
  vi.stubGlobal('AudioContext',FakeContext);
  vi.stubGlobal('AudioWorkletNode',FakeNode);
  Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:()=>permission}});
});
afterEach(()=>vi.unstubAllGlobals());

async function ready(accepted = vi.fn()) {
  const hook = renderHook(({scope}) => useVoiceInput(scope,target,accepted,'1'), {initialProps:{scope:'session-1'}});
  await act(async()=>hook.result.current.start());
  act(()=>latest().open());
  await act(async()=>latest().deliver({type:'ready',turnId:'turn',codec:'pcm_s16le',rate:16000,channels:1}));
  await waitFor(()=>expect(hook.result.current.state).toBe('connecting'));
  return hook;
}
test('single-use same-origin ticket, ordered binary PCM, revised independent subtitles and one finish', async()=>{
  const accepted = vi.fn();
  const hook = await ready(accepted);
  expect(latest().url.endsWith('/ws/voice')).toBe(true);
  expect(latest().protocols).toEqual(['cloudcli-voice-v1','ticket.single-use']);
  const start = JSON.parse(latest().sent[0] as string);
  expect(start.sessionId).toBe('session-1');
  expect(start.clientRequestId).toMatch(/^\d{13}-[0-9a-f-]+$/);
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640).fill(123)}));
  expect(hook.result.current.state).toBe('recording');
  act(()=>latest().deliver({type:'partial',turnId:'turn',segment:0,revision:1,text:'first'}));
  act(()=>latest().deliver({type:'partial',turnId:'turn',segment:0,revision:2,text:'final'}));
  act(()=>latest().deliver({type:'partial',turnId:'turn',segment:0,revision:1,text:'stale'}));
  expect(hook.result.current.text).toBe('final');
  act(()=>hook.result.current.finish());
  act(()=>hook.result.current.finish());
  expect(node().port.postMessage).toHaveBeenCalledTimes(1);
  act(()=>node().emit({type:'pcm',samples:Int16Array.from([-32768,32767])}));
  act(()=>node().emit({type:'flushed'}));
  const frame=new DataView(latest().sent[1] as ArrayBuffer);
  expect([frame.getUint32(0,true),frame.getUint32(4,true),frame.getInt16(8,true)]).toEqual([1,0,123]);
  const tail=new DataView(latest().sent[2] as ArrayBuffer);
  expect([tail.getUint32(4,true),tail.getInt16(8,true),tail.getInt16(10,true)]).toEqual([1,-32768,32767]);
  expect(JSON.parse(latest().sent[3] as string)).toEqual({type:'finish',turnId:'turn',lastSeq:1});
  latest().deliver({type:'receipt',turnId:'turn',clientRequestId:start.clientRequestId,sessionId:'session-1',status:'accepted'});
  await waitFor(()=>expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1'));
  expect(stop).toHaveBeenCalled();
  expect(hook.result.current.state).toBe('idle');
});
test('release freezes the draft; only a draft-capable host receives it in the finish frame', async()=>{
  let draft='第一版草稿';
  const accepted=vi.fn();
  const hook=renderHook(()=>useVoiceInput('session-1',target,accepted,'1',()=>draft));
  await act(async()=>hook.result.current.start());
  act(()=>latest().open());
  await act(async()=>latest().deliver({type:'ready',turnId:'turn',codec:'pcm_s16le',rate:16000,channels:1,supportsDraft:true}));
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640).fill(123)}));
  await waitFor(()=>expect(hook.result.current.state).toBe('recording'));
  act(()=>hook.result.current.finish());
  // A draft write after release must not leak into the already-frozen finish frame.
  draft='释放之后才改的新草稿';
  act(()=>node().emit({type:'flushed'}));
  const start=JSON.parse(latest().sent[0] as string);
  expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({type:'finish',turnId:'turn',lastSeq:0,draft:'第一版草稿'});
  expect(hook.result.current.submittedDraftRef.current).toBe('第一版草稿');
  latest().deliver({type:'receipt',turnId:'turn',clientRequestId:start.clientRequestId,sessionId:'session-1',status:'accepted'});
  await waitFor(()=>expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1'));

  // An older host without the capability keeps the turn transcript-only: no draft on
  // the wire and no submitted snapshot for the composer to clear against.
  const legacy=renderHook(()=>useVoiceInput('session-2',target,undefined,'1',()=>'不会被发送的草稿'));
  await act(async()=>legacy.result.current.start());
  act(()=>latest().open());
  await act(async()=>latest().deliver({type:'ready',turnId:'turn-legacy',codec:'pcm_s16le',rate:16000,channels:1}));
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640).fill(123)}));
  await waitFor(()=>expect(legacy.result.current.state).toBe('recording'));
  act(()=>legacy.result.current.finish());
  act(()=>node().emit({type:'flushed'}));
  expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({type:'finish',turnId:'turn-legacy',lastSeq:0});
  expect(legacy.result.current.submittedDraftRef.current).toBeNull();
});
test('a draft past the character cap fails locally instead of overflowing the socket', async()=>{
  const hook=renderHook(()=>useVoiceInput('session-1',target,undefined,'1',()=>'超'.repeat(VOICE_MAX_DRAFT_CHARS+1)));
  await act(async()=>hook.result.current.start());
  act(()=>latest().open());
  await act(async()=>latest().deliver({type:'ready',turnId:'turn',codec:'pcm_s16le',rate:16000,channels:1,supportsDraft:true}));
  act(()=>latest().deliver({type:'partial',turnId:'turn',segment:0,revision:1,text:'已经显示的转写'}));
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640).fill(123)}));
  await waitFor(()=>expect(hook.result.current.state).toBe('recording'));
  act(()=>hook.result.current.finish());
  act(()=>node().emit({type:'flushed'}));
  // No finish frame may leave: an oversized draft would close the socket as a plain
  // cancel (1009) and silently drop the already-shown transcript.
  expect(latest().sent.every(frame=>typeof frame!=='string'||!frame.includes('"finish"'))).toBe(true);
  expect(hook.result.current.error).toBe('draft_too_long');
  // The recognized text is preserved for the composer's failure restore.
  expect(hook.result.current.text).toBe('已经显示的转写');
});
test('existing PCM updates an ephemeral RMS meter at most every 100ms without changing wire frames', async () => {
  const hook = await ready();
  const meter = document.createElement('span');
  const wave = document.createElement('div');
  Object.defineProperty(hook.result.current.waveformRef, 'current', {value:wave,writable:true});
  Object.defineProperty(hook.result.current.meterRef, 'current', {value:meter,writable:true});
  const clock = vi.spyOn(performance, 'now');
  try {
    clock.mockReturnValue(1000);
    act(()=>node().emit({type:'pcm',samples:new Int16Array(640)}));
    expect(meter.style.getPropertyValue('--voice-level')).toBe('0.000');
    clock.mockReturnValue(1050);
    act(()=>node().emit({type:'pcm',samples:new Int16Array(640).fill(20000)}));
    expect(meter.style.getPropertyValue('--voice-level')).toBe('0.000');
    clock.mockReturnValue(1100);
    act(()=>node().emit({type:'pcm',samples:new Int16Array(640).fill(20000)}));
    expect(Number(meter.style.getPropertyValue('--voice-level'))).toBeGreaterThan(.9);
    expect(Number(wave.style.getPropertyValue('--wave-23'))).toBeGreaterThan(.9);
    expect(wave.style.getPropertyValue('--wave-22')).toBe('0.000');
    expect(new DataView(latest().sent[3] as ArrayBuffer).getInt16(8,true)).toBe(20000);
    act(()=>hook.result.current.cancel());
    expect(meter.style.getPropertyValue('--voice-level')).toBe('0');
    expect(wave.style.getPropertyValue('--wave-23')).toBe('0');
  } finally {clock.mockRestore();}
});
test('release during microphone permission never sends, reports mic_not_ready, and closes a late mic grant',async()=>{
  let grant:(value:unknown)=>void=()=>{};
  permission=new Promise(resolve=>{grant=resolve;});
  const hook=renderHook(()=>useVoiceInput('session-1',target,undefined,'1'));
  act(()=>{void hook.result.current.start();});
  act(()=>hook.result.current.finish());
  expect(hook.result.current.state).toBe('idle');
  expect(hook.result.current.error).toBe('mic_not_ready');
  await act(async()=>grant(stream));
  expect(api.asrTicket).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalled();
});
test('switching session during recording cancels rather than finishes',async()=>{
  const hook=await ready();
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640)}));
  hook.rerender({scope:'session-2'});
  await waitFor(()=>expect(hook.result.current.state).toBe('idle'));
  expect(latest().sent.some(frame=> typeof frame==='string' && JSON.parse(frame).type==='finish')).toBe(false);
  expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({type:'cancel',turnId:'turn'});
  expect(stop).toHaveBeenCalled();
});
test('lost finish acknowledgement queries receipt; never replays audio or sends',async()=>{
  const accepted=vi.fn();
  const hook=await ready(accepted);
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640)}));
  act(()=>hook.result.current.finish());
  act(()=>node().emit({type:'flushed'}));
  const start=JSON.parse(latest().sent[0] as string);
  api.asrStatus.mockResolvedValueOnce(ok({status:'accepted',sessionId:'session-1',clientRequestId:start.clientRequestId}));
  await act(async()=>latest().close());
  expect(api.asrStatus).toHaveBeenCalledExactlyOnceWith(start.clientRequestId);
  expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1');
  expect(latest().sent).toHaveLength(3);
});
test.each([44100,48000])('production worklet resamples %iHz with contiguous 640-sample frames and flushes short tail', rate=>{
  let Processor: new()=>{port:{onmessage:(event:{data:string})=>void};process:(input:Float32Array[][])=>boolean};
  const frames:Int16Array[]=[];
  const events:string[]=[];
  class Worklet {
    port={onmessage:()=>{},postMessage:(message:{type:string;samples?:Int16Array})=>{
      events.push(message.type);
      if(message.samples)frames.push(message.samples);
    }};
  }
  vm.runInNewContext(fs.readFileSync('public/asr-pcm-worklet.js','utf8'),{
    AudioWorkletProcessor:Worklet,
    sampleRate:rate,
    registerProcessor:(_:string,ctor:typeof Processor)=>{Processor=ctor;},
  });
  const processor=new Processor!();
  const samples=Math.round(rate*0.113);
  for(let start=0;start<samples;start+=128){
    const chunk=Float32Array.from({length:Math.min(128,samples-start)},(_,i)=>Math.sin(2*Math.PI*500*(start+i)/rate)*0.5);
    processor.process([[chunk]]);
  }
  processor.port.onmessage({data:'flush'});
  expect(frames.slice(0,-1).every(frame=>frame.length===640)).toBe(true);
  expect(frames.at(-1)!.length).toBeLessThan(640);
  expect(Math.abs(frames.reduce((n,frame)=>n+frame.length,0)-samples*16000/rate)).toBeLessThan(2);
  expect(events.at(-1)).toBe('flushed');
});

test('full hook module reload after finish restores only receipt metadata and queries history',async()=>{
  const original = await ready();
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640)}));
  act(()=>latest().deliver({type:'partial',turnId:'turn',segment:0,revision:1,text:'private spoken words'}));
  act(()=>original.result.current.finish());
  act(()=>node().emit({type:'flushed'}));
  const {clientRequestId}=JSON.parse(latest().sent[0] as string);
  const key=Array.from({length:localStorage.length},(_,i)=>localStorage.key(i)).find(key=>key?.startsWith('cloudcli.voiceReceipt.v1:'))!;
  const stored=localStorage.getItem(key)!;
  expect(JSON.parse(stored)).toMatchObject({account:'1',sessionId:'session-1',clientRequestId});
  expect(stored).not.toContain('private spoken words');
  expect(Object.keys(JSON.parse(stored)).sort()).toEqual(['account','clientRequestId','expiresAt','sessionId']);
  original.unmount();
  const socketCount=sockets.length;
  vi.resetModules();
  const {useVoiceInput: freshHook}=await import('@/modules/chat/hooks/useVoiceInput');
  const accepted=vi.fn();
  api.asrStatus.mockResolvedValueOnce(ok({status:'accepted',sessionId:'session-1',clientRequestId}));
  const restored=renderHook(()=>freshHook('session-1',target,accepted,'1'));
  await waitFor(()=>expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1'));
  expect(sockets.length).toBe(socketCount);
  expect(restored.result.current.text).toBe('');
  expect(localStorage.getItem(key)).toBeNull();
});

test('a different account and expired receipt never query the previous request, even after module reload', async()=>{
  const {rememberVoiceReceipt}=await import('@/shared/voiceReceipts');
  const id=`${Date.now()}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`;
  rememberVoiceReceipt('1','session-1',id);
  vi.resetModules();
  const {useVoiceInput:freshHook}=await import('@/modules/chat/hooks/useVoiceInput');
  const changed=renderHook(()=>freshHook('session-1',target,undefined,'2'));
  await act(async()=>Promise.resolve());
  expect(api.asrStatus).not.toHaveBeenCalled();
  expect(changed.result.current.state).toBe('idle');
  changed.unmount();
  rememberVoiceReceipt('1','session-1',id);
  const key=`cloudcli.voiceReceipt.v1:${id}`;
  localStorage.setItem(key,JSON.stringify({...JSON.parse(localStorage.getItem(key)!),expiresAt:Date.now()-1}));
  const expired=renderHook(()=>freshHook('session-1',target,undefined,'1'));
  await act(async()=>Promise.resolve());
  expect(api.asrStatus).not.toHaveBeenCalled();
  expect(expired.result.current.state).toBe('idle');
  expect(localStorage.getItem(key)).toBeNull();
});

test.each(['permission','ticket'])('setup timeout releases even late audio during %s', async phase => {
  vi.useFakeTimers();
  try {
    let resolve!: (value: typeof stream) => void;
    if (phase === 'permission') permission = new Promise(done => {resolve = done;});
    else api.asrTicket.mockImplementationOnce(() => new Promise(() => {}));
    const hook = renderHook(() => useVoiceInput('session-1',target,vi.fn(),'1'));
    await act(async () => { void hook.result.current.start(); });
    // During ticket fetch, local capture is already active; feed a PCM frame so stall detection does not preempt connect_timeout.
    if (phase === 'ticket') {
      await act(async () => { await Promise.resolve(); });
      act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(12) }));
    }
    await act(async () => vi.advanceTimersByTimeAsync(15001).then(() => undefined));
    expect(hook.result.current.error).toBe('connect_timeout');
    if (phase === 'permission') await act(async () => resolve(stream));
    expect(stop).toHaveBeenCalled();
    expect(hook.result.current.state).toBe('idle');
    hook.unmount();
  } finally { vi.useRealTimers(); }
});

test('dismiss a confirmed unknown result without replay and allow a new recording', async () => {
  const hook = await ready();
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640)}));
  act(()=>hook.result.current.finish());
  act(()=>node().emit({type:'flushed'}));
  const before = sockets.length;
  const {clientRequestId} = JSON.parse(latest().sent[0] as string);
  act(()=>latest().deliver({type:'receipt',turnId:'turn',clientRequestId,sessionId:'session-1',status:'uncertain'}));
  expect(hook.result.current.error).toBe('uncertain');
  act(()=>hook.result.current.dismiss());
  expect(sockets.length).toBe(before);
  await act(async()=>hook.result.current.start());
  expect(sockets.length).toBe(before+1);
  act(()=>hook.result.current.cancel());
});

test('closing during an outstanding receipt query cannot discard a late acceptance', async () => {
  const accepted = vi.fn();
  const hook = await ready(accepted);
  act(()=>node().emit({type:'pcm',samples:new Int16Array(640)}));
  act(()=>hook.result.current.finish());
  act(()=>node().emit({type:'flushed'}));
  const {clientRequestId} = JSON.parse(latest().sent[0] as string);
  let resolve!: (response: Response) => void;
  api.asrStatus.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
  await act(async()=>latest().close());
  act(()=>hook.result.current.dismiss());
  await act(async()=>resolve(ok({status:'accepted',sessionId:'session-1',clientRequestId})));
  expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1');
});

test('starts local capture immediately on mic grant, stays connecting until first non-zero PCM frame, and drains pre-buffered frames in order once ready', async () => {
  let resolveTicket!: (response: Response) => void;
  api.asrTicket.mockImplementationOnce(() => new Promise(done => { resolveTicket = done; }));
  const accepted = vi.fn();
  const hook = renderHook(() => useVoiceInput('session-1', target, accepted, '1'));
  await act(async () => { void hook.result.current.start(); await Promise.resolve(); });
  // Still connecting before the worklet delivers a non-zero audio frame (leading digital silence must not flip UI to recording).
  expect(hook.result.current.state).toBe('connecting');
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640) }));
  expect(hook.result.current.state).toBe('connecting');
  // First non-zero PCM frame transitions to recording and is preserved in preBuffer.
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(111) }));
  expect(hook.result.current.state).toBe('recording');
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(222) }));
  await act(async () => { resolveTicket(ok({ ticket: 'single-use' })); await Promise.resolve(); });
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  act(() => latest().open());
  await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-pre', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
  // Frames 0 (leading zero), 1 (111), and 2 (222) must be drained in order right after start message.
  const firstFrame = new DataView(latest().sent[2] as ArrayBuffer);
  const secondFrame = new DataView(latest().sent[3] as ArrayBuffer);
  expect([firstFrame.getUint32(4, true), firstFrame.getInt16(8, true)]).toEqual([1, 111]);
  expect([secondFrame.getUint32(4, true), secondFrame.getInt16(8, true)]).toEqual([2, 222]);
  act(() => hook.result.current.cancel());
});

test('reuses AudioContext and loaded worklet across consecutive turns without suspending', async () => {
  const hook = await ready();
  act(() => hook.result.current.cancel());
  expect(FakeContext.instances).toHaveLength(1);
  expect(FakeContext.instances[0].suspend).not.toHaveBeenCalled();
  expect(FakeContext.instances[0].close).not.toHaveBeenCalled();
  await act(async () => hook.result.current.start());
  expect(FakeContext.instances).toHaveLength(1);
  expect(FakeContext.instances[0].audioWorklet.addModule).toHaveBeenCalledTimes(1);
  act(() => hook.result.current.cancel());
  hook.unmount();
  expect(FakeContext.instances[0].close).toHaveBeenCalledTimes(1);
});

test.each(['empty', 'flush_timeout'])('rebuilds capture after a reused context produces no PCM (%s)', async error => {
  const accepted = vi.fn();
  const hook = await ready(accepted);
  const context = FakeContext.instances[0];
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(50) }));
  act(() => hook.result.current.finish());
  act(() => node().emit({ type: 'flushed' }));
  const firstRequest = JSON.parse(latest().sent[0] as string).clientRequestId;
  act(() => latest().deliver({ type: 'receipt', clientRequestId: firstRequest, sessionId: 'session-1', status: 'accepted' }));
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(context.close).not.toHaveBeenCalled();

  await act(async () => hook.result.current.start());
  expect(FakeContext.instances).toHaveLength(1);
  act(() => latest().open());
  act(() => latest().deliver({ type: 'ready', turnId: 'turn-empty', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
  vi.useFakeTimers();
  try {
    act(() => hook.result.current.finish());
    if (error === 'empty') act(() => node().emit({ type: 'flushed' }));
    else await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
  } finally {
    vi.useRealTimers();
  }
  expect(hook.result.current.error).toBe(error);
  const messages = latest().sent.map(item => JSON.parse(item as string));
  expect(messages.some(message => message.type === 'finish')).toBe(false);
  expect(messages.some(message => message.type === 'cancel')).toBe(error === 'flush_timeout');
  expect(context.close).toHaveBeenCalledTimes(1);

  await act(async () => hook.result.current.start());
  expect(FakeContext.instances).toHaveLength(2);
  expect(FakeContext.instances[1].audioWorklet.addModule).toHaveBeenCalledTimes(1);
  act(() => latest().open());
  act(() => latest().deliver({ type: 'ready', turnId: 'turn-retry', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(50) }));
  act(() => hook.result.current.finish());
  act(() => node().emit({ type: 'flushed' }));
  expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({ type: 'finish', turnId: 'turn-retry', lastSeq: 0 });
  const retryRequest = JSON.parse(latest().sent[0] as string).clientRequestId;
  act(() => latest().deliver({ type: 'receipt', clientRequestId: retryRequest, sessionId: 'session-1', status: 'accepted' }));
  expect(accepted).toHaveBeenCalledTimes(2);
  expect(hook.result.current.error).toBeNull();
});

test('finish cancels when worklet flush stalls after sending audio frames', async () => {
  vi.useFakeTimers();
  try {
    const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-flush', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    act(() => latest().deliver({ type: 'partial', turnId: 'turn-flush', segment: 0, revision: 1, text: 'keep this subtitle' }));
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(50) }));
    act(() => hook.result.current.finish());
    await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
    expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({ type: 'cancel', turnId: 'turn-flush' });
    expect(hook.result.current.error).toBe('flush_timeout');
    expect(hook.result.current.text).toBe('keep this subtitle');
    hook.unmount();
  } finally { vi.useRealTimers(); }
});

test('draining >64KB of pre-buffered frames on ready succeeds and records privacy-safe diagnostics', async () => {
  let resolveTicket!: (response: Response) => void;
  api.asrTicket.mockImplementationOnce(() => new Promise(done => { resolveTicket = done; }));
  const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
  await act(async () => { void hook.result.current.start(); await Promise.resolve(); });
  // 60 frames * 1288B = 77,280B (> old 64KB limit).
  for (let i = 0; i < 60; i++) {
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(i + 1) }));
  }
  expect(hook.result.current.state).toBe('recording');
  await act(async () => { resolveTicket(ok({ ticket: 'single-use' })); await Promise.resolve(); });
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  const sock = latest();
  // Simulate browser accumulating bufferedAmount synchronously during burst sends.
  const origSend = sock.send.bind(sock);
  sock.send = (data: unknown) => {
    if (data instanceof ArrayBuffer) sock.bufferedAmount += data.byteLength;
    origSend(data);
  };
  act(() => sock.open());
  await act(async () => sock.deliver({ type: 'ready', turnId: 'turn-burst', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
  expect(hook.result.current.error).toBeNull();
  expect(sock.sent).toHaveLength(61); // 1 start + 60 frames
  const events = readVoiceDiagnostics().map(e => e.event);
  expect(events).toEqual(expect.arrayContaining(['start', 'mic_ready', 'ws_ready', 'drain_done']));
  act(() => hook.result.current.cancel());
});

test('delays uncertain receipt check while socket.bufferedAmount is actively draining, but checks if stalled', async () => {
  vi.useFakeTimers();
  try {
    const accepted = vi.fn();
    const hook = renderHook(() => useVoiceInput('session-1', target, accepted, '1'));
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-slow', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(7) }));
    const sock = latest();
    sock.bufferedAmount = 100_000;
    act(() => hook.result.current.finish());
    act(() => node().emit({ type: 'flushed' }));
    // Drain steadily over 12s (> 8s RECEIPT_TIMEOUT_MS): must stay finalizing, not uncertain.
    for (let step = 1; step <= 6; step++) {
      sock.bufferedAmount = Math.max(0, 100_000 - step * 15_000);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(hook.result.current.state).toBe('finalizing');
      expect(api.asrStatus).not.toHaveBeenCalled();
    }
    // Now stall bufferedAmount at 10_000 for 8s: must trigger receipt check.
    api.asrStatus.mockResolvedValueOnce(ok({ status: 'accepted', sessionId: 'session-1', clientRequestId: JSON.parse(sock.sent[0] as string).clientRequestId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(api.asrStatus).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1');
    hook.unmount();
  } finally { vi.useRealTimers(); }
});

test('forwards options.attachments on start without leaking attachmentIds and passes attachmentIds to onAccepted', async () => {
  const accepted = vi.fn();
  const targetWithAttachments = async () => ({
    sessionId: 'session-1',
    options: { model: 'test', attachments: [{ path: 'a.png', name: 'a.png', mimeType: 'image/png' }] },
    attachmentIds: ['att-1'],
  });
  const hook = renderHook(() => useVoiceInput('session-1', targetWithAttachments, accepted, '1'));
  await act(async () => hook.result.current.start());
  act(() => latest().open());
  const startMsg = JSON.parse(latest().sent[0] as string);
  expect(startMsg.attachmentIds).toBeUndefined();
  expect(startMsg.options.attachments).toEqual([{ path: 'a.png', name: 'a.png', mimeType: 'image/png' }]);
  await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-att', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(9) }));
  act(() => hook.result.current.finish());
  act(() => node().emit({ type: 'flushed' }));
  act(() => latest().deliver({ type: 'receipt', turnId: 'turn-att', clientRequestId: startMsg.clientRequestId, sessionId: 'session-1', status: 'accepted' }));
  await waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1', ['att-1']));
});

test('does not create or cache AudioContext when the first start is cancelled during mic permission', async () => {
  let grantFirst!: (value: unknown) => void;
  permission = new Promise(resolve => { grantFirst = resolve; });
  const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
  act(() => { void hook.result.current.start(); });
  // Cancel while mic permission is still pending (e.g., iOS permission prompt).
  act(() => hook.result.current.cancel());
  expect(FakeContext.instances).toHaveLength(0);
  await act(async () => grantFirst(stream));
  // Next start creates a clean AudioContext after mic grant.
  permission = Promise.resolve(stream);
  await act(async () => { await hook.result.current.start(); });
  expect(FakeContext.instances).toHaveLength(1);
  expect(hook.result.current.state).toBe('connecting');
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(5) }));
  expect(hook.result.current.state).toBe('recording');
  act(() => hook.result.current.cancel());
  hook.unmount();
});

test('closes shared AudioContext on background visibilitychange and pagehide', async () => {
  const hook = await ready();
  act(() => hook.result.current.cancel());
  expect(FakeContext.instances).toHaveLength(1);
  expect(FakeContext.instances[0].close).not.toHaveBeenCalled();

  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  try {
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  } finally {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  }
  expect(FakeContext.instances[0].close).toHaveBeenCalledTimes(1);

  // Next recording creates a fresh AudioContext; pagehide also closes it.
  await act(async () => hook.result.current.start());
  expect(FakeContext.instances).toHaveLength(2);
  act(() => hook.result.current.cancel());
  expect(FakeContext.instances[1].close).not.toHaveBeenCalled();
  act(() => { window.dispatchEvent(new Event('pagehide')); });
  expect(FakeContext.instances[1].close).toHaveBeenCalledTimes(1);
  hook.unmount();
});

test('does not keep a shared AudioContext alive across turns on iOS devices', async () => {
  const originalUa = navigator.userAgent;
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  });
  try {
    const hook = await ready();
    act(() => hook.result.current.cancel());
    expect(FakeContext.instances).toHaveLength(1);
    expect(FakeContext.instances[0].close).toHaveBeenCalledTimes(1);

    await act(async () => hook.result.current.start());
    expect(FakeContext.instances).toHaveLength(2);
    expect(FakeContext.instances[1].audioWorklet.addModule).toHaveBeenCalledTimes(1);
    act(() => hook.result.current.cancel());
    expect(FakeContext.instances[1].close).toHaveBeenCalledTimes(1);
    hook.unmount();
  } finally {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUa });
  }
});

test('fails fast with capture_stalled when zero PCM arrives within 2s and records worklet start diagnostics', async () => {
  vi.useFakeTimers();
  try {
    const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-stalled', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    // Case 1: worklet never invoked process().
    await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
    expect(hook.result.current.state).toBe('idle');
    expect(hook.result.current.error).toBe('capture_stalled');
    expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({ type: 'cancel', turnId: 'turn-stalled' });
    expect(FakeContext.instances[0].close).toHaveBeenCalledTimes(1);
    const stalledEvents = readVoiceDiagnostics().filter(e => e.event === 'capture_stalled');
    expect(stalledEvents).toHaveLength(1);
    expect(stalledEvents[0]).toMatchObject({ processStarted: false });
    expect(readVoiceDiagnostics().filter(e => e.event === 'fail')).toHaveLength(0);

    // Case 2: worklet ran process() but received empty input channels.
    clearVoiceDiagnostics();
    await act(async () => { await hook.result.current.start(); });
    act(() => node().emit({ type: 'process_started', emptyInput: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
    expect(hook.result.current.error).toBe('capture_stalled');
    expect(readVoiceDiagnostics().find(e => e.event === 'capture_stalled')).toMatchObject({
      processStarted: true,
      emptyInput: true,
    });
    hook.unmount();
  } finally {
    vi.useRealTimers();
  }
});

test('receiving PCM within 2s cancels capture_stalled detection', async () => {
  vi.useFakeTimers();
  try {
    const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-ok', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(42) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(hook.result.current.state).toBe('recording');
    expect(hook.result.current.error).toBeNull();
    act(() => hook.result.current.cancel());
    hook.unmount();
  } finally {
    vi.useRealTimers();
  }
});

test('closes shared AudioContext on audio_idle zero-frame receipt and never logs spurious fail:connection on teardown', async () => {
  const accepted = vi.fn();
  const hook = await ready(accepted);
  const firstCtx = FakeContext.instances[0];
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(50) }));
  act(() => hook.result.current.finish());
  act(() => node().emit({ type: 'flushed', processCalls: 12, emptyInputCalls: 0 }));
  const firstReq = JSON.parse(latest().sent[0] as string).clientRequestId;
  act(() => latest().deliver({ type: 'receipt', clientRequestId: firstReq, sessionId: 'session-1', status: 'accepted' }));
  expect(accepted).toHaveBeenCalledTimes(1);
  // Closing the socket during dispose must not record a spurious fail:connection event.
  expect(readVoiceDiagnostics().filter(e => e.event === 'fail')).toHaveLength(0);
  expect(readVoiceDiagnostics().find(e => e.event === 'flush_done')).toMatchObject({
    processCalls: 12,
    emptyInputCalls: 0,
  });

  // Server audio_idle on a zero-frame turn must discard the cached context.
  clearVoiceDiagnostics();
  await act(async () => hook.result.current.start());
  expect(FakeContext.instances).toHaveLength(1);
  act(() => latest().open());
  act(() => latest().deliver({ type: 'ready', turnId: 'turn-idle', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
  const idleReq = JSON.parse(latest().sent[0] as string).clientRequestId;
  act(() => latest().deliver({ type: 'receipt', clientRequestId: idleReq, sessionId: 'session-1', status: 'failed', code: 'audio_idle' }));
  expect(hook.result.current.error).toBe('audio_idle');
  expect(firstCtx.close).toHaveBeenCalledTimes(1);
  expect(readVoiceDiagnostics().filter(e => e.event === 'fail')).toHaveLength(0);
  hook.unmount();
});

test('production worklet reports process_started and process/emptyInput counts on flush', () => {
  let Processor: new () => {
    port: { onmessage: (event: { data: string }) => void; postMessage: (message: Record<string, unknown>) => void };
    process: (input: Float32Array[][]) => boolean;
  };
  const posted: Array<Record<string, unknown>> = [];
  class Worklet {
    port = {
      onmessage: () => {},
      postMessage: (message: Record<string, unknown>) => { posted.push(message); },
    };
  }
  vm.runInNewContext(fs.readFileSync('public/asr-pcm-worklet.js', 'utf8'), {
    AudioWorkletProcessor: Worklet,
    sampleRate: 48000,
    registerProcessor: (_: string, ctor: typeof Processor) => { Processor = ctor; },
  });
  const processor = new Processor!();
  processor.process([[]]);
  processor.process([[new Float32Array(0)]]);
  processor.process([]);
  processor.port.onmessage({ data: 'flush' });
  expect(posted).toEqual([
    { type: 'process_started', emptyInput: true },
    { type: 'flushed', processCalls: 3, emptyInputCalls: 3, nonZeroSamples: 0 },
  ]);

  const nonEmptyPosted: Array<Record<string, unknown>> = [];
  const processor2 = new Processor!();
  processor2.port.postMessage = (message: Record<string, unknown>) => { nonEmptyPosted.push(message); };
  processor2.process([[new Float32Array(128).fill(0.1)]]);
  processor2.port.onmessage({ data: 'flush' });
  expect(nonEmptyPosted[0]).toEqual({ type: 'process_started', emptyInput: false });
  expect(nonEmptyPosted.at(-1)).toEqual({ type: 'flushed', processCalls: 1, emptyInputCalls: 0, nonZeroSamples: 128 });
});

test('ready arriving after finish keeps the flush deadline and late confirmation cannot submit', async () => {
  vi.useFakeTimers();
  try {
    let resolveTicket!: (response: Response) => void;
    api.asrTicket.mockImplementationOnce(() => new Promise(done => { resolveTicket = done; }));
    const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
    await act(async () => { void hook.result.current.start(); await Promise.resolve(); });
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(42) }));
    expect(hook.result.current.state).toBe('recording');
    // User releases before WS ready arrives; finish arms the flush deadline.
    act(() => hook.result.current.finish());
    expect(hook.result.current.state).toBe('finalizing');
    // Ticket and WS ready arrive before worklet emits 'flushed'.
    await act(async () => { resolveTicket(ok({ ticket: 'single-use' })); await Promise.resolve(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-race', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    // Server readiness must not replace the earlier flush deadline.
    await act(async () => { await vi.advanceTimersByTimeAsync(2001); });
    const finishes = latest().sent.filter(item => typeof item === 'string' && JSON.parse(item).type === 'finish');
    expect(finishes).toHaveLength(0);
    expect(hook.result.current.error).toBe('flush_timeout');
    // A late confirmation cannot send the cancelled turn.
    act(() => node().emit({ type: 'flushed' }));
    const finishesAfter = latest().sent.filter(item => typeof item === 'string' && JSON.parse(item).type === 'finish');
    expect(finishesAfter).toHaveLength(0);
    hook.unmount();
  } finally { vi.useRealTimers(); }
});

test('desktop window blur while visible keeps recording alive; visibility hide and track end preserve recoverable subtitles', async () => {
  // 1. Desktop window blur while document remains visible (e.g., clicking IDE/DevTools) must NOT kill capture.
  let hook = await ready();
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(12) }));
  act(() => latest().deliver({ type: 'partial', turnId: 'turn', segment: 0, revision: 1, text: '你好世界' }));
  act(() => { window.dispatchEvent(new Event('blur')); });
  expect(hook.result.current.state).toBe('recording');
  expect(hook.result.current.error).toBeNull();
  expect(hook.result.current.text).toBe('你好世界');
  act(() => hook.result.current.cancel());
  hook.unmount();

  // 2. Unexpected visibility hide preserves subtitles with interrupted error.
  hook = await ready();
  act(() => latest().deliver({ type: 'partial', turnId: 'turn', segment: 0, revision: 1, text: '切到后台了' }));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  try {
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  } finally {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  }
  expect(hook.result.current.state).toBe('idle');
  expect(hook.result.current.error).toBe('interrupted');
  expect(hook.result.current.text).toBe('切到后台了');
  hook.unmount();

  // 3. Device track end preserves subtitles with microphone error.
  const track = { stop, onended: null as null | (() => void), onmute: null as null | (() => void) };
  permission = Promise.resolve({ getTracks: () => [track] });
  hook = await ready();
  act(() => latest().deliver({ type: 'partial', turnId: 'turn', segment: 0, revision: 1, text: '耳机断开了' }));
  act(() => { track.onended?.(); });
  expect(hook.result.current.state).toBe('idle');
  expect(hook.result.current.error).toBe('microphone');
  expect(hook.result.current.text).toBe('耳机断开了');
  hook.unmount();

  // 4. Explicit user cancel clears subtitles and error.
  permission = Promise.resolve(stream);
  hook = await ready();
  act(() => latest().deliver({ type: 'partial', turnId: 'turn', segment: 0, revision: 1, text: '不要这条' }));
  act(() => hook.result.current.cancel());
  expect(hook.result.current.state).toBe('idle');
  expect(hook.result.current.error).toBeNull();
  expect(hook.result.current.text).toBe('');
  hook.unmount();
});

test('uncertain receipt blocks auto-resend until dismissed or expired, clears immediately on explicit dismiss or 404, and extends polling while finalizing', async () => {
  vi.useFakeTimers();
  try {
    const accepted = vi.fn();
    const hook = renderHook(() => useVoiceInput('session-1', target, accepted, '1'));
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-unconfirmed', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    act(() => latest().deliver({ type: 'partial', turnId: 'turn-unconfirmed', segment: 0, revision: 1, text: '未确认字幕不能当草稿' }));
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(5) }));
    act(() => hook.result.current.finish());
    act(() => node().emit({ type: 'flushed' }));
    const { clientRequestId } = JSON.parse(latest().sent[0] as string);
    const receiptKey = `cloudcli.voiceReceipt.v1:${clientRequestId}`;
    const beforeSockets = sockets.length;

    // All 10 status polls fail (network error): stays uncertain without auto-resending.
    api.asrStatus.mockRejectedValue(new Error('offline'));
    await act(async () => { latest().close(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(hook.result.current.state).toBe('uncertain');
    expect(hook.result.current.error).toBe('uncertain');
    expect(localStorage.getItem(receiptKey)).not.toBeNull();

    // 1. Explicit dismiss after polling exhausts clears the receipt so the user is NOT locked out for 10 minutes.
    act(() => hook.result.current.dismiss());
    expect(hook.result.current.state).toBe('idle');
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.text).toBe('');
    expect(accepted).not.toHaveBeenCalled();
    expect(localStorage.getItem(receiptKey)).toBeNull();

    // 2. Immediately starting a new recording succeeds without replaying the old turn.
    await act(async () => { await hook.result.current.start(); });
    expect(hook.result.current.state).toBe('connecting');
    expect(sockets.length).toBe(beforeSockets + 1);
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-404', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(7) }));
    expect(hook.result.current.state).toBe('recording');
    act(() => hook.result.current.finish());
    act(() => node().emit({ type: 'flushed' }));
    const secondReqId = JSON.parse(latest().sent[0] as string).clientRequestId;
    const secondKey = `cloudcli.voiceReceipt.v1:${secondReqId}`;

    // 3. A 404 status response immediately forgets the missing receipt without 9 redundant retries.
    api.asrStatus.mockReset();
    api.asrStatus.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await act(async () => { latest().close(); });
    expect(api.asrStatus).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state).toBe('uncertain');
    expect(hook.result.current.error).toBe('uncertain');
    expect(localStorage.getItem(secondKey)).toBeNull();
    // Even without clicking dismiss, start() recovers once the stored receipt is gone/expired.
    await act(async () => { await hook.result.current.start(); });
    expect(hook.result.current.state).toBe('connecting');

    // 4. Server returning finalizing/submitting extends status polling beyond 10 attempts until accepted.
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-slow-fin', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(9) }));
    act(() => hook.result.current.finish());
    act(() => node().emit({ type: 'flushed' }));
    const thirdReqId = JSON.parse(latest().sent[0] as string).clientRequestId;
    api.asrStatus.mockReset();
    for (let i = 0; i < 12; i++) {
      api.asrStatus.mockResolvedValueOnce(ok({ status: 'submitting', sessionId: 'session-1', clientRequestId: thirdReqId }));
    }
    api.asrStatus.mockResolvedValueOnce(ok({ status: 'accepted', sessionId: 'session-1', clientRequestId: thirdReqId }));
    await act(async () => { latest().close(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(accepted).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(hook.result.current.state).toBe('idle');
    hook.unmount();
  } finally { vi.useRealTimers(); }
});

test('joins Chinese segments without extra spaces while preserving spaces between English segments and splitting finalText/partialText', async () => {
  const hook = await ready();
  act(() => latest().deliver({ type: 'segmentFinal', turnId: 'turn', segment: 0, revision: 1, text: '你好。' }));
  act(() => latest().deliver({ type: 'partial', turnId: 'turn', segment: 1, revision: 1, text: '今天天气' }));
  expect(hook.result.current.finalText).toBe('你好。');
  expect(hook.result.current.partialText).toBe('今天天气');
  act(() => latest().deliver({ type: 'segmentFinal', turnId: 'turn', segment: 1, revision: 2, text: '今天天气不错' }));
  expect(hook.result.current.text).toBe('你好。今天天气不错');
  expect(hook.result.current.finalText).toBe('你好。今天天气不错');
  expect(hook.result.current.partialText).toBe('');
  act(() => latest().deliver({ type: 'segmentFinal', turnId: 'turn', segment: 2, revision: 1, text: 'hello' }));
  act(() => latest().deliver({ type: 'partial', turnId: 'turn', segment: 3, revision: 1, text: 'world' }));
  expect(hook.result.current.text).toBe('你好。今天天气不错hello world');
  expect(hook.result.current.finalText).toBe('你好。今天天气不错hello');
  expect(hook.result.current.partialText).toBe(' world');
  act(() => hook.result.current.cancel());
  hook.unmount();
});

test('consecutive recordings reuse AudioContext and record first-frame and tail-finish diagnostics', async () => {
  const accepted = vi.fn();
  const hook = renderHook(() => useVoiceInput('session-1', target, accepted, '1'));

  for (let round = 1; round <= 2; round++) {
    await act(async () => { await hook.result.current.start(); });
    expect(hook.result.current.state).toBe('connecting');
    // First non-zero PCM frame before WS ready switches to recording and enters preBuffer.
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(round * 10) }));
    expect(hook.result.current.state).toBe('recording');
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: `turn-${round}`, codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(320).fill(round * 20) }));
    act(() => hook.result.current.finish());
    act(() => node().emit({ type: 'flushed' }));
    const { clientRequestId } = JSON.parse(latest().sent[0] as string);
    expect(JSON.parse(latest().sent.at(-1) as string)).toEqual({ type: 'finish', turnId: `turn-${round}`, lastSeq: 1 });
    act(() => latest().deliver({ type: 'receipt', turnId: `turn-${round}`, clientRequestId, sessionId: 'session-1', status: 'accepted' }));
    await waitFor(() => expect(accepted).toHaveBeenCalledTimes(round));
    expect(hook.result.current.state).toBe('idle');
    expect(hook.result.current.error).toBeNull();
  }

  // Context and worklet were reused across both consecutive recordings.
  expect(FakeContext.instances).toHaveLength(1);
  expect(FakeContext.instances[0].audioWorklet.addModule).toHaveBeenCalledTimes(1);
  const events = readVoiceDiagnostics().map(entry => entry.event);
  expect(events.filter(e => e === 'mic_ready')).toHaveLength(2);
  expect(events.filter(e => e === 'drain_done')).toHaveLength(2);
  expect(events.filter(e => e === 'finish_sent')).toHaveLength(2);
  expect(events.filter(e => e === 'receipt')).toHaveLength(2);
  hook.unmount();
});

test('closes uncached AudioContext on failed resume without leaking instances and normalizes raw browser DOMExceptions', async () => {
  // 1. First uncached context stays suspended on resume -> closed cleanly before recreating second context.
  let created = 0;
  class StuckFirstContext extends FakeContext {
    constructor() {
      super();
      created++;
      this.state = 'suspended';
      if (created === 1) {
        this.resume = vi.fn(async () => { /* stays suspended */ });
      }
    }
  }
  vi.stubGlobal('AudioContext', StuckFirstContext);
  const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
  await act(async () => { await hook.result.current.start(); });
  expect(FakeContext.instances).toHaveLength(2);
  expect(FakeContext.instances[0].close).toHaveBeenCalledTimes(1);
  expect(hook.result.current.state).toBe('connecting');
  act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(7) }));
  expect(hook.result.current.state).toBe('recording');
  act(() => hook.result.current.cancel());

  // 2. Hardware AudioContext limit error during audio phase maps to audio_context_failed (never raw English message).
  closeSharedAndStub(() => {
    throw new DOMException("Failed to construct 'AudioContext': The number of hardware contexts provided (6) is greater than or equal to the maximum bound (6).", 'NotSupportedError');
  });
  function closeSharedAndStub(factory: () => never) {
    FakeContext.instances[1]?.close();
    vi.stubGlobal('AudioContext', class {
      constructor() { factory(); }
    });
  }
  await act(async () => { await hook.result.current.start(); });
  expect(hook.result.current.state).toBe('idle');
  expect(hook.result.current.error).toBe('audio_context_failed');

  // 3. NotAllowedError thrown by AudioContext.resume() after mic grant maps to audio_context_failed, NOT denied.
  vi.stubGlobal('AudioContext', class extends FakeContext {
    constructor() {
      super();
      this.state = 'suspended';
      this.resume = vi.fn(async () => { throw new DOMException('The AudioContext was not allowed to start.', 'NotAllowedError'); });
    }
  });
  await act(async () => { await hook.result.current.start(); });
  expect(hook.result.current.error).toBe('audio_context_failed');

  // 4. getUserMedia NotFoundError maps to microphone_not_found.
  vi.stubGlobal('AudioContext', FakeContext);
  permission = Promise.reject(new DOMException('Requested device not found', 'NotFoundError'));
  permission.catch(() => {});
  await act(async () => { await hook.result.current.start(); });
  expect(hook.result.current.error).toBe('microphone_not_found');
  hook.unmount();
});

test('recovers in-place from 800ms zero-frame stall, 30-frame pure digital silence, and transient AudioContext interruption', async () => {
  vi.useFakeTimers();
  try {
    const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));

    // 1. 0-frame stall at 800ms rebuilds audio graph in-place; speaking at 950ms succeeds without capture_stalled!
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-heal', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    const firstCtx = FakeContext.instances[0];
    await act(async () => { await vi.advanceTimersByTimeAsync(850); });
    expect(firstCtx.close).toHaveBeenCalledTimes(1);
    expect(FakeContext.instances).toHaveLength(2);
    // Still connecting until the rebuilt graph actually delivers real audio.
    expect(hook.result.current.state).toBe('connecting');
    // Rebuilt node emits real PCM before 2s stall deadline.
    act(() => node().emit({ type: 'pcm', samples: new Int16Array(640).fill(33) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(hook.result.current.state).toBe('recording');
    expect(hook.result.current.error).toBeNull();
    expect(readVoiceDiagnostics().some(e => e.event === 'capture_rebuild' && e.code === 'zero_frames')).toBe(true);

    // 2. Transient AudioContext interruption self-resumes within 1s grace window without dropping the turn.
    const activeCtx = FakeContext.instances[1] as FakeContext & { onstatechange?: () => void };
    activeCtx.state = 'interrupted';
    activeCtx.resume.mockRejectedValueOnce(new DOMException('ignored detail', 'NotAllowedError'));
    await act(async () => { activeCtx.onstatechange?.(); });
    expect(readVoiceDiagnostics()).toContainEqual(expect.objectContaining({
      event: 'context_resume_failed', code: 'NotAllowedError',
    }));
    activeCtx.resume = vi.fn(async () => {
      setTimeout(() => {
        activeCtx.state = 'running';
        activeCtx.onstatechange?.();
      }, 200);
    });
    act(() => { activeCtx.onstatechange?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(hook.result.current.state).toBe('recording');
    expect(readVoiceDiagnostics().some(e => e.event === 'context_recovered')).toBe(true);
    act(() => hook.result.current.cancel());

    // 3. 30 consecutive pure-zero PCM frames trigger in-place rebuild; continuing pure-zero to 80 frames fails with capture_stalled.
    clearVoiceDiagnostics();
    await act(async () => { await hook.result.current.start(); });
    act(() => latest().open());
    await act(async () => latest().deliver({ type: 'ready', turnId: 'turn-zero', codec: 'pcm_s16le', rate: 16000, channels: 1 }));
    const countBeforeZero = FakeContext.instances.length;
    for (let i = 0; i < 30; i++) {
      act(() => node().emit({ type: 'pcm', samples: new Int16Array(640) }));
    }
    await act(async () => { await Promise.resolve(); });
    expect(FakeContext.instances.length).toBe(countBeforeZero + 1);
    expect(readVoiceDiagnostics().some(e => e.event === 'capture_rebuild' && e.code === 'silent_frames')).toBe(true);
    for (let i = 0; i < 50; i++) {
      act(() => node().emit({ type: 'pcm', samples: new Int16Array(640) }));
    }
    expect(hook.result.current.state).toBe('idle');
    expect(hook.result.current.error).toBe('capture_stalled');
    hook.unmount();
  } finally {
    vi.useRealTimers();
  }
});

test('cancelling before ready sends clientRequestId cancel and passes replaceClientRequestId on immediate retry', async () => {
  const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
  await act(async () => { await hook.result.current.start(); });
  const firstSocket = latest();
  act(() => firstSocket.open());
  const firstStart = JSON.parse(firstSocket.sent[0] as string);
  expect(firstStart.replaceClientRequestId).toBeUndefined();

  // Cancel before server 'ready' arrives.
  act(() => hook.result.current.cancel());
  expect(JSON.parse(firstSocket.sent[1] as string)).toEqual({
    type: 'cancel',
    clientRequestId: firstStart.clientRequestId,
  });

  // Immediate retry carries replaceClientRequestId so server supersedes the lingering turn instead of returning voice_busy.
  await act(async () => { await hook.result.current.start(); });
  const secondSocket = latest();
  act(() => secondSocket.open());
  const secondStart = JSON.parse(secondSocket.sent[0] as string);
  expect(secondStart.replaceClientRequestId).toBe(firstStart.clientRequestId);
  act(() => hook.result.current.cancel());
  hook.unmount();
});

test('records sanitized getUserMedia failure diagnostics, permission probe, and retry trigger', async () => {
  const originalPermissions = Object.getOwnPropertyDescriptor(navigator, 'permissions');
  const originalUserActivation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
  try {
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: { isActive: false, hasBeenActive: true },
    });
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: 'granted' })) },
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => permission,
        enumerateDevices: vi.fn(async () => [
          { kind: 'audioinput' },
          { kind: 'audiooutput' },
        ]),
      },
    });

    permission = Promise.reject(new DOMException('Denied at https://example.com/secret?token=123 in current context', 'NotAllowedError'));
    permission.catch(() => {});

    const hook = renderHook(() => useVoiceInput('session-1', target, vi.fn(), '1'));
    await act(async () => { await hook.result.current.start('touchstart'); });

    expect(hook.result.current.state).toBe('idle');
    expect(hook.result.current.error).toBe('denied');
    expect(readVoiceDiagnostics()).toContainEqual(expect.objectContaining({
      event: 'start',
      trigger: 'touchstart',
      userActivation: 'been_active',
      visibilityState: 'visible',
    }));
    expect(readVoiceDiagnostics()).toContainEqual(expect.objectContaining({
      event: 'fail',
      code: 'denied',
      phase: 'gum',
      trigger: 'touchstart',
      errorName: 'NotAllowedError',
      errorMessage: 'Denied at <url> in current context',
      userActivation: 'been_active',
    }));
    await waitFor(() => {
      expect(readVoiceDiagnostics()).toContainEqual(expect.objectContaining({
        event: 'gum_fail_probe',
        trigger: 'touchstart',
        permissionState: 'granted',
        audioInputCount: 1,
      }));
    });

    // Probe gracefully records query_failed when permissions.query rejects, and a native click retry succeeds cleanly.
    clearVoiceDiagnostics();
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: { isActive: true, hasBeenActive: true },
    });
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(async () => { throw new TypeError('unsupported descriptor'); }) },
    });
    permission = Promise.reject(new DOMException('Platform rejected', 'NotAllowedError'));
    permission.catch(() => {});
    await act(async () => { await hook.result.current.start('retry'); });
    await waitFor(() => {
      expect(readVoiceDiagnostics()).toContainEqual(expect.objectContaining({
        event: 'gum_fail_probe',
        trigger: 'retry',
        permissionState: 'query_failed',
        userActivation: 'active',
      }));
    });

    permission = Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream);
    await act(async () => { await hook.result.current.start('retry'); });
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.state).toBe('connecting');
    act(() => hook.result.current.cancel());
    hook.unmount();
  } finally {
    if (originalPermissions) Object.defineProperty(navigator, 'permissions', originalPermissions);
    else delete (navigator as { permissions?: unknown }).permissions;
    if (originalUserActivation) Object.defineProperty(navigator, 'userActivation', originalUserActivation);
    else delete (navigator as { userActivation?: unknown }).userActivation;
  }
});
