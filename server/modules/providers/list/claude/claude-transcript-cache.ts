import type { AnyRecord } from '@/shared/types.js';
import { readJsonlIncrementally, type JsonlIncrementalState } from '@/shared/utils.js';

type TranscriptReader<TAccumulator> = {
  create: () => TAccumulator;
  apply: (accumulator: TAccumulator, record: AnyRecord) => void;
  /** Approximate heap bytes the accumulator retains; asked only after it grew. */
  measure: (accumulator: TAccumulator) => number;
};

/**
 * Copies a value about to be cached after it was shortened.
 *
 * V8 represents `text.slice(…)` as a view into `text`, so a cached 4 KB
 * preview keeps the megabytes it was cut from alive. A JSON round trip builds
 * strings of their own. Consumer: `claude-sessions.provider.ts`.
 */
export function detachFromSource<T>(value: T, serialized: string = JSON.stringify(value)): T {
  return JSON.parse(serialized) as T;
}

type CachedTranscript<TAccumulator> = {
  state: JsonlIncrementalState<TAccumulator>;
  retainedBytes: number;
};

/**
 * Keeps what the history reader extracted from each transcript, so a refresh
 * parses only the lines appended since the last one.
 *
 * `sessionHistoryCache` holds the finished page but drops it on every append,
 * and a working session appends all the time. Without this cache each refresh
 * re-parsed the session's transcript and all of its subagents' from the start:
 * for one session with 650 MB of them that took 7 seconds and hundreds of
 * megabytes of garbage each time, until PM2's memory limit killed the server.
 *
 * Least recently used transcripts are dropped beyond `maxBytes`. The one just
 * read always stays, however large: parsing it again needs more memory than
 * keeping it does.
 *
 * Consumer: `claude-sessions.provider.ts`, for session rows and for subagent
 * timelines.
 */
export function createTranscriptCache<TAccumulator>(
  reader: TranscriptReader<TAccumulator>,
  maxBytes: number,
) {
  const entries = new Map<string, CachedTranscript<TAccumulator>>();
  const queues = new Map<string, Promise<unknown>>();

  function store(filename: string, entry: CachedTranscript<TAccumulator>): void {
    // Re-insert so iteration order is least recently used first.
    entries.delete(filename);
    entries.set(filename, entry);
    let total = 0;
    for (const { retainedBytes } of entries.values()) {
      total += retainedBytes;
    }
    for (const [key, { retainedBytes }] of entries) {
      if (total <= maxBytes || key === filename) {
        break;
      }
      total -= retainedBytes;
      entries.delete(key);
    }
  }

  async function readNow<TResult>(
    filename: string,
    snapshot: (accumulator: TAccumulator) => TResult,
  ): Promise<TResult> {
    const cached = entries.get(filename);
    // Out of the cache while it is being extended: if a record fails halfway,
    // the accumulator no longer matches its offset and must not be reused.
    entries.delete(filename);
    const state = await readJsonlIncrementally(filename, cached?.state, reader.create, reader.apply);
    if (!state) {
      throw Object.assign(new Error(`Transcript not found: ${filename}`), { code: 'ENOENT' });
    }
    const unchanged = cached !== undefined
      && cached.state.accumulator === state.accumulator
      && cached.state.offset === state.offset;
    store(filename, {
      state,
      retainedBytes: unchanged ? cached.retainedBytes : reader.measure(state.accumulator),
    });
    return snapshot(state.accumulator);
  }

  return {
    /**
     * Brings the transcript up to date and returns `snapshot` of it. The
     * accumulator keeps changing with later reads, so `snapshot` must copy
     * whatever the caller holds on to. Reads of one file run one at a time,
     * each starting from the state the previous one left. Rejects with
     * `ENOENT` when the file does not exist.
     */
    read<TResult>(filename: string, snapshot: (accumulator: TAccumulator) => TResult): Promise<TResult> {
      const run = () => readNow(filename, snapshot);
      const result = (queues.get(filename) ?? Promise.resolve()).then(run, run);
      const settled = result.catch(() => undefined).finally(() => {
        if (queues.get(filename) === settled) {
          queues.delete(filename);
        }
      });
      queues.set(filename, settled);
      return result;
    },
  };
}
