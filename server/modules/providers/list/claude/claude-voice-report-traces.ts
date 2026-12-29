import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getCloudCliDataDir, readObjectRecord } from '@/shared/utils.js';

const toolName = 'mcp__cloudcli-voice-report__report_voice_summary';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

function readErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code ? code : 'UNKNOWN';
}

function addBounded(cache: Map<string, Set<string>>, file: string, keys: Set<string>): void {
  if (!cache.has(file) && cache.size >= 128) {
    cache.delete(cache.keys().next().value!);
  }
  cache.set(file, keys);
}

/**
 * Used by `claude-runtime.provider.ts`, `claude-sessions.provider.ts`, and
 * `claude-voice-report.test.ts` to hide only owned voice-report tool calls.
 *
 * Stores only hashed native session + tool-call identifiers, never text, token,
 * paths or audio. Recording is restricted to a fresh query that actually mounted
 * the in-process SDK server. Native audit JSONL and SDK permission prompts stay
 * intact. Ordinary plugins with an identically named tool and unrelated
 * calls/results remain visible.
 */
export class VoiceReportTraceIndex {
  private sessions = new Map<string, Set<string>>();
  private inMemory = new Map<string, Set<string>>();

  constructor(private readonly root = () => path.join(getCloudCliDataDir(), 'voice-report-traces')) {}

  private traceFile(nativeSession: string): string {
    return path.join(this.root(), hash(nativeSession));
  }

  private rememberInMemory(file: string, id: string): void {
    let keys = this.inMemory.get(file);
    if (!keys) {
      keys = new Set<string>();
      addBounded(this.inMemory, file, keys);
    }
    keys.add(id);
  }

  private lookupDisk(file: string): Set<string> | null {
    const cached = this.sessions.get(file);
    if (cached) return cached;

    const keys = new Set<string>();
    try {
      for (const key of readFileSync(file, 'utf8').split('\n')) {
        if (key) keys.add(key);
      }
    } catch (error) {
      const code = readErrorCode(error);
      if (code !== 'ENOENT') {
        // Never poison the cache with an empty set on transient I/O or permission
        // failures, or hidden voice-report calls would leak into history after recovery.
        console.warn(`[VoiceReportTraces] Failed to read trace index (${code})`);
        return null;
      }
    }

    addBounded(this.sessions, file, keys);
    return keys;
  }

  observeOwnedQuery(raw: unknown, nativeSession: string | null) {
    if (!nativeSession) return;
    const row = readObjectRecord(raw);
    const parts = readObjectRecord(row?.message)?.content;
    if (row?.type !== 'assistant' || !Array.isArray(parts)) return;
    for (const p of parts) {
      if (p?.type !== 'tool_use' || p.name !== toolName || typeof p.id !== 'string' || !p.id || p.id.length > 256) {
        continue;
      }
      const file = this.traceFile(nativeSession);
      const id = hash(p.id);
      const diskKeys = this.lookupDisk(file);
      if (diskKeys?.has(id) || this.inMemory.get(file)?.has(id)) continue;
      if (diskKeys) {
        diskKeys.add(id);
      } else {
        this.rememberInMemory(file, id);
      }
      try {
        mkdirSync(this.root(), { recursive: true, mode: 0o700 });
        appendFileSync(file, id + '\n', { mode: 0o600 });
      } catch (error) {
        this.rememberInMemory(file, id);
        console.warn(`[VoiceReportTraces] Failed to persist trace index (${readErrorCode(error)})`);
      }
    }
  }

  isHidden(nativeSession: string | null, callId: unknown) {
    if (!nativeSession || typeof callId !== 'string' || !callId) return false;
    const file = this.traceFile(nativeSession);
    const id = hash(callId);
    if (this.inMemory.get(file)?.has(id)) return true;
    return Boolean(this.lookupDisk(file)?.has(id));
  }
}

/** Singleton used by Claude runtime and session history normalizer to filter owned voice-report traces. */
export const voiceReportTraceIndex = new VoiceReportTraceIndex();
