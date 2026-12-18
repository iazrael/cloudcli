// Earlier WebKit exposes OPFS writes only through a dedicated worker.
type SyncFile = {
  write: (chunk: Uint8Array, options: { at: number }) => number;
  close: () => void | Promise<void>;
};

let file: SyncFile | undefined;
let offset = 0;

self.onmessage = async ({ data }: MessageEvent<string | Uint8Array | null>) => {
  try {
    if (typeof data === 'string') {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(data) as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncFile> };
      file = await handle.createSyncAccessHandle();
    } else if (data === null) {
      await file!.close();
    } else {
      const written = file!.write(data, { at: offset });
      if (written !== data.byteLength) throw new Error('Incomplete write');
      offset += written;
    }
    self.postMessage(true);
  } catch {
    self.postMessage(false);
  }
};

export {};
