import {expect,test} from 'vitest';

import {readVoiceConfig,VOICE_CONFIG_STORAGE_KEY} from '@/shared/voiceConfig';
test('local-only speech never reads or transmits the obsolete service key',()=>{
  localStorage.clear();localStorage.setItem('voiceConfig',JSON.stringify({apiKey:'test-123',baseUrl:'https://invalid.test'}));
  expect(readVoiceConfig()).toEqual({sid:3,auto:false});expect(localStorage.getItem('voiceConfig')).toBeNull();
  localStorage.setItem(VOICE_CONFIG_STORAGE_KEY,JSON.stringify({sid:77,auto:true}));expect(readVoiceConfig()).toEqual({sid:77,auto:true});
  localStorage.setItem(VOICE_CONFIG_STORAGE_KEY,'{"sid":10000,"auto":1}');expect(readVoiceConfig()).toEqual({sid:3,auto:false});
});
