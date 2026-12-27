/**
 * Bounded, privacy-safe ring buffer of voice input lifecycle events.
 *
 * Records only timings, counters, states, and protocol error codes — never
 * audio samples, transcripts, credentials, or URLs. Folded into the single
 * exported diagnostics report so mobile issues can be diagnosed without DevTools.
 *
 * Consumers: `useVoiceInput` (records events) and `diagnosticsReport` (exports them).
 */

const STORAGE_KEY = 'cloudcli-voice-diagnostics-v1';
const MAX_EVENTS = 120;

export type VoiceDiagnosticEvent = {
  at: string;
  event: string;
  elapsedMs?: number;
  code?: string;
  seq?: number;
  preBuffer?: number;
  bufferedAmount?: number;
  contextState?: string;
  sampleRate?: number;
  reusedContext?: boolean;
  processCalls?: number;
  emptyInputCalls?: number;
  nonZeroSamples?: number;
  silentFrames?: number;
  processStarted?: boolean;
  emptyInput?: boolean;
  rebuilt?: boolean;
};

let events: VoiceDiagnosticEvent[] = loadEvents();

function loadEvents(): VoiceDiagnosticEvent[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-MAX_EVENTS) : [];
  } catch {
    return [];
  }
}

function persistEvents(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(events));
    }
  } catch {
    /* ignore storage quota or private mode errors */
  }
}

/** Consumer: `useVoiceInput`, to trace start/ready/drain/finish/failure timings. */
export function recordVoiceDiagnostic(
  event: string,
  details?: Omit<VoiceDiagnosticEvent, 'at' | 'event'>,
): void {
  events.push({
    at: new Date().toISOString(),
    event,
    ...details,
  });
  if (events.length > MAX_EVENTS) {
    events = events.slice(-MAX_EVENTS);
  }
  persistEvents();
}

/** Consumer: `diagnosticsReport`, which folds voice traces into the exported JSON. */
export function readVoiceDiagnostics(): readonly VoiceDiagnosticEvent[] {
  return events;
}

/** Consumer: tests and diagnostics clear actions. */
export function clearVoiceDiagnostics(): void {
  events = [];
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
