import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';

import { files, modelRevision, source, totalBytes } from './model-manifest.js';

async function verifiedDirectory(dir: string) {
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory()) throw new Error('unsafe-cache');
}

async function remoteStream(file: string, signal: AbortSignal) {
  let url = new URL(source + '/resolve/' + modelRevision + '/' + file);
  for (let count = 0; count < 5; count++) {
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !(
        url.hostname === 'huggingface.co' ||
        url.hostname === 'us.aws.cdn.hf.co' ||
        url.hostname === 'us.xethub.hf.co' ||
        url.hostname === 'cas-bridge.xethub.hf.co' ||
        url.hostname === 'cdn-lfs.hf.co'
      )
    )
      throw new Error('model-origin');
    const res = await fetch(url, { signal, redirect: 'manual', credentials: 'omit' });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const header = res.headers.get('location');
      if (!header) throw new Error('model-origin');
      url = new URL(header, url);
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error('download-failed');
    }
    return res.body;
  }
  throw new Error('model-origin');
}

/** Model administrator: stream only pinned individual files; archives and arbitrary URLs are not accepted. */
export async function installModel(
  root: string,
  fromImport: boolean,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = await realpath(root);
  const dest = path.join(base, modelRevision);
  const importDir = path.join(base, 'import', modelRevision);
  if (fromImport) await verifiedDirectory(importDir);
  const disk = await statfs(base);
  if (disk.bavail * disk.bsize < totalBytes + 16 * 1024 * 1024) throw new Error('disk-space');
  const tmp = await mkdtemp(path.join(base, '.incoming-'));
  let count = 0;
  try {
    for (const [file, size, digest] of files) {
      signal.throwIfAborted();
      const input = path.join(importDir, file);
      if (fromImport) {
        const s = await lstat(input);
        if (!s.isFile() || s.size !== size) throw new Error('invalid-model');
      }
      const stream = fromImport
        ? (await open(input, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream({ signal })
        : await remoteStream(file, signal);
      const output = await open(path.join(tmp, file), 'wx', 0o600);
      let n = 0;
      const hash = createHash('sha256');
      try {
        for await (const bytes of stream) {
          signal.throwIfAborted();
          const chunk = Buffer.from(bytes);
          n += chunk.length;
          if (n > size) throw new Error('invalid-model');
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
            if (!bytesWritten) throw new Error('disk-write');
            offset += bytesWritten;
          }
          count += chunk.length;
          progress(count);
        }
        if (n !== size || hash.digest('hex') !== digest) throw new Error('invalid-model');
        await output.sync();
      } finally {
        await output.close();
      }
    }
    signal.throwIfAborted();
    // A corrupted version is replaceable; never remove its last copy before incoming verification.
    const old = path.join(base, '.previous-' + randomUUID());
    let moved = false;
    try {
      await rename(dest, old);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(tmp, dest);
    } catch (error) {
      if (moved) await rename(old, dest);
      throw error;
    }
    if (moved) await rm(old, { recursive: true, force: true });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Before native loading, hash the files again: a prior successful download does not imply today's disk contents. */
export async function verifyModel(dir: string) {
  await verifiedDirectory(dir);
  for (const [name, size, digest] of files) {
    const file = path.join(dir, name),
      s = await lstat(file);
    if (!s.isFile() || s.size !== size) throw new Error('invalid-model');
    const hash = createHash('sha256');
    for await (const chunk of (
      await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    ).createReadStream())
      hash.update(chunk);
    if (hash.digest('hex') !== digest) throw new Error('invalid-model');
  }
}
