import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import mime from 'mime-types';

import { createMediaFiles } from '@/modules/media/media-files.service.js';
import { AppError } from '@/shared/utils.js';

async function fixture(run: (context: { root: string; assets: string; project: string; files: ReturnType<typeof createMediaFiles> }) => Promise<void>) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-signed-files-'));
  const root = await realpath(temp);
  const assets = path.join(root, 'assets');
  const project = path.join(root, 'project');
  await mkdir(assets); await mkdir(project);
  const files = createMediaFiles({
    resolveAssetPath: (filename) => !filename.includes('/') && !filename.includes('..') ? path.join(assets, filename) : null,
    resolveFilePath: async ({ path: filePath, projectId, external }) => {
      const canonical = await realpath(path.resolve(external ? root : project, filePath));
      const allowedRoot = external ? assets : project;
      if ((!external && projectId !== 'p') || !canonical.startsWith(allowedRoot + path.sep)) {
        throw new AppError('denied', { statusCode: 403 });
      }
      return { path: canonical, contentType: mime.lookup(canonical) || 'application/octet-stream' };
    },
  });
  try { await run({ root, assets, project, files }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('missing legacy assets fall back to project files; external project fallback binds the canonical result', async () => {
  await fixture(async ({ files, project }) => {
    await writeFile(path.join(project, 'old.png'), 'PNG');
    const attachment = await files.resolveMedia({ kind: 'asset', filename: 'old.png', projectId: 'p', fallbackPath: 'old.png' });
    assert.deepEqual(attachment.source, { kind: 'project', projectId: 'p', path: path.join(project, 'old.png') });
    const external = await files.resolveMedia({ kind: 'external', path: path.join(project, 'old.png'), projectId: 'p', projectFallback: true });
    assert.deepEqual(external.source, attachment.source);
    const stream = await files.openMedia(attachment);
    let bytes = ''; for await (const chunk of stream) bytes += chunk.toString();
    assert.equal(bytes, 'PNG');
    assert.equal(stream.destroyed, true);
  });
});

test('non-image files, asset traversal and cross-directory asset symlinks cannot be signed', async () => {
  await fixture(async ({ files, assets, project }) => {
    await writeFile(path.join(assets, 'active.html'), '<script>alert(1)</script>');
    await writeFile(path.join(project, 'private.png'), 'PRIVATE');
    await symlink(path.join(project, 'private.png'), path.join(assets, 'escape.png'));
    for (const filename of ['active.html', '../project/private.png', 'escape.png']) {
      await assert.rejects(files.resolveMedia({ kind: 'asset', filename }), (error: unknown) => error instanceof AppError && [403, 415].includes(error.statusCode));
    }
  });
});

test('replacing an image after inspection cannot return replacement bytes; destroying a read stream closes its descriptor', async () => {
  await fixture(async ({ files, assets }) => {
    const filePath = path.join(assets, 'a.png');
    await writeFile(filePath, 'ORIGINAL');
    const inspected = await files.resolveMedia({ kind: 'asset', filename: 'a.png' });
    await unlink(filePath); await writeFile(filePath, 'REPLACED');
    await assert.rejects(files.openMedia(inspected), (error: unknown) => error instanceof AppError && error.statusCode === 409);
    const current = await files.resolveMedia({ kind: 'asset', filename: 'a.png' });
    const stream = await files.openMedia(current);
    const closed = new Promise<void>((resolve) => stream.once('close', resolve));
    stream.destroy(); await closed;
    assert.equal(stream.closed, true);
  });
});

test('audio and video files can be signed for streaming preview; other binaries stay rejected', async () => {
  await fixture(async ({ files, project }) => {
    await writeFile(path.join(project, 'bgm.wav'), 'WAVBYTES');
    await writeFile(path.join(project, 'clip.mp4'), 'VIDEOBYTES');
    await writeFile(path.join(project, 'notes.html'), '<p>hi</p>');
    const audio = await files.resolveMedia({ kind: 'project', projectId: 'p', path: 'bgm.wav' });
    assert.equal(audio.contentType, 'audio/wav');
    const video = await files.resolveMedia({ kind: 'project', projectId: 'p', path: 'clip.mp4' });
    assert.equal(video.contentType, 'video/mp4');
    const stream = await files.openMedia(audio);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), Buffer.from('WAVBYTES'));
    await assert.rejects(files.resolveMedia({ kind: 'project', projectId: 'p', path: 'notes.html' }),
      (error: unknown) => error instanceof AppError && error.statusCode === 415);
  });
});

test('openMedia slices bytes for closed ranges and reads whole files without one', async () => {
  await fixture(async ({ files, project }) => {
    await writeFile(path.join(project, 'clip.mp4'), '0123456789');
    const inspected = await files.resolveMedia({ kind: 'project', projectId: 'p', path: 'clip.mp4' });
    const readBytes = async (range?: { start?: number; end?: number }) => {
      const stream = await files.openMedia(inspected, range);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    };
    assert.deepEqual(await readBytes({ start: 2, end: 4 }), Buffer.from('234'));
    assert.deepEqual(await readBytes({ start: 7 }), Buffer.from('789'));
    assert.deepEqual(await readBytes({ end: 1 }), Buffer.from('01'));
    assert.deepEqual(await readBytes(), Buffer.from('0123456789'));
  });
});

test('extensionless PNG screenshots and APNG previews remain readable', async () => {
  await fixture(async ({ files, project }) => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    await writeFile(path.join(project, 'render'), png);
    await writeFile(path.join(project, 'animation.apng'), png);
    for (const name of ['render', 'animation.apng']) {
      const inspected = await files.resolveMedia({ kind: 'project', projectId: 'p', path: name });
      assert.ok(['image/png', 'image/apng'].includes(inspected.contentType));
      const stream = await files.openMedia(inspected);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(chunks), png);
    }
  });
});

test('ordinary files are download-only and remain inside the authorized root', async () => {
  await fixture(async ({ files, project }) => {
    await writeFile(path.join(project, 'index.html'), '<html>');
    const source = { kind: 'project' as const, projectId: 'p', path: 'index.html' };
    await assert.rejects(files.resolveMedia(source), { statusCode: 415 });
    assert.equal((await files.resolveMedia(source, true)).size, 6);
    await assert.rejects(files.resolveMedia({ ...source, projectId: 'other' }, true), { statusCode: 403 });
  });
});

test('project-scoped symlink media preserves its logical sourcePath so ticket re-verification succeeds', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-symlink-media-'));
  const root = await realpath(temp);
  const project = path.join(root, 'project');
  const linkedTarget = path.join(root, 'linked-assets');
  await mkdir(project);
  await mkdir(linkedTarget);
  await writeFile(path.join(linkedTarget, 'card.jpg'), 'JPGBYTES');
  await symlink(linkedTarget, path.join(project, 'projects'));

  const files = createMediaFiles({
    resolveAssetPath: () => null,
    resolveFilePath: async ({ path: filePath, projectId, external }) => {
      if (external || projectId !== 'p') {
        throw new AppError('denied', { statusCode: 403 });
      }
      const candidate = path.resolve(project, filePath);
      if (!candidate.startsWith(project + path.sep)) {
        throw new AppError('outside project', { statusCode: 403 });
      }
      const canonical = await realpath(candidate);
      if (!canonical.startsWith(project + path.sep) && !canonical.startsWith(linkedTarget + path.sep)) {
        throw new AppError('denied', { statusCode: 403 });
      }
      return {
        path: canonical,
        sourcePath: canonical.startsWith(project + path.sep) ? undefined : candidate,
        contentType: mime.lookup(canonical) || 'application/octet-stream',
      };
    },
  });

  try {
    const inspected = await files.resolveMedia({
      kind: 'external',
      path: path.join(project, 'projects', 'card.jpg'),
      projectId: 'p',
      projectFallback: true,
    });
    assert.deepEqual(inspected.source, {
      kind: 'project',
      projectId: 'p',
      path: path.join(project, 'projects', 'card.jpg'),
    });

    // Ticket read re-verifies using `inspected.source`, then streams bytes.
    const verified = await files.resolveMedia(inspected.source);
    const stream = await files.openMedia(verified);
    let bytes = '';
    for await (const chunk of stream) bytes += chunk.toString();
    assert.equal(bytes, 'JPGBYTES');

    // Removing the project symlink invalidates re-verification immediately.
    await unlink(path.join(project, 'projects'));
    await assert.rejects(files.resolveMedia(inspected.source), { statusCode: 404 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
