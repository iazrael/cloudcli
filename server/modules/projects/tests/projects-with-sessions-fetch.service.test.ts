import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, scheduledJobsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import {
  getArchivedProjectsWithSessions,
  getProjectsWithSessions,
} from '@/modules/projects/services/projects-with-sessions-fetch.service.js';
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
