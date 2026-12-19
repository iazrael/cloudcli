/// <reference lib="dom.asynciterable" />
import { fetchDownload } from '@/shared/api';
import { randomUuid } from '@/shared/utils';

const PREFIX = 'cloudcli-download-';
/** Files above this size refuse in-memory fallback when OPFS is unavailable. */
export const LARGE_FILE_BYTES = 200 * 1024 * 1024;

export class LargeFileOpfsError extends Error {
  constructor() {
    super('OPFS unavailable for large file');
    this.name = 'LargeFileOpfsError';
  }
}

function canUseOpfs(): boolean {
  return typeof navigator !== 'undefined'
    && typeof navigator.storage?.getDirectory === 'function'
    && Boolean(navigator.locks)
    && typeof Worker !== 'undefined';
}

/** Remove interrupted downloads only when no other window holds the file's lock. */
export async function cleanDownloads() {
  if (!navigator.storage?.getDirectory || !navigator.locks) return;
  const root = await navigator.storage.getDirectory();
  for await (const name of root.keys()) {
    if (!name.startsWith(PREFIX) || !/^[a-f0-9-]{36}$/.test(name.slice(PREFIX.length))) continue;
    await navigator.locks.request(name, { ifAvailable: true }, async lock => {
      if (lock) await root.removeEntry(name);
    });
  }
}

/** Streams a signed download into OPFS when available, or memory for small files without OPFS. */
export async function prepareFile(
  url: string,
  name: string,
  signal: AbortSignal,
  progress: (received: number, total: number) => void,
): Promise<File> {
  const response = await fetchDownload(url, signal);
  if (!response.ok || !response.body) throw new Error('Download failed');
  const type = response.headers.get('Content-Type')?.split(';')[0] || 'application/octet-stream';
  const total = Number(response.headers.get('Content-Length')) || 0;

  if (!canUseOpfs()) {
    if (total > LARGE_FILE_BYTES) {
      throw new LargeFileOpfsError();
    }
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let received = 0;
    let last = 0;
    try {
      while (true) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          if (received > LARGE_FILE_BYTES) {
            throw new LargeFileOpfsError();
          }
          if (performance.now() - last >= 150) {
            last = performance.now();
            progress(received, total);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    progress(received, total || received);
    return new File(chunks, name, { type });
  }

  const key = PREFIX + randomUuid();
  return new Promise<File>((resolve, reject) => {
    void navigator.locks.request(key, async () => {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(key, { create: true });
      try {
        let received = 0;
        let last = 0;
        const counter = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            received += chunk.byteLength;
            if (performance.now() - last >= 150) {
              last = performance.now();
              progress(received, total);
            }
            controller.enqueue(chunk);
          },
        });
        // Wait for each acknowledgement before accepting the next chunk.
        let worker: Worker | undefined;
        try {
          const send = (payload: string | Uint8Array | null) => new Promise<void>((done, fail) => {
            worker!.onerror = () => fail(new Error('Worker unavailable'));
            worker!.onmessage = event => event.data ? done() : fail(new Error('OPFS write failed'));
            worker!.postMessage(payload);
          });
          let writable: WritableStream<Uint8Array>;
          if (typeof handle.createWritable === 'function') {
            writable = await handle.createWritable();
          } else {
            worker = new Worker(new URL('./fileWriter.worker.ts', import.meta.url), { type: 'module' });
            writable = new WritableStream({ start: () => send(key), write: send, close: () => send(null) });
          }
          await response.body!.pipeThrough(counter).pipeTo(writable, { signal });
        } finally {
          worker?.terminate();
        }
        const file = await handle.getFile();
        if (file.size !== received || (total && total !== received)) throw new Error('Incomplete download');
        progress(received, total || received);
        resolve(new File([file], name, { type }));
        if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
      } finally {
        await root.removeEntry(key);
      }
    }).catch(error => {
      reject(error);
      if (signal.aborted && error?.name !== 'AbortError') {
        console.warn('[Downloads] Temporary file cleanup failed', error instanceof Error ? error.name : 'Error');
      }
    });
  });
}
