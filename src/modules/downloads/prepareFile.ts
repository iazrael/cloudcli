/// <reference lib="dom.asynciterable" />
import { fetchDownload } from '@/shared/api';

const PREFIX = 'cloudcli-download-';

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

/** The download host holds the lock until removal, including while the share sheet is open. */
export async function prepareFile(url: string, name: string, managed: boolean, signal: AbortSignal,
  progress: (received: number, total: number) => void): Promise<File> {
  const response = await fetchDownload(url, signal);
  if (!response.ok || !response.body) throw new Error('Download failed');
  const type = response.headers.get('Content-Type')?.split(';')[0] || 'application/octet-stream';
  if (!managed) return new File([await response.blob()], name, { type });

  const key = PREFIX + crypto.randomUUID();
  const total = Number(response.headers.get('Content-Length')) || 0;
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
            if (performance.now() - last >= 200) {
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
        resolve(new File([file], name, { type }));
        if (!signal.aborted) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
      } finally {
        await root.removeEntry(key);
      }
    }).catch(error => {
      reject(error);
      if (signal.aborted && error?.name !== 'AbortError') console.warn('[Downloads] Temporary file cleanup failed', error instanceof Error ? error.name : 'Error');
    });
  });
}
