import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getCloudCliDataDir, readObjectRecord } from '@/shared/utils.js';

const toolName = 'mcp__cloudcli-voice-report__report_voice_summary';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** Only native session+tool-call identifiers (hashed), never text, token, paths or audio.
 * Recording is restricted to a fresh query that actually mounted the in-process SDK server.
 * Native audit JSONL and SDK permission prompts stay intact. Ordinary plugins with an
 * identically named tool and unrelated calls/results remain visible.
 */
export class VoiceReportTraceIndex {
  private sessions = new Map<string, Set<string>>();
  constructor(private readonly root = () => path.join(getCloudCliDataDir(), 'voice-report-traces')) {}
  private lookup(nativeSession: string) {
    const file = path.join(this.root(), hash(nativeSession));
    let keys = this.sessions.get(file);
    if (!keys) {
      keys = new Set<string>();
      try {
        for (const key of readFileSync(file, 'utf8').split('\n')) if (key) keys.add(key);
      } catch {
        /* first use */
      }
      if (this.sessions.size >= 128) this.sessions.delete(this.sessions.keys().next().value!);
      this.sessions.set(file, keys);
    }
    return { file, keys };
  }
  observeOwnedQuery(raw: unknown, nativeSession: string | null) {
    if (!nativeSession) return;
    const row = readObjectRecord(raw),
      parts = readObjectRecord(row?.message)?.content;
    if (row?.type !== 'assistant' || !Array.isArray(parts)) return;
    for (const p of parts) {
      if (p?.type !== 'tool_use' || p.name !== toolName || typeof p.id !== 'string' || !p.id || p.id.length > 256)
        continue;
      const { file, keys } = this.lookup(nativeSession),
        id = hash(p.id);
      if (keys.has(id)) continue;
      keys.add(id);
      try {
        mkdirSync(this.root(), { recursive: true, mode: 0o700 });
        appendFileSync(file, id + '\n', { mode: 0o600 });
      } catch {
        /* keep this live session private even if storage is read-only */
      }
    }
  }
  isHidden(nativeSession: string | null, callId: unknown) {
    return Boolean(
      nativeSession && typeof callId === 'string' && callId && this.lookup(nativeSession).keys.has(hash(callId)),
    );
  }
}
export const voiceReportTraceIndex = new VoiceReportTraceIndex();
