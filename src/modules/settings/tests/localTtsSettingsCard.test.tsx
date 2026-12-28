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
 fireEvent.click(await screen.findByRole('button',{name:/Kokoro FP32/}));
 fireEvent.click(await screen.findByRole('option',{name:/Matcha/}));
 expect(fetch.mock.calls.filter(([u])=>u.includes('/model/'))).toHaveLength(0);
 fireEvent.click(await screen.findByRole('button',{name:/download and switch/i}));
 await waitFor(()=>expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50'));
});
