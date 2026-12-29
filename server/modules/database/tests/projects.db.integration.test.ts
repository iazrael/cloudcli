import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'projects-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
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

test('projectsDb.createProjectPath returns created for fresh paths', async () => {
  await withIsolatedDatabase(() => {
    const created = projectsDb.createProjectPath('/workspace/new-project');

    assert.equal(created.outcome, 'created');
    assert.ok(created.project);
    // normalizeProjectPath applies host path rules, so Windows stores backslashes.
    assert.equal(created.project?.project_path, path.normalize('/workspace/new-project'));
    assert.equal(created.project?.isArchived, 0);
  });
});

test('projectsDb.createProjectPath returns reactivated_archived for archived duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/archived-project', 'Archived Project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    projectsDb.updateProjectIsArchived('/workspace/archived-project', true);

    const reused = projectsDb.createProjectPath('/workspace/archived-project', 'Renamed Project');
    assert.equal(reused.outcome, 'reactivated_archived');
    assert.ok(reused.project);
    assert.equal(reused.project?.project_id, initial.project?.project_id);
    assert.equal(reused.project?.isArchived, 0);
  });
});

test('projectsDb.createProjectPath returns active_conflict for active duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    const conflict = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(conflict.outcome, 'active_conflict');
    assert.ok(conflict.project);
    assert.equal(conflict.project?.project_id, initial.project?.project_id);
    assert.equal(conflict.project?.isArchived, 0);
  });
});

test('projectsDb.ensureProjectPath creates row with isArchived=0 when not existing', async () => {
  await withIsolatedDatabase(() => {
    const project = projectsDb.ensureProjectPath('/workspace/ensure-new-project');
    assert.ok(project);
    assert.equal(project.project_path, path.normalize('/workspace/ensure-new-project'));
    assert.equal(project.isArchived, 0);
  });
});

test('projectsDb.ensureProjectPath preserves isArchived=1 when row is already archived', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/ensure-archived-project');
    assert.ok(initial.project);
    projectsDb.updateProjectIsArchived('/workspace/ensure-archived-project', true);
    assert.equal(projectsDb.getProjectPath('/workspace/ensure-archived-project')?.isArchived, 1);

    const ensured = projectsDb.ensureProjectPath('/workspace/ensure-archived-project');
    assert.equal(ensured.project_id, initial.project.project_id);
    assert.equal(ensured.isArchived, 1, 'ensureProjectPath should not alter archived status!');
  });
});

test('startup backfills missing legacy project paths once and preserves existing project metadata', async () => {
  await withIsolatedDatabase(async () => {
    const preserved = '/workspace/old-project';
    const project = projectsDb.ensureProjectPath(preserved, 'Kept name');
    const db = getConnection();
    db.prepare('UPDATE projects SET isArchived = 1, isStarred = 1 WHERE project_id = ?').run(project.project_id);
    const oldProject = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(project.project_id);
    // Construct a half-upgraded data set whose sessions predate project rows.
    db.pragma('foreign_keys = OFF');
    const insert = db.prepare('INSERT INTO sessions (session_id, provider_session_id, provider, project_path) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      for (let i = 0; i < 10000; i++) {
        const paths = ['/workspace/z', preserved, '/workspace/a', null, '', '  '];
        insert.run('legacy-' + i, 'native-' + i, 'codex', paths[i % paths.length]);
      }
    })();
    // Null/blank rows are intentionally ignored by existing migration. Remove
    // invalid empty foreign keys after checking the unchanged filtering.
    closeConnection();
    await initializeDatabase();
    const reopened = getConnection();
    const projects = reopened.prepare('SELECT * FROM projects ORDER BY project_path').all();
    assert.equal(projects.length, 3);
    assert.deepEqual(reopened.prepare('SELECT * FROM projects WHERE project_id = ?').get(project.project_id), oldProject);
    const missing = reopened.prepare('SELECT * FROM projects WHERE project_path = ?');
    for (const projectPath of ['/workspace/a', '/workspace/z']) {
      const row = missing.get(projectPath) as { project_id: string; custom_project_name: string | null; isArchived: number; isStarred: number };
      assert.match(row.project_id, /^[0-9a-f-]{36}$/);
      assert.equal(row.custom_project_name, null);
      assert.equal(row.isArchived, 0);
      assert.equal(row.isStarred, 0);
    }
    assert.deepEqual(reopened.prepare("SELECT count(*) AS n FROM sessions WHERE project_path = '' OR project_path = '  '").get(), { n: 3332 });
    assert.deepEqual(reopened.prepare('SELECT count(*) AS n FROM sessions WHERE project_path IS NULL').get(), { n: 1667 });
    // Remove the two intentionally invalid blank-path categories before the FK check.
    reopened.exec("DELETE FROM sessions WHERE project_path = '' OR project_path = '  '");
    assert.deepEqual(reopened.pragma('foreign_key_check'), []);
    assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok');
    closeConnection();
    await initializeDatabase();
    assert.deepEqual(getConnection().prepare('SELECT * FROM projects ORDER BY project_path').all(), projects);
  });
});
