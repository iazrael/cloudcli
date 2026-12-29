import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import projectsRouter from '@/modules/projects/projects.routes.js';
import { isProjectForceDeleting, setProjectDeleteLifecycleHook } from '@/modules/projects/services/project-delete.service.js';
import { AppError } from '@/shared/utils.js';

test('project force deletion rejects archived Cursor history before lifecycle or storage changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'project-retired-history-'));
  const previousDatabase = process.env.DATABASE_PATH;
  const previousCursorRoot = process.env.CLOUDCLI_CURSOR_DATA_DIR;
  const workspacePath = path.join(directory, 'workspace');
  const cursorRoot = path.join(directory, '.cursor');
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.CLOUDCLI_CURSOR_DATA_DIR = cursorRoot;
  const app = express().use(express.json()).use('/api/projects', projectsRouter);
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    if (error instanceof AppError) {
      response.status(error.statusCode).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    response.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  try {
    await initializeDatabase();
    const appId = 'cloudcli-cursor-history';
    const nativeId = 'cursor-native-conversation';
    sessionsDb.createAppSession(appId, 'cursor', workspacePath, 'Retired discussion');
    sessionsDb.assignProviderSessionId(appId, nativeId);
    const projectPath = sessionsDb.getSessionById(appId)!.project_path!;
    const cwdId = createHash('md5').update(projectPath).digest('hex');
    const nativeDirectory = path.join(cursorRoot, 'chats', cwdId, nativeId);
    await mkdir(nativeDirectory, { recursive: true });
    const storePath = path.join(nativeDirectory, 'store.db');
    const native = new Database(storePath);
    try {
      native.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)');
      native.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)').run(
        '11'.repeat(32), Buffer.from(JSON.stringify({ role: 'user', content: 'original history' })),
      );
    } finally {
      native.close();
    }
    const superseded = path.join(directory, 'superseded.jsonl');
    const activeTranscript = path.join(directory, 'active.jsonl');
    await writeFile(superseded, 'previous attempt\n');
    await writeFile(activeTranscript, 'active provider history\n');
    // A historical row may still carry a direct native path.
    sessionsDb.createSession(nativeId, 'cursor', projectPath, 'Retired discussion', undefined, undefined, storePath);
    sessionsDb.updateSessionIsArchived(appId, true);
    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: 'older-native-conversation',
      provider: 'cursor',
      sessionId: appId,
      jsonlPath: superseded,
    });
    const activeId = sessionsDb.createSession('active-native', 'codex', projectPath, 'Current task', undefined, undefined, activeTranscript);
    const controlPath = path.join(directory, 'other-workspace');
    const controlId = sessionsDb.createAppSession('control-task', 'claude', controlPath);
    const project = projectsDb.getProjectPath(projectPath)!;
    const controlProject = projectsDb.getProjectPath(controlPath)!;
    const originalCursor = sessionsDb.getSessionById(appId);
    assert.equal(originalCursor?.provider_session_id, nativeId);
    assert.equal(originalCursor?.session_id, appId);
    assert.equal(originalCursor?.jsonl_path, storePath);
    assert.equal(originalCursor?.isArchived, 1);
    const originalStore = await readFile(storePath);
    const originalActive = sessionsDb.getSessionById(activeId);
    const originalControl = sessionsDb.getSessionById(controlId);

    const forceDeleting: string[] = [];
    setProjectDeleteLifecycleHook({
      onProjectForceDeleting: (deletingPath) => {
        forceDeleting.push(deletingPath);
      },
    });
    const projectUrl = `http://127.0.0.1:${port}/api/projects/${project.project_id}`;
    const response = await fetch(`${projectUrl}?force=true`, { method: 'DELETE' });
    assert.equal(response.status, 410);
    assert.equal((await response.json() as { error: { code: string } }).error.code, 'PROVIDER_RETIRED');
    assert.deepEqual(forceDeleting, []);
    assert.equal(isProjectForceDeleting(projectPath), false);
    assert.deepEqual(projectsDb.getProjectById(project.project_id), project);
    assert.deepEqual(sessionsDb.getSessionById(appId), originalCursor);
    assert.deepEqual(sessionsDb.getSessionById(activeId), originalActive);
    assert.deepEqual(projectsDb.getProjectById(controlProject.project_id), controlProject);
    assert.deepEqual(sessionsDb.getSessionById(controlId), originalControl);
    assert.deepEqual(sessionsDb.getSupersededTranscriptPaths(appId), [superseded]);
    assert.deepEqual(await readFile(storePath), originalStore);
    assert.equal(await readFile(superseded, 'utf8'), 'previous attempt\n');
    assert.equal(await readFile(activeTranscript, 'utf8'), 'active provider history\n');

    // Soft archive/restore remains available without making the history writable.
    assert.equal((await fetch(projectUrl, { method: 'DELETE' })).status, 200);
    assert.equal(projectsDb.getProjectById(project.project_id)?.isArchived, 1);
    assert.equal((await fetch(`${projectUrl}/restore`, { method: 'POST' })).status, 200);
    assert.equal(projectsDb.getProjectById(project.project_id)?.isArchived, 0);
    assert.deepEqual(await readFile(storePath), originalStore);

    const controlUrl = `http://127.0.0.1:${port}/api/projects/${controlProject.project_id}`;
    assert.equal((await fetch(`${controlUrl}?force=true`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(forceDeleting, [controlProject.project_path]);
    assert.equal(projectsDb.getProjectById(controlProject.project_id), null);
    assert.equal(sessionsDb.getSessionById(controlId), null);
    assert.deepEqual(sessionsDb.getSessionById(appId), originalCursor);
    assert.deepEqual(await readFile(storePath), originalStore);
  } finally {
    setProjectDeleteLifecycleHook(null);
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    closeConnection();
    if (previousDatabase === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabase;
    if (previousCursorRoot === undefined) delete process.env.CLOUDCLI_CURSOR_DATA_DIR;
    else process.env.CLOUDCLI_CURSOR_DATA_DIR = previousCursorRoot;
    await rm(directory, { recursive: true, force: true });
  }
});
