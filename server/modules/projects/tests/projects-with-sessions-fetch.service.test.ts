import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { mkdtemp, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, executionsDb, getConnection, initializeDatabase, projectsDb, scheduledJobsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import {
  getArchivedProjectsWithSessions,
  getProjectsWithSessions,
} from '@/modules/projects/services/projects-with-sessions-fetch.service.js';
import projectRoutes from '@/modules/projects/projects.routes.js';
import { setImSessionPlatformLookup } from '@/modules/providers/index.js';
import type { ImPlatform } from '@/shared/types.js';

async function withIsolatedDatabase(runTest: (scratchDir: string) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'projects-fetch-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest(tempDirectory);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('active-project listing omits workspaces inside operating-system temporary directories', async () => {
  await withIsolatedDatabase(async () => {
    // Rows stay in the database — hidden, not deleted — so a filter revert
    // brings them back. The control project lives outside the temporary roots
    // because the fixture scratch dir itself is a temporary directory.
    projectsDb.ensureProjectPath(tmpdir());
    projectsDb.ensureProjectPath(path.join(tmpdir(), 'task-review-X3ZEvD'));
    const realProject = path.join(os.homedir(), 'Projects', 'real-project');
    projectsDb.ensureProjectPath(realProject);

    const projects = await getProjectsWithSessions({ skipSynchronization: true });

    assert.deepEqual(projects.map((project) => project.fullPath), [realProject]);
  });
});

test('archived-project listing omits workspaces inside operating-system temporary directories', async () => {
  await withIsolatedDatabase(async () => {
    const temporaryRoot = tmpdir();
    const realProject = path.join(os.homedir(), 'Projects', 'archived-real-project');
    projectsDb.ensureProjectPath(temporaryRoot);
    projectsDb.ensureProjectPath(path.join(temporaryRoot, 'task-review-X3ZEvD'));
    projectsDb.ensureProjectPath(realProject);
    projectsDb.updateProjectIsArchived(temporaryRoot, true);
    projectsDb.updateProjectIsArchived(path.join(temporaryRoot, 'task-review-X3ZEvD'), true);
    projectsDb.updateProjectIsArchived(realProject, true);

    const projects = await getArchivedProjectsWithSessions({ skipSynchronization: true });

    assert.deepEqual(projects.map((project) => project.fullPath), [realProject]);
  });
});

test('project session summaries label IM-bound sessions with their platform via the lookup hook', async () => {
  await withIsolatedDatabase(async () => {
    const projectPath = path.join(os.homedir(), 'Projects', 'im-origin-project');
    projectsDb.ensureProjectPath(projectPath);
    sessionsDb.createSession(
      'im-bound-session',
      'claude',
      projectPath,
      'WeChat · DM',
      '2026-08-01T08:00:00.000Z',
      '2026-08-01T09:00:00.000Z',
    );
    sessionsDb.createSession(
      'plain-session',
      'claude',
      projectPath,
      'Plain conversation',
      '2026-08-01T07:00:00.000Z',
      '2026-08-01T08:00:00.000Z',
    );

    setImSessionPlatformLookup(() => new Map<string, ImPlatform>([['im-bound-session', 'slack']]));
    sessionsDb.createSession(
      'scheduled-session',
      'claude',
      projectPath,
      '每日05:00系统健康巡检',
      '2026-08-01T06:00:00.000Z',
      '2026-08-01T07:30:00.000Z',
    );
    const job = scheduledJobsDb.create({
      userId: Number(userDb.createUser('fetch-scheduler', 'hash').id),
      name: 'Nightly checks',
      provider: 'claude',
      projectPath,
      sessionId: 'scheduled-session',
      sessionMode: 'reuse',
      rotateAfterDays: null,
      prompt: 'run the nightly checks',
      options: {},
      cronExpression: '* * * * *',
      timezone: 'Asia/Shanghai',
      runAt: null,
      nextRunAt: new Date(Date.now() + 60_000),
    });
    try {
      const projects = await getProjectsWithSessions({ skipSynchronization: true });
      const project = projects.find((entry) => entry.fullPath === projectPath);
      const summaries = new Map((project?.sessions ?? []).map((session) => [session.id, session]));
      assert.equal(summaries.get('im-bound-session')?.imChannelType, 'slack');
      assert.equal(summaries.get('plain-session')?.imChannelType, null);
      assert.equal(summaries.get('scheduled-session')?.scheduledJobId, job.id);
      assert.equal(summaries.get('scheduled-session')?.imChannelType, null);
      assert.equal(summaries.get('im-bound-session')?.scheduledJobId, null);
    } finally {
      setImSessionPlatformLookup(null);
    }
  });
});

test('worker parents preserve the original per-session lookup across HTTP pages and large archives', async (t) => {
  await withIsolatedDatabase(async () => {
    const projectPath = path.join(os.homedir(), 'Projects', 'batch-workers');
    const projectId = projectsDb.ensureProjectPath(projectPath).project_id;
    const parentPath = path.join(os.homedir(), 'Projects', 'batch-coordinator');
    sessionsDb.createAppSession('batch-parent', 'codex', parentPath, 'parent');
    const db = getConnection();
    const insertTask = db.prepare(`
      INSERT INTO execution_tasks (
        task_id, principal_key, request_id, request_fingerprint, caller_type,
        coordinator_session_id, project_path, workspace_mode, cwd, provider,
        model, permission_mode, worker_session_id, state, created_at, updated_at
      ) VALUES (?, 'session:batch-parent', ?, 'fixture', 'session', ?, ?, 'inplace',
        ?, 'claude', 'fixture', 'default', ?, 'completed', '2026-01-01', '2026-01-01')
    `);
    db.transaction(() => {
      for (let index = 0; index < 520; index++) {
        const workerId = `worker-${String(index).padStart(3, '0')}`;
        sessionsDb.createAppSession(workerId, 'claude', projectPath, workerId);
        db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
          .run(new Date(1700000000000 + index * 1000).toISOString(), workerId);
        if (index % 3 !== 0) {
          insertTask.run('task-' + index, 'req-' + index,
            index % 3 === 1 ? 'batch-parent' : null, projectPath, projectPath, workerId);
        }
      }
    })();
    // The same lookup for a single session remains the compatibility oracle.
    const assertParents = (sessions: Array<{ id: string; orchestrationParentSessionId: string | null }>) => {
      for (const row of sessions) {
        assert.equal(row.orchestrationParentSessionId,
          executionsDb.getTaskByWorkerSessionId(row.id)?.coordinator_session_id ?? null);
      }
    };
    const prepare = t.mock.method(db, 'prepare');
    const countParentQueries = () => prepare.mock.calls.filter(call =>
      /SELECT .* FROM execution_tasks WHERE worker_session_id (?:=|IN)/i.test(String(call.arguments[0])),
    ).length;
    const server = express().use('/api/projects', projectRoutes).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`;
      let seen = 0;
      for (const limit of [20, 200]) {
        const before = countParentQueries();
        const response = await fetch(`${base}/${projectId}/sessions?limit=${limit}&offset=${seen}`);
        assert.equal(response.status, 200);
        const page = await response.json() as { sessions: Array<{ id: string; orchestrationParentSessionId: string | null }>; sessionMeta: { total: number; hasMore: boolean } };
        assert.equal(page.sessions.length, limit);
        assert.deepEqual(page.sessionMeta, { total: 520, hasMore: true });
        assert.equal(countParentQueries() - before, 1, `one parent query for ${limit} rows`);
        assertParents(page.sessions);
        seen += limit;
      }
      const response = await fetch(`${base}?skipSync=1&sessionsLimit=20`);
      assert.equal(response.status, 200);
      const projects = await response.json() as Awaited<ReturnType<typeof getProjectsWithSessions>>;
      assertParents(projects.find(p => p.projectId === projectId)!.sessions);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    projectsDb.updateProjectIsArchived(projectPath, true);
    const before = countParentQueries();
    const archive = await getArchivedProjectsWithSessions({ skipSynchronization: true });
    assert.equal(countParentQueries() - before, 2, '520 rows require only two parent queries');
    const project = archive.find(p => p.projectId === projectId)!;
    assert.equal(project.sessions.length, 520);
    assertParents(project.sessions);
  });
});
