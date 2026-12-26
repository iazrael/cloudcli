import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, statfs } from 'node:fs/promises';
import { Agent, get, type AgentOptions } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';

import type { ModelSpec } from '@/shared/types.js';

import { cacheName, defaultModel, modelBytes } from './model-manifest.js';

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

async function remoteStream(
  spec: ModelSpec,
  file: string | undefined,
  signal: AbortSignal,
  getResponse: typeof getWeights,
) {
  let url = new URL(file ? spec.source + '/resolve/' + spec.revision + '/' + file : spec.source);
  const allowedHosts = spec.archive
    ? ['github.com', 'release-assets.githubusercontent.com']
    : ['huggingface.co', 'us.aws.cdn.hf.co', 'us.xethub.hf.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.hf.co'];
  for (let count = 0; count < 5; count++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts.includes(url.hostname))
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

/** Write only a bounded, digest-verified stream into a new regular file. */
async function writeVerified(
  stream: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  dest: string,
  size: number,
  digest: string,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  const output = await open(dest, 'wx', 0o600).catch(async (error) => {
    // A failed destination must not leave a remote transfer open.
    if (stream instanceof Readable) stream.destroy();
    else if ('cancel' in stream) await stream.cancel().catch(() => console.warn('[voice] Failed to cancel model download'));
    throw error;
  });
  const hash = createHash('sha256');
  let n = 0;
  try {
    for await (const bytes of stream as AsyncIterable<Uint8Array>) {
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
      progress(chunk.length);
    }
    if (n !== size || hash.digest('hex') !== digest) throw new Error('invalid-model');
    await output.sync();
  } finally {
    await output.close();
  }
}

// The process reads exactly one fixed member of a fully verified official archive.
// It never writes to the filesystem, follows archive paths, or runs archive contents.
async function extractMember(archive: string, spec: ModelSpec, entry: ModelSpec['files'][number], tmp: string, signal: AbortSignal) {
  const [file, size, digest] = entry;
  signal.throwIfAborted();
  const child = spawn('/usr/bin/tar', ['-xOf', archive, '--', spec.id + '/' + file], {
    cwd: tmp, env: {}, stdio: ['ignore', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL',
  });
  const exited = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  try {
    await writeVerified(child.stdout, path.join(tmp, file), size, digest, signal, () => {});
    if (!(await exited)) throw new Error('invalid-model');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

/** Model administrator: install only fixed catalog entries with independently pinned file hashes. */
export async function installModel(
  root: string,
  fromImport: boolean,
  signal: AbortSignal,
  progress: (n: number) => void,
  getResponse = getWeights,
  spec = defaultModel,
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = await realpath(root);
  const dest = path.join(base, cacheName(spec));
  const importDir = path.join(base, 'import', cacheName(spec));
  if (fromImport) await verifiedDirectory(importDir);
  const disk = await statfs(base);
  const required = modelBytes(spec) + (!fromImport ? spec.archive?.bytes ?? 0 : 0) + 16 * 1024 * 1024;
  if (disk.bavail * disk.bsize < required) throw new Error('disk-space');
  const tmp = await mkdtemp(path.join(base, '.incoming-'));
  let count = 0;
  const advance = (n: number) => { count += n; progress(count); };
  try {
    if (spec.archive && !fromImport) {
      const archive = path.join(tmp, 'weights.tar.bz2');
      await writeVerified(await remoteStream(spec, undefined, signal, getResponse), archive, spec.archive.bytes, spec.archive.digest, signal, advance);
      for (const entry of spec.files) await extractMember(archive, spec, entry, tmp, signal);
      await rm(archive);
    } else {
      for (const [file, size, digest] of spec.files) {
        signal.throwIfAborted();
        const input = path.join(importDir, file);
        if (fromImport) {
          const s = await lstat(input);
          if (!s.isFile() || s.size !== size) throw new Error('invalid-model');
        }
        const stream = fromImport
          ? (await open(input, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream({ signal })
          : await remoteStream(spec, file, signal, getResponse);
        await writeVerified(stream, path.join(tmp, file), size, digest, signal, advance);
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
export async function verifyModel(dir: string, spec = defaultModel) {
  await verifiedDirectory(dir);
  for (const [name, size, digest] of spec.files) {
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
