import { beforeEach, expect, test, vi } from 'vitest';

import { clearVoiceReceipts, forgetVoiceReceipt, readVoiceReceipt, rememberVoiceReceipt, retainVoiceReceipts } from '@/shared/voiceReceipts';

beforeEach(()=>localStorage.clear());

const id=(suffix:string)=>`${Date.now()}-aaaaaaaa-aaaa-4aaa-aaaa-${suffix.padStart(12,'0')}`;

test('same session keeps separate opaque pending ids; deleting one does not delete another',()=>{
  const first=id('1'); const second=id('2');
  rememberVoiceReceipt('1','session',first);
  rememberVoiceReceipt('1','session',second);
  expect(readVoiceReceipt('1','other')).toBeUndefined();
  expect(readVoiceReceipt('1','session')?.clientRequestId).toBe(first);
  forgetVoiceReceipt('2','session',first);
  expect(readVoiceReceipt('1','session')?.clientRequestId).toBe(first);
  forgetVoiceReceipt('1','session',first);
  expect(readVoiceReceipt('1','session')?.clientRequestId).toBe(second);
});

test('auth logout cache clearing removes receipts but leaves unrelated local settings intact',()=>{
  const request=id('3');
  rememberVoiceReceipt('1','session',request);
  localStorage.setItem('other','keep');
  clearVoiceReceipts();
  expect(readVoiceReceipt('1','session')).toBeUndefined();
  expect(localStorage.getItem('other')).toBe('keep');
});

test('persistent metadata expires after ten minutes, and malformed entries never become recovery requests',()=>{
  const now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
    const request=id('4');
    rememberVoiceReceipt('1','session',request);
    localStorage.setItem('cloudcli.voiceReceipt.v1:malformed','{"account":"1","sessionId":"session"}');
    expect(readVoiceReceipt('1','session')?.clientRequestId).toBe(request);
    expect(localStorage.getItem('cloudcli.voiceReceipt.v1:malformed')).toBeNull();
    clock.mockReturnValue(now+600001);
    expect(readVoiceReceipt('1','session')).toBeUndefined();
    expect(localStorage.length).toBe(0);
  }finally{clock.mockRestore();}
});

test('publishing a different verified account retains only its own receipts',()=>{
  rememberVoiceReceipt('1','session',id('5'));
  rememberVoiceReceipt('2','session',id('6'));
  retainVoiceReceipts('2');
  expect(readVoiceReceipt('1','session')).toBeUndefined();
  expect(readVoiceReceipt('2','session')).toBeDefined();
});
