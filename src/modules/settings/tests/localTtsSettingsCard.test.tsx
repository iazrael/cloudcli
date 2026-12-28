import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { initI18n } from '@/modules/i18n';
import VoiceSettingsTab from '@/modules/settings/tabs/VoiceSettingsTab';
await initI18n();
vi.mock('@/modules/settings/tabs/LocalAsrSettingsCard', async importOriginal=>({...await importOriginal<object>(),default:()=>null}));
vi.mock('@/shared/localSpeechPlayer',()=>({voicePlayer:{stop:vi.fn(),unlock:vi.fn(),read:vi.fn()}}));
afterEach(()=>vi.unstubAllGlobals());
it('selection does not mutate model until explicit download and uses server-returned target progress', async()=>{
 const a={modelId:'a',label:'Kokoro FP32',cached:true,downloadBytes:100,sids:[3,24,58,77]};
 const b={modelId:'b',label:'Matcha',cached:false,downloadBytes:80,sids:[0],limitedEnglish:true};
 let status={...a,phase:'ready',catalog:[a,b],bytes:100,total:100};
 const fetch=vi.fn(async(url:string,options?:RequestInit)=>{
 if(url.endsWith('/model/download')){expect(JSON.parse(String(options?.body)).modelId).toBe('b');status={...status,phase:'downloading',pendingModel:b,bytes:40,total:80} as typeof status;}
 return Response.json(status);
 });vi.stubGlobal('fetch',fetch);
 render(<VoiceSettingsTab/>);
 fireEvent.click(await screen.findByRole('button',{name:/Model/}));
 fireEvent.click(await screen.findByRole('option',{name:/Matcha/}));
 expect(fetch.mock.calls.filter(([u])=>u.includes('/model/'))).toHaveLength(0);
 fireEvent.click(await screen.findByRole('button',{name:/download and switch/i}));
 await waitFor(()=>expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50'));
});

it('shows one truthful first-install error and a retry instead of implying an old engine exists',async()=>{
 const a={modelId:'a',label:'Kokoro FP32',cached:false,downloadBytes:100,sids:[3,24,58,77]};
 const fetch=vi.fn(async()=>Response.json({...a,phase:'error',activeReady:false,switchError:true,catalog:[a],bytes:0,total:100}));vi.stubGlobal('fetch',fetch);
 const {unmount}=render(<VoiceSettingsTab/>);
 expect(await screen.findByText('Model unavailable. Retry or import offline.')).toBeTruthy();
 expect(screen.queryByText(/previous model.*use/i)).toBeNull();
 expect(await screen.findByRole('button',{name:/retry/i})).toBeTruthy();
 unmount();
});

it('uses the shared warmup cancel label and preserves the active model visual mark',async()=>{
 const a={modelId:'a',label:'Kokoro FP32',cached:true,downloadBytes:100,sids:[3,24,58,77]};
 const b={modelId:'b',label:'Kokoro INT8',cached:false,downloadBytes:80,sids:[3,24,58,77]};
 let status={...a,phase:'warming',activeReady:true,catalog:[a,b],pendingModel:b,bytes:80,total:80};
 const fetch=vi.fn(async(url:string,options?:RequestInit)=>{
  if(url.endsWith('/model/cancel')){expect(options?.method).toBe('POST');status={...status,phase:'ready',pendingModel:undefined as unknown as typeof b};}
  return Response.json(status);
 });vi.stubGlobal('fetch',fetch);
 const {unmount}=render(<VoiceSettingsTab/>);
 const cancel=await screen.findByRole('button',{name:/cancel warmup/i});
 expect(screen.queryByRole('button',{name:/cancel download/i})).toBeNull();
 expect(screen.getByRole('status').textContent).toContain('Kokoro FP32');
 fireEvent.click(cancel);
 await waitFor(()=>expect(fetch.mock.calls.some(([u])=>u.endsWith('/model/cancel'))).toBe(true));
 unmount();
});

it('auto announcement off does not hide installed model speaker and preview',async()=>{
 const a={modelId:'a',label:'Kokoro FP32',cached:true,downloadBytes:100,sids:[3,24,58,77]};
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({...a,phase:'ready',activeReady:true,catalog:[a],bytes:100,total:100})));
 localStorage.setItem('cloudcli.local-tts.v1',JSON.stringify({auto:false,sid:3}));
 const {unmount}=render(<VoiceSettingsTab/>);
 expect(await screen.findByRole('combobox',{name:/voice/i})).toBeTruthy();
 expect(screen.getByRole('button',{name:/preview/i})).toBeTruthy();
 expect(screen.getByRole('switch',{name:/announce after a task/i}).getAttribute('aria-checked')).toBe('false');
 unmount();
});

it('switch failure preserves the ready model and the same download-and-switch action as ASR',async()=>{
 const a={modelId:'a',label:'Kokoro FP32',cached:true,downloadBytes:100,sids:[3,24,58,77]};
 const b={modelId:'b',label:'Kokoro INT8',cached:false,downloadBytes:80,sids:[3,24,58,77]};
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({...a,phase:'ready',activeReady:true,switchError:true,catalog:[a,b],pendingModel:b,bytes:0,total:80})));
 const {unmount}=render(<VoiceSettingsTab/>);
 expect(await screen.findByRole('button',{name:/download and switch/i})).toBeTruthy();
 expect(screen.queryByRole('button',{name:/^retry$/i})).toBeNull();
 expect(screen.getByRole('status').textContent).toContain('Kokoro FP32');
 unmount();
});

it('does not mark a newly selected model as failed after another model failed',async()=>{
 const a={modelId:'a',label:'Kokoro FP32',cached:false,downloadBytes:100,sids:[3,24,58,77]};
 const b={modelId:'b',label:'Kokoro INT8',cached:false,downloadBytes:80,sids:[3,24,58,77]};
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({...a,phase:'error',activeReady:false,switchError:true,catalog:[a,b],bytes:0,total:100})));
 const {unmount}=render(<VoiceSettingsTab/>);
 expect(await screen.findByRole('button',{name:/^retry$/i})).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:/Model/}));
 fireEvent.click(await screen.findByRole('option',{name:/Kokoro INT8/}));
 expect(screen.queryByRole('button',{name:/^retry$/i})).toBeNull();
 expect(screen.getByRole('button',{name:/download model/i})).toBeTruthy();
 expect(screen.queryByText('Model unavailable. Retry or import offline.')).toBeNull();
 unmount();
});
