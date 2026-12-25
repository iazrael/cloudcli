import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, statfs } from 'node:fs/promises';
import { Agent, get, type AgentOptions } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';

import { files, modelRevision, source, totalBytes } from './model-manifest.js';

async function verifiedDirectory(dir: string) {
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory()) throw new Error('unsafe-cache');
}

// The host's HTTPS proxy is used only for explicitly requested weight downloads.
// Avoid modifying Node's global dispatcher or sending any CloudCLI credentials.
async function getWeights(url: URL, signal: AbortSignal): Promise<Response> {
  const proxyEnv = {
    HTTPS_PROXY: process.env.https_proxy ?? process.env.HTTPS_PROXY,
    HTTP_PROXY: process.env.http_proxy ?? process.env.HTTP_PROXY,
    NO_PROXY: process.env.no_proxy ?? process.env.NO_PROXY,
  };
  const options: AgentOptions & { proxyEnv: typeof proxyEnv } = { keepAlive: false, proxyEnv };
  const agent = new Agent(options);
  return new Promise((resolve, reject) => {
    get(url, { agent, signal }, (message) => {
      message.once('close', () => agent.destroy());
      const status = message.statusCode ?? 500;
      // Redirects and errors never need a response body. In particular the Fetch
      // Response constructor forbids non-null bodies with status 204/304.
      if (status !== 200) message.destroy();
      const body =
        status === 200
          ? (Readable.toWeb(message, {
              strategy: { highWaterMark: 256 * 1024, size: (chunk) => (chunk as Uint8Array).byteLength },
            }) as ReadableStream<Uint8Array>)
          : null;
      resolve(
        new Response(body, {
          status,
          headers: message.headers.location ? { location: message.headers.location } : {},
        }),
      );
    }).once('error', (error) => {
      agent.destroy();
      reject(error);
    });
  });
}

async function remoteStream(file: string, signal: AbortSignal, getResponse: typeof getWeights) {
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
    const res = await getResponse(url, signal);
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
  getResponse = getWeights,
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
        : await remoteStream(file, signal, getResponse);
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
