import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
/** SDK-local server bound to one invocation; does not alter permissions or register externally. */
export function createVoiceReportTool(save: (s: string) => boolean) {
  return createSdkMcpServer({
    name: 'cloudcli-voice-report',
    version: '1',
    tools: [
      tool(
        'report_voice_summary',
        '本轮已有确定结果时，可在正常最终回复前调用一次，提交一句中文口播。只说已知结果或下一步，不含路径、网址、代码或凭据。它不播放，也不代替正常回复。',
        { text: z.string().min(1).max(100) },
        async ({ text }) => {
          const ok = save(text);
          return { isError: !ok, content: [{ type: 'text', text: ok ? '已记录。' : '本轮未接收。' }] };
        },
      ),
    ],
  });
}
