import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, statfs } from 'node:fs/promises';
import { Agent, get, type AgentOptions } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';

import type { ModelSpec } from '@/shared/types.js';

import { cacheName, defaultModel, modelBytes } from './model-manifest.js';

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const VALID_PROXY_HOST = /^[A-Za-z0-9.:[\]-]+$/;
const RETRYABLE_CODES = new Set([
  'download-stalled',
  'ECONNRESET',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

class RetryableDownloadError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

type ProxyEnv = {
  HTTPS_PROXY?: string;
  HTTP_PROXY?: string;
  NO_PROXY?: string;
};

type DownloadOptions = {
  maxRetries?: number;
  retryDelayMs?: number;
  stallTimeoutMs?: number;
};

type WeightsGetter = (url: URL, signal: AbortSignal, rangeStart?: number) => Promise<Response>;

/** Parse `scutil --proxy` output on macOS into standard HTTP(S)/NO_PROXY variables. Consumed by `resolveProxyEnv` and `native-model-cache.test.ts`. */
export function parseMacSystemProxy(output: string): ProxyEnv {
  const fields = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('ExceptionsList')) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const entry = line.match(/^\d+\s*:\s*(.+)$/)?.[1]?.trim();
      if (entry && entry !== '<local>') exceptions.push(entry);
      continue;
    }
    const match = line.match(/^([A-Za-z0-9]+)\s*:\s*(.+)$/);
    if (match) fields.set(match[1], match[2].trim());
  }
  const toHttpProxyUrl = (enableKey: string, hostKey: string, portKey: string) => {
    if (fields.get(enableKey) !== '1') return undefined;
    const host = fields.get(hostKey);
    const port = Number(fields.get(portKey));
    if (!host || !VALID_PROXY_HOST.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return `http://${host}:${port}`;
  };
  const httpsProxy = toHttpProxyUrl('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort');
  const httpProxy = toHttpProxyUrl('HTTPEnable', 'HTTPProxy', 'HTTPPort');
  if (!httpsProxy && !httpProxy) return {};
  return {
    HTTPS_PROXY: httpsProxy,
    HTTP_PROXY: httpProxy,
    NO_PROXY: exceptions.length ? exceptions.join(',') : undefined,
  };
}

/** Prefer explicit proxy env vars; on macOS fall back to system proxy settings when unset. */
function resolveProxyEnv(env: NodeJS.ProcessEnv = process.env): ProxyEnv {
  const fromEnv: ProxyEnv = {
    HTTPS_PROXY: env.https_proxy ?? env.HTTPS_PROXY,
    HTTP_PROXY: env.http_proxy ?? env.HTTP_PROXY,
    NO_PROXY: env.no_proxy ?? env.NO_PROXY,
  };
  if (fromEnv.HTTPS_PROXY || fromEnv.HTTP_PROXY || process.platform !== 'darwin') return fromEnv;
  try {
    const output = execFileSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseMacSystemProxy(output);
  } catch (error) {
    console.warn('[local-asr] system-proxy-read-failed', error instanceof Error ? error.name : 'error');
    return fromEnv;
  }
}

async function verifiedDirectory(dir: string) {
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory()) throw new Error('unsafe-cache');
}

// The host's HTTPS proxy is used only for explicitly requested weight downloads.
// Avoid modifying Node's global dispatcher or sending any CloudCLI credentials.
async function getWeights(url: URL, signal: AbortSignal, rangeStart?: number): Promise<Response> {
  const proxyEnv = resolveProxyEnv();
  const options: AgentOptions & { proxyEnv: ProxyEnv } = { keepAlive: false, proxyEnv };
  const agent = new Agent(options);
  const headers = rangeStart !== undefined && rangeStart > 0 ? { Range: `bytes=${rangeStart}-` } : undefined;
  return new Promise((resolve, reject) => {
    get(url, { agent, signal, headers }, (message) => {
      message.once('close', () => agent.destroy());
      const status = message.statusCode ?? 500;
      const keepBody = status === 200 || status === 206;
      // Redirects and errors never need a response body. In particular the Fetch
      // Response constructor forbids non-null bodies with status 204/304.
      if (!keepBody) message.destroy();
      const body = keepBody
        ? (Readable.toWeb(message, {
            strategy: { highWaterMark: 256 * 1024, size: (chunk) => (chunk as Uint8Array).byteLength },
          }) as ReadableStream<Uint8Array>)
        : null;
      const responseHeaders: Record<string, string> = {};
      if (message.headers.location) responseHeaders.location = message.headers.location;
      if (typeof message.headers['content-range'] === 'string') {
        responseHeaders['content-range'] = message.headers['content-range'];
      }
      if (typeof message.headers['content-length'] === 'string') {
        responseHeaders['content-length'] = message.headers['content-length'];
      }
      resolve(new Response(body, { status, headers: responseHeaders }));
    }).once('error', (error) => {
      agent.destroy();
      reject(error);
    });
  });
}

async function cancelStream(stream: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>) {
  if (stream instanceof Readable) stream.destroy();
  else if ('cancel' in stream) {
    await stream.cancel().catch(() => console.warn('[voice] Failed to cancel model download'));
  }
}

async function remoteStream(
  spec: ModelSpec,
  file: string | undefined,
  signal: AbortSignal,
  getResponse: WeightsGetter,
  rangeStart?: number,
): Promise<{ status: number; body: ReadableStream<Uint8Array> | null; contentRange: string | null; contentLength: number | null }> {
  let url = new URL(file ? spec.source + '/resolve/' + spec.revision + '/' + file : spec.source);
  const allowedHosts = spec.archive
    ? ['github.com', 'release-assets.githubusercontent.com']
    : ['huggingface.co', 'us.aws.cdn.hf.co', 'us.xethub.hf.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.hf.co'];
  for (let count = 0; count < 5; count++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts.includes(url.hostname))
      throw new Error('model-origin');
    const res = await getResponse(url, signal, rangeStart);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const header = res.headers.get('location');
      if (!header) throw new Error('model-origin');
      url = new URL(header, url);
      continue;
    }
    if (res.status === 416) {
      await res.body?.cancel();
      return { status: 416, body: null, contentRange: null, contentLength: null };
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      await res.body?.cancel();
      throw new RetryableDownloadError(`http-${res.status}`);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error('download-failed');
    }
    const rawLength = res.headers.get('content-length');
    const parsedLength = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    return {
      status: res.status,
      body: res.body,
      contentRange: res.headers.get('content-range'),
      contentLength: parsedLength,
    };
  }
  throw new Error('model-origin');
}

async function fileMatchesDigest(filePath: string, size: number, digest: string): Promise<boolean> {
  const s = await lstat(filePath);
  if (!s.isFile() || s.size !== size) return false;
  const hash = createHash('sha256');
  for await (const chunk of (await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream()) {
    hash.update(chunk);
  }
  return hash.digest('hex') === digest;
}

async function regularFileSize(filePath: string): Promise<number> {
  try {
    const s = await lstat(filePath);
    if (!s.isFile()) throw new Error('unsafe-cache');
    return s.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

function parseContentRangeStart(header: string | null, expectedStart: number, expectedTotal: number): boolean {
  if (!header) return false;
  const match = header.match(/^bytes (\d+)-(\d+|\*)\/(\d+|\*)$/);
  if (!match) return false;
  if (Number(match[1]) !== expectedStart) return false;
  if (match[3] !== '*' && Number(match[3]) !== expectedTotal) return false;
  return true;
}

function retryableErrorCode(error: unknown): string | null {
  if (error instanceof RetryableDownloadError) return error.code;
  if (!(error instanceof Error)) return null;
  const code = (error as NodeJS.ErrnoException).code;
  if (code && RETRYABLE_CODES.has(code)) return code;
  if (RETRYABLE_CODES.has(error.message)) return error.message;
  const causeCode = error.cause instanceof Error ? (error.cause as NodeJS.ErrnoException).code : undefined;
  if (causeCode && RETRYABLE_CODES.has(causeCode)) return causeCode;
  if (error.name === 'TypeError' && /fetch|network|terminated/i.test(error.message)) return 'network-error';
  return null;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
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
    await cancelStream(stream);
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

/** Download a pinned asset into a persistent partial file with Range resume and retry. */
async function downloadVerifiedWithResume(
  spec: ModelSpec,
  file: string | undefined,
  partPath: string,
  size: number,
  digest: string,
  signal: AbortSignal,
  progress: (bytesDownloaded: number) => void,
  getResponse: WeightsGetter,
  options: DownloadOptions,
): Promise<void> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;

  let offset = await regularFileSize(partPath);
  if (offset > size) {
    await rm(partPath, { force: true });
    offset = 0;
  } else if (offset === size) {
    if (await fileMatchesDigest(partPath, size, digest)) {
      progress(size);
      return;
    }
    await rm(partPath, { force: true });
    offset = 0;
  }
  progress(offset);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    signal.throwIfAborted();
    const attemptCtl = new AbortController();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        attemptCtl.abort(new RetryableDownloadError('download-stalled'));
      }, stallTimeoutMs);
    };
    const clearStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = undefined;
    };
    const attemptSignal = AbortSignal.any([signal, attemptCtl.signal]);
    let stream: ReadableStream<Uint8Array> | null = null;
    try {
      resetStallTimer();
      const res = await remoteStream(spec, file, attemptSignal, getResponse, offset > 0 ? offset : undefined);
      if (res.status === 416) {
        clearStallTimer();
        await rm(partPath, { force: true });
        offset = 0;
        progress(0);
        if (attempt < maxRetries) continue;
        throw new Error('download-failed');
      }
      stream = res.body;
      if (!stream) throw new Error('download-failed');

      const resuming = res.status === 206 && offset > 0;
      if (res.status === 206 && offset > 0 && !parseContentRangeStart(res.contentRange, offset, size)) {
        // Incompatible Range response: discard the partial file and restart from byte 0.
        clearStallTimer();
        await cancelStream(stream);
        stream = null;
        await rm(partPath, { force: true });
        offset = 0;
        progress(0);
        if (attempt < maxRetries) continue;
        throw new Error('download-failed');
      }
      const startOffset = resuming ? offset : 0;
      const expectedRemaining = size - startOffset;
      if (res.contentLength !== null && res.contentLength !== expectedRemaining) {
        await cancelStream(stream);
        stream = null;
        await rm(partPath, { force: true });
        throw new Error('invalid-model');
      }
      if (!resuming && offset > 0) {
        // Server ignored Range and sent 200 OK from byte 0; replace the partial file cleanly.
        await rm(partPath, { force: true });
        offset = 0;
        progress(0);
      }

      const flags = resuming
        ? constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW
        : constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
      const output = await open(partPath, flags, 0o600).catch(async (error) => {
        if (stream) await cancelStream(stream);
        stream = null;
        throw error;
      });
      const inlineHash = startOffset === 0 ? createHash('sha256') : null;
      let written = 0;
      let streamError: unknown;
      let streamDone = false;
      try {
        for await (const bytes of stream as AsyncIterable<Uint8Array>) {
          attemptSignal.throwIfAborted();
          resetStallTimer();
          const chunk = Buffer.from(bytes);
          if (startOffset + written + chunk.length > size) {
            throw new Error('invalid-model');
          }
          inlineHash?.update(chunk);
          let pos = 0;
          while (pos < chunk.length) {
            const { bytesWritten } = await output.write(chunk, pos, chunk.length - pos);
            if (!bytesWritten) throw new Error('disk-write');
            pos += bytesWritten;
            written += bytesWritten;
          }
          progress(startOffset + written);
        }
        streamDone = true;
      } catch (error) {
        streamError = error;
      } finally {
        clearStallTimer();
        await output.sync().catch(() => {});
        await output.close();
      }
      offset = startOffset + written;

      if (streamError) {
        // The async iterator has already torn down/cancelled the underlying stream on throw.
        stream = null;
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
        if (attemptCtl.signal.aborted) {
          throw attemptCtl.signal.reason instanceof Error
            ? attemptCtl.signal.reason
            : new RetryableDownloadError('download-stalled');
        }
        if (streamError instanceof Error && ['invalid-model', 'disk-write'].includes(streamError.message)) {
          if (streamError.message === 'invalid-model') await rm(partPath, { force: true });
          throw streamError;
        }
        throw streamError;
      }

      if (streamDone) stream = null;

      if (offset !== size) {
        // When Content-Length promised the exact remaining bytes, a short EOF is a dropped transfer.
        if (res.contentLength !== null && res.contentLength === expectedRemaining) {
          throw new RetryableDownloadError('ECONNRESET');
        }
        await rm(partPath, { force: true });
        throw new Error('invalid-model');
      }

      const valid = inlineHash
        ? inlineHash.digest('hex') === digest
        : await fileMatchesDigest(partPath, size, digest);
      if (!valid) {
        await rm(partPath, { force: true });
        throw new Error('invalid-model');
      }
      return;
    } catch (error) {
      clearStallTimer();
      if (stream) await cancelStream(stream).catch(() => {});
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
      const unwrapped = attemptCtl.signal.aborted
        ? (attemptCtl.signal.reason ?? new RetryableDownloadError('download-stalled'))
        : error;
      const code = retryableErrorCode(unwrapped);
      if (!code || attempt >= maxRetries) {
        if (code) throw new Error('download-failed');
        throw unwrapped;
      }
      // Re-read the persisted size so the next Range request matches what actually hit disk.
      offset = Math.min(size, await regularFileSize(partPath));
      console.warn('[local-asr] download-retry', code, `offset=${offset}`, `attempt=${attempt + 1}/${maxRetries}`);
      await sleepAbortable(retryDelayMs * 2 ** attempt, signal);
    }
  }
  throw new Error('download-failed');
}

// The process reads exactly one fixed member of a fully verified official archive.
// It never writes to the filesystem, follows archive paths, or runs archive contents.
async function* readArchiveMember(
  archive: string,
  spec: ModelSpec,
  file: string,
  tmp: string,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  // Start tar only when the verified writer starts reading. If it exits
  // before iteration begins, Node can drain/discard unconsumed stdout.
  signal.throwIfAborted();
  const child = spawn('/usr/bin/tar', ['-xOf', archive, '--', spec.id + '/' + file], {
    cwd: tmp, env: {}, stdio: ['ignore', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL',
  });
  const exited = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  try {
    yield* child.stdout;
    if (!(await exited)) throw new Error('invalid-model');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

async function extractMember(archive: string, spec: ModelSpec, entry: ModelSpec['files'][number], tmp: string, signal: AbortSignal) {
  const [file, size, digest] = entry;
  await writeVerified(readArchiveMember(archive, spec, file, tmp, signal), path.join(tmp, file), size, digest, signal, () => {});
}

/** Model administrator: install only fixed catalog entries with independently pinned file hashes. Consumed by `local-asr.service.ts` and `native-model-cache.test.ts`. */
export async function installModel(
  root: string,
  fromImport: boolean,
  signal: AbortSignal,
  progress: (n: number) => void,
  getResponse: WeightsGetter = getWeights,
  spec = defaultModel,
  options: DownloadOptions = {},
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = await realpath(root);
  const dest = path.join(base, cacheName(spec));
  const importDir = path.join(base, 'import', cacheName(spec));
  if (fromImport) await verifiedDirectory(importDir);
  const archivePart = spec.archive && !fromImport ? path.join(base, `.partial-${cacheName(spec)}.tar.bz2`) : null;
  const partialDir = !spec.archive && !fromImport ? path.join(base, `.partial-${cacheName(spec)}`) : null;
  let reusableBytes = 0;
  if (archivePart && spec.archive) {
    reusableBytes = Math.min(spec.archive.bytes, await regularFileSize(archivePart));
  } else if (partialDir) {
    await mkdir(partialDir, { recursive: true, mode: 0o700 });
    await verifiedDirectory(partialDir);
    for (const [file, size] of spec.files) {
      reusableBytes += Math.min(size, await regularFileSize(path.join(partialDir, file)));
    }
  }
  const disk = await statfs(base);
  const totalDownload = !fromImport ? (spec.archive?.bytes ?? modelBytes(spec)) : 0;
  const extractSpace = spec.archive || fromImport ? modelBytes(spec) : 0;
  const required = extractSpace + Math.max(0, totalDownload - reusableBytes) + 16 * 1024 * 1024;
  if (disk.bavail * disk.bsize < required) throw new Error('disk-space');
  const tmp = await mkdtemp(path.join(base, '.incoming-'));
  let count = 0;
  const advance = (n: number) => { count += n; progress(count); };
  try {
    if (archivePart && spec.archive) {
      await downloadVerifiedWithResume(
        spec,
        undefined,
        archivePart,
        spec.archive.bytes,
        spec.archive.digest,
        signal,
        progress,
        getResponse,
        options,
      );
      if (spec.archive.raw) {
        if (spec.files.length !== 1) throw new Error('invalid-model');
        const [file, size, digest] = spec.files[0];
        await writeVerified((await open(archivePart, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream({ signal }), path.join(tmp, file), size, digest, signal, () => {});
      } else {
        for (const entry of spec.files) await extractMember(archivePart, spec, entry, tmp, signal);
      }
    } else if (partialDir) {
      let completed = 0;
      for (const [file, size, digest] of spec.files) {
        signal.throwIfAborted();
        const partFile = path.join(partialDir, file);
        await downloadVerifiedWithResume(
          spec,
          file,
          partFile,
          size,
          digest,
          signal,
          (n) => progress(completed + n),
          getResponse,
          options,
        );
        completed += size;
      }
      for (const [file] of spec.files) {
        signal.throwIfAborted();
        await rename(path.join(partialDir, file), path.join(tmp, file));
      }
    } else {
      for (const [file, size, digest] of spec.files) {
        signal.throwIfAborted();
        const input = path.join(importDir, file);
        const s = await lstat(input);
        if (!s.isFile() || s.size !== size) throw new Error('invalid-model');
        const stream = (await open(input, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream({ signal });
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
    if (archivePart) await rm(archivePart, { force: true });
    if (partialDir) await rm(partialDir, { recursive: true, force: true });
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
