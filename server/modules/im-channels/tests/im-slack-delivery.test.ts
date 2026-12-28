import assert from 'node:assert/strict';
import test from 'node:test';

import { postSlackMessage, probeSlackUploadScope } from '../im-connection-manager.service.js';

test('Slack shares a single file with its caption, falls back only on confirmed rejection and respects 429', async () => {
  const input = {
    channelId:'C1', threadTs:'17.42', markdown:'报告',
    attachment:{kind:'file' as const,filename:'report.pdf',mimeType:'application/octet-stream',data:Buffer.from('pdf').toString('base64')},
  };
  const posts: string[] = [];
  let error: Error | undefined;
  const adapter = {
    encodeThreadId: () => 'thread',
    webClient:{filesUploadV2: async (args: unknown) => {
      assert.deepEqual(args,{channel_id:'C1',thread_ts:'17.42',initial_comment:'报告',file:Buffer.from('pdf'),filename:'report.pdf'});
      if (error) throw error;
      return {files:[{files:[{id:'F1'}]}]};
    }},
    postMessage: async (_thread:string, message:{markdown:string}) => {
      posts.push(message.markdown);
      return {id:'fallback'};
    },
  } as unknown as Parameters<typeof postSlackMessage>[0];
  assert.deepEqual(await postSlackMessage(adapter,input),{ok:true,messageTs:'F1'});
  error = new Error('missing_scope');
  assert.deepEqual(await postSlackMessage(adapter,input),{ok:true,messageTs:'fallback'});
  assert.match(posts[0],/报告.*\n.*无法上传/);
  error = Object.assign(new Error('rate limited'),{retryAfter:2});
  const limited = await postSlackMessage(adapter,input);
  assert.ok(!limited.ok && limited.rateLimited && limited.retryAfterMs === 2000);
  error = new Error('timeout');
  const uncertain = await postSlackMessage(adapter,input);
  assert.ok(!uncertain.ok && uncertain.uncertain);
  assert.equal(posts.length,1);
});

test('Slack embeds a private upload by file ID in one image block on the original thread', async () => {
  const uploads: unknown[] = [];
  const messages: Array<{channel:string;thread_ts:string;blocks:Array<{type:string;title:{text:string};slack_file:{id:string}}>}> = [];
  let failure = '';
  const adapter = {
    encodeThreadId: () => 'thread',
    webClient:{
      filesUploadV2: async (args: unknown) => {
        uploads.push(args);
        return {files:[{files:[{id:'F123'}]}]};
      },
      chat:{postMessage:async (args: typeof messages[number]) => {
        if (failure) throw new Error(failure);
        messages.push(args);
        return {ok:true,ts:'18.1'};
      }},
    },
  } as unknown as Parameters<typeof postSlackMessage>[0];
  const attachment = {kind:'image' as const,filename:'picture.png',mimeType:'image/png',data:'YQ=='};
  const result = await postSlackMessage(adapter,{channelId:'D1',threadTs:'17.42',markdown:'预览',attachment});
  assert.deepEqual(result,{ok:true,messageTs:'18.1'});
  assert.deepEqual(uploads,[{filename:'picture.png',file:Buffer.from('a')}]);
  assert.equal(messages.length,1);
  assert.equal(messages[0].channel,'D1');
  assert.equal(messages[0].thread_ts,'17.42');
  assert.equal(messages[0].blocks[0].type,'image');
  assert.equal(messages[0].blocks[0].title.text,'预览');
  assert.deepEqual(messages[0].blocks[0].slack_file,{id:'F123'});
  failure = 'invalid_blocks';
  const retry = await postSlackMessage(adapter,{channelId:'D1',threadTs:null,markdown:'说明',attachment});
  assert.ok(retry.ok);
  assert.deepEqual(uploads[2],{channel_id:'D1',initial_comment:'说明',filename:'picture.png',file:Buffer.from('a')});
  failure = 'timeout';
  const uncertain = await postSlackMessage(adapter,{channelId:'D1',threadTs:null,markdown:'',attachment});
  assert.ok(!uncertain.ok && uncertain.uncertain);
  assert.equal(uploads.length,4);
});

test('Slack reads the granted upload scope independently of accepted scopes', async () => {
  let scopes: string[] | undefined;
  let offline = false;
  const adapter = {webClient:{auth:{test:async () => {
    if (offline) throw new Error('offline');
    return {ok:true,response_metadata:{scopes,acceptedScopes:['files:write']}};
  }}}} as unknown as Parameters<typeof probeSlackUploadScope>[0];
  assert.equal(await probeSlackUploadScope(adapter),'unknown');
  scopes = ['chat:write'];
  assert.equal(await probeSlackUploadScope(adapter),'missing');
  scopes.push('files:write');
  assert.equal(await probeSlackUploadScope(adapter),'granted');
  offline = true;
  assert.equal(await probeSlackUploadScope(adapter),'unknown');
});
