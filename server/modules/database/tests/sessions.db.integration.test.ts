import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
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

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('createSession preserves archived state of existing rows', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    // A rescan of an unchanged transcript passes its (stale) file timestamps;
    // since the upstream rework, an omitted timestamp would count as fresh
    // activity and legitimately unarchive the row.
    const staleTimestamp = new Date(Date.now() - 60_000).toISOString();
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name', staleTimestamp, staleTimestamp);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const session = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 0);
    assert.equal(archivedSessions.length, 1);
    assert.equal(archivedSessions[0]?.session_id, 'session-reused');
    assert.equal(session?.isArchived, 1);
  });
});

test('the cutoff listing and the archiving by id cover the stale sessions and only those', async () => {
  await withIsolatedDatabase(() => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    sessionsDb.createSession('session-stale-1', 'claude', '/workspace/demo-project', 'Stale 1', twoDaysAgo, twoDaysAgo);
    sessionsDb.createSession('session-stale-2', 'claude', '/workspace/demo-project', 'Stale 2', twoDaysAgo, twoDaysAgo);
    sessionsDb.createSession('session-fresh', 'claude', '/workspace/demo-project', 'Fresh');
    sessionsDb.createSession('session-already-archived', 'claude', '/workspace/demo-project', 'Archived', twoDaysAgo, twoDaysAgo);
    sessionsDb.updateSessionIsArchived('session-already-archived', true);

    const candidates = sessionsDb.listSessionsOlderThanCutoff(new Date().toISOString());
    const archivedIds = sessionsDb.archiveSessionsByIds(candidates);

    assert.deepEqual(archivedIds.sort(), ['session-stale-1', 'session-stale-2']);
    // A second run finds nothing left to archive.
    assert.deepEqual(sessionsDb.listSessionsOlderThanCutoff(new Date().toISOString()), []);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});

test("a legacy archived row with a NULL updated_at unarchives on new activity", async () => {
  await withIsolatedDatabase(() => {
    // UPDATE branch: the row is keyed by provider_session_id, so indexing it
    // again takes the UPDATE path. Legacy rows predating timestamp bookkeeping
    // carry updated_at NULL; without the NULL guard every julianday comparison
    // against them is false and they could never leave the archive.
    sessionsDb.createSession("session-null-ts-update", "claude", "/workspace/demo-project", "A Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z");
    sessionsDb.updateSessionIsArchived("session-null-ts-update", true);
    getConnection().prepare("UPDATE sessions SET updated_at = NULL WHERE session_id = ?").run("session-null-ts-update");

    sessionsDb.createSession("session-null-ts-update", "claude", "/workspace/demo-project", "A Name", undefined, "2026-07-18T11:00:00.000Z");

    assert.equal(sessionsDb.getSessionById("session-null-ts-update")?.isArchived, 0);
  });
});

test("the upsert path unarchives a legacy row with a NULL updated_at", async () => {
  await withIsolatedDatabase(() => {
    // ON CONFLICT branch: the app row has no provider id yet, so indexing
    // takes INSERT ... ON CONFLICT against its session_id.
    sessionsDb.createAppSession("session-null-ts-conflict", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-null-ts-conflict", true);
    getConnection().prepare("UPDATE sessions SET updated_at = NULL WHERE session_id = ?").run("session-null-ts-conflict");

    sessionsDb.createSession("session-null-ts-conflict", "claude", "/workspace/demo-project", "Indexed Name", undefined, "2026-07-18T11:00:00.000Z");

    assert.equal(sessionsDb.getSessionById("session-null-ts-conflict")?.isArchived, 0);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('createSession lets an engine title replace an unlocked name and spares locked ones', async () => {
  await withIsolatedDatabase(() => {
    // App-created rows carry the initial first-sentence name and no lock, so
    // the next synchronizer write may replace it with the engine's own title.
    sessionsDb.createAppSession('app-unlocked', 'claude', '/workspace/demo-project', 'first sentence name');
    sessionsDb.assignProviderSessionId('app-unlocked', 'prov-unlocked');
    sessionsDb.createSession('prov-unlocked', 'claude', '/workspace/demo-project', 'Engine title');

    assert.equal(sessionsDb.getSessionById('app-unlocked')?.custom_name, 'Engine title');
    assert.equal(sessionsDb.getSessionById('app-unlocked')?.name_locked, 0);

    // After the user renamed the session the lock is set; engine titles no
    // longer win, in either upsert branch.
    sessionsDb.updateSessionCustomName('app-unlocked', 'My own name', { lockName: true });

    sessionsDb.createSession('prov-unlocked', 'claude', '/workspace/demo-project', 'Newer engine title');
    assert.equal(sessionsDb.getSessionById('app-unlocked')?.custom_name, 'My own name');

    // ON CONFLICT branch: the app row has no provider id yet, so indexing
    // under its own id lands there.
    sessionsDb.createAppSession('app-locked', 'claude', '/workspace/demo-project', 'first sentence name');
    sessionsDb.updateSessionCustomName('app-locked', 'Renamed early', { lockName: true });
    sessionsDb.createSession('app-locked', 'claude', '/workspace/demo-project', 'Engine title');

    assert.equal(sessionsDb.getSessionById('app-locked')?.custom_name, 'Renamed early');
  });
});

test('updateSessionCustomName only locks when asked', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-codex-upgrade', 'codex', '/workspace/demo-project', 'Untitled Codex Session');

    // The synchronizer's fallback-name upgrade must not mark the row as
    // user-renamed — the engine title has to stay followable.
    sessionsDb.updateSessionCustomName('session-codex-upgrade', 'Engine title');
    assert.equal(sessionsDb.getSessionById('session-codex-upgrade')?.name_locked, 0);

    sessionsDb.updateSessionCustomName('session-codex-upgrade', 'Renamed', { lockName: true });
    assert.equal(sessionsDb.getSessionById('session-codex-upgrade')?.name_locked, 1);
  });
});

test('createForkedSession locks the name only when the user typed one', async () => {
  await withIsolatedDatabase(() => {
    const baseInput = {
      sessionId: 'unused',
      provider: 'claude',
      projectPath: '/workspace/demo-project',
      customName: 'Fork name',
      providerSessionId: 'prov-fork',
      jsonlPath: '/transcripts/fork.jsonl',
      forkedFromSessionId: 'source-session',
      model: null,
      effort: null,
    } as const;

    sessionsDb.createForkedSession({ ...baseInput, sessionId: 'fork-user-title', nameLocked: true });
    sessionsDb.createForkedSession({ ...baseInput, sessionId: 'fork-auto-title', nameLocked: false });

    assert.equal(sessionsDb.getSessionById('fork-user-title')?.name_locked, 1);
    assert.equal(sessionsDb.getSessionById('fork-auto-title')?.name_locked, 0);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});

test('automatic names only change the matching unlocked active native session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('auto-title', 'codex', '/workspace/title', 'Original');
    sessionsDb.assignProviderSessionId('auto-title', 'thread-a');
    const before = sessionsDb.getSessionById('auto-title')!;
    assert.equal(sessionsDb.applyAutomaticSessionName('auto-title', 'codex', 'thread-a', '排查重复消息'), true);
    assert.equal(sessionsDb.getSessionById('auto-title')?.custom_name, '排查重复消息');
    assert.equal(sessionsDb.getSessionById('auto-title')?.updated_at, before.updated_at);
    for (const [provider, nativeId] of [['claude', 'thread-a'], ['codex', 'thread-b']]) {
      assert.equal(sessionsDb.applyAutomaticSessionName('auto-title', provider, nativeId, 'Wrong'), false);
    }
    sessionsDb.updateSessionIsArchived('auto-title', true);
    assert.equal(sessionsDb.applyAutomaticSessionName('auto-title', 'codex', 'thread-a', 'Archived'), false);
    sessionsDb.updateSessionIsArchived('auto-title', false);
    sessionsDb.updateSessionCustomName('auto-title', 'My title', { lockName: true });
    assert.equal(sessionsDb.applyAutomaticSessionName('auto-title', 'codex', 'thread-a', 'Overwrite'), false);
    assert.equal(sessionsDb.getSessionById('auto-title')?.custom_name, 'My title');
    assert.equal(sessionsDb.applyAutomaticSessionName('missing', 'codex', 'thread-a', 'Missing'), false);
  });
});

test('auto_title_status persists one-shot outcomes and migration marks pre-existing named antigravity sessions as legacy', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('agy-1', 'antigravity', '/workspace/agy', '首句');
    sessionsDb.assignProviderSessionId('agy-1', 'native-1');
    assert.equal(sessionsDb.getSessionById('agy-1')?.auto_title_status, null);
    assert.equal(sessionsDb.getAutoTitleStatusByProviderSessionId('antigravity', 'native-1'), null);

    assert.equal(sessionsDb.markAutoTitleStatus('agy-1', 'antigravity', 'native-1', 'failed'), true);
    assert.equal(sessionsDb.getAutoTitleStatusByProviderSessionId('antigravity', 'native-1'), 'failed');
    // Once settled, status must not be overwritten.
    assert.equal(sessionsDb.markAutoTitleStatus('agy-1', 'antigravity', 'native-1', 'generated'), false);
    assert.equal(sessionsDb.getAutoTitleStatusByProviderSessionId('antigravity', 'native-1'), 'failed');

    // A user-locked session with NULL status also refuses status writes.
    sessionsDb.createAppSession('agy-locked', 'antigravity', '/workspace/agy', '手动改名');
    sessionsDb.assignProviderSessionId('agy-locked', 'native-locked');
    sessionsDb.updateSessionCustomName('agy-locked', '手动改名', { lockName: true });
    assert.equal(sessionsDb.markAutoTitleStatus('agy-locked', 'antigravity', 'native-locked', 'generated'), false);
    assert.equal(sessionsDb.getSessionById('agy-locked')?.auto_title_status, null);

    // Simulate upgrading a legacy database that did not yet have auto_title_status.
    sessionsDb.createAppSession('agy-old-named', 'antigravity', '/workspace/agy', 'Legacy English Title');
    sessionsDb.assignProviderSessionId('agy-old-named', 'native-old-named');
    sessionsDb.createAppSession('agy-old-placeholder', 'antigravity', '/workspace/agy', 'Untitled Antigravity Session');
    sessionsDb.assignProviderSessionId('agy-old-placeholder', 'native-old-placeholder');
    sessionsDb.createAppSession('claude-old', 'claude', '/workspace/agy', 'Claude Title');
    sessionsDb.assignProviderSessionId('claude-old', 'claude-native-1');

    getConnection().exec('ALTER TABLE sessions DROP COLUMN auto_title_status');
    closeConnection();
    await initializeDatabase();

    assert.equal(sessionsDb.getSessionById('agy-old-named')?.auto_title_status, 'legacy');
    assert.equal(sessionsDb.getSessionById('agy-old-placeholder')?.auto_title_status, null);
    assert.equal(sessionsDb.getSessionById('claude-old')?.auto_title_status, null);
  });
});

test('applySessionTitle enforces full title_source precedence, same-rank rules, Bot protection, and emits [SessionTitle] logs', async (t) => {
  await withIsolatedDatabase(() => {
    const infoLogs: string[] = [];
    const originalInfo = console.info;
    t.after(() => { console.info = originalInfo; });
    console.info = (...args: unknown[]) => {
      infoLogs.push(args.map((a) => String(a)).join(' '));
    };

    // placeholder -> content -> engine -> ai -> engine_user -> user
    sessionsDb.createAppSession('prio-1', 'antigravity', '/workspace/prio', 'New Session');
    assert.equal(sessionsDb.getSessionById('prio-1')?.title_source, 'placeholder');

    const r1 = sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: '首句兜底', source: 'content', caller: 'test-content' });
    assert.equal(r1.applied, true);
    assert.equal(sessionsDb.getSessionById('prio-1')?.title_source, 'content');

    // Same-rank content stays sticky.
    const r2 = sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: '第二句兜底', source: 'content', caller: 'test-content' });
    assert.equal(r2.applied, false);
    assert.equal(r2.reason, 'same_rank_sticky');
    assert.equal(sessionsDb.getSessionById('prio-1')?.custom_name, '首句兜底');

    // engine beats content and same-rank engine updates freely.
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'Native v1', source: 'engine', caller: 'sync:antigravity' }).applied, true);
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'Native v2', source: 'engine', caller: 'sync:antigravity' }).applied, true);
    assert.equal(sessionsDb.getSessionById('prio-1')?.custom_name, 'Native v2');

    // ai beats engine, stays sticky against ai, and blocks engine rollback.
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: '中文 AI 标题', source: 'ai', caller: 'antigravity-title' }).applied, true);
    const rEngineBlocked = sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'Native v3', source: 'engine', caller: 'sync:antigravity' });
    assert.equal(rEngineBlocked.applied, false);
    assert.equal(rEngineBlocked.reason, 'lower_rank_blocked');
    const rAiSticky = sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: '另一个 AI 标题', source: 'ai', caller: 'antigravity-title' });
    assert.equal(rAiSticky.applied, false);
    assert.equal(rAiSticky.reason, 'same_rank_sticky');
    assert.equal(sessionsDb.getSessionById('prio-1')?.custom_name, '中文 AI 标题');

    // engine_user beats ai and updates same-rank freely.
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'CLI Manual 1', source: 'engine_user', caller: 'sync:claude' }).applied, true);
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'CLI Manual 2', source: 'engine_user', caller: 'sync:claude' }).applied, true);
    assert.equal(sessionsDb.getSessionById('prio-1')?.custom_name, 'CLI Manual 2');

    // user beats engine_user, syncs name_locked=1, and blocks engine_user.
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'App Manual', source: 'user', caller: 'user-rename' }).applied, true);
    assert.equal(sessionsDb.getSessionById('prio-1')?.name_locked, 1);
    const rEngUserBlocked = sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'CLI Manual 3', source: 'engine_user', caller: 'sync:claude' });
    assert.equal(rEngUserBlocked.applied, false);
    assert.equal(rEngUserBlocked.reason, 'locked_by_user');
    assert.equal(sessionsDb.getSessionById('prio-1')?.custom_name, 'App Manual');

    // Bot session with seeded `content` title refuses `engine`, accepts `ai`.
    sessionsDb.createAppSession('bot-sess', 'antigravity', '/workspace/prio', 'New Session');
    getConnection().prepare(`UPDATE sessions SET bot_id = 'bot-1' WHERE session_id = 'bot-sess'`).run();
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'bot-sess', name: '发布检查清单', source: 'content', caller: 'bot-seed-title', expectedBotId: 'bot-1' }).applied, true);
    const rBotBlocked = sessionsDb.applySessionTitle({ sessionId: 'bot-sess', name: 'English Auto Title', source: 'engine', caller: 'sync:antigravity' });
    assert.equal(rBotBlocked.applied, false);
    assert.equal(rBotBlocked.reason, 'bot_owns_title');
    assert.equal(sessionsDb.applySessionTitle({ sessionId: 'bot-sess', name: '每周发布清单检查', source: 'ai', caller: 'bot-title', expectedBotId: 'bot-1' }).applied, true);
    assert.equal(sessionsDb.getSessionById('bot-sess')?.custom_name, '每周发布清单检查');

    // Explicit user rename to a placeholder string must still be honored and locked.
    sessionsDb.createAppSession('user-ph', 'antigravity', '/workspace/prio', '中文 AI 标题');
    const rUserPh = sessionsDb.applySessionTitle({ sessionId: 'user-ph', name: 'New Session', source: 'user', caller: 'user-rename' });
    assert.equal(rUserPh.applied, true);
    assert.equal(sessionsDb.getSessionById('user-ph')?.custom_name, 'New Session');
    assert.equal(sessionsDb.getSessionById('user-ph')?.title_source, 'user');
    assert.equal(sessionsDb.getSessionById('user-ph')?.name_locked, 1);

    // Repeated identical rejections are deduplicated so periodic syncs do not spam logs.
    const rejectedCountBefore = infoLogs.filter((line) => line.includes('session=prio-1') && line.includes('reason=locked_by_user')).length;
    assert.equal(rejectedCountBefore, 1);
    sessionsDb.applySessionTitle({ sessionId: 'prio-1', name: 'CLI Manual 3', source: 'engine_user', caller: 'sync:claude' });
    const rejectedCountAfter = infoLogs.filter((line) => line.includes('session=prio-1') && line.includes('reason=locked_by_user')).length;
    assert.equal(rejectedCountAfter, 1);

    assert.ok(infoLogs.some((line) => line.includes('[SessionTitle]') && line.includes('action=applied') && line.includes('caller=antigravity-title')));
    assert.ok(infoLogs.some((line) => line.includes('[SessionTitle]') && line.includes('action=rejected') && line.includes('reason=lower_rank_blocked')));
    assert.ok(infoLogs.some((line) => line.includes('[SessionTitle]') && line.includes('action=rejected') && line.includes('reason=locked_by_user')));
    assert.ok(infoLogs.some((line) => line.includes('[SessionTitle]') && line.includes('action=rejected') && line.includes('reason=bot_owns_title')));
  });
});

test('title_source migration backfills legacy rows accurately', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    db.exec(`INSERT OR IGNORE INTO projects (project_id, project_path) VALUES ('proj-w', '/w')`);
    db.exec(`
      INSERT INTO sessions (session_id, provider, provider_session_id, custom_name, name_locked, auto_title_status, bot_id, project_path, isArchived)
      VALUES
        ('mig-user', 'antigravity', 'n1', '手动', 1, NULL, NULL, '/w', 0),
        ('mig-ai', 'antigravity', 'n2', '中文标题', 0, 'generated', NULL, '/w', 0),
        ('mig-legacy', 'antigravity', 'n3', '旧标题', 0, 'legacy', NULL, '/w', 0),
        ('mig-bot', 'claude', 'n4', 'Bot 标题', 0, NULL, 'bot-1', '/w', 0),
        ('mig-engine', 'codex', 'n5', 'Codex Thread', 0, NULL, NULL, '/w', 0),
        ('mig-placeholder', 'codex', 'n6', 'Untitled Codex Session', 0, NULL, NULL, '/w', 0);
    `);

    db.exec('ALTER TABLE sessions DROP COLUMN title_source');
    closeConnection();
    await initializeDatabase();

    assert.equal(sessionsDb.getSessionById('mig-user')?.title_source, 'user');
    assert.equal(sessionsDb.getSessionById('mig-ai')?.title_source, 'ai');
    assert.equal(sessionsDb.getSessionById('mig-legacy')?.title_source, 'ai');
    assert.equal(sessionsDb.getSessionById('mig-bot')?.title_source, 'ai');
    assert.equal(sessionsDb.getSessionById('mig-engine')?.title_source, 'engine');
    assert.equal(sessionsDb.getSessionById('mig-placeholder')?.title_source, 'placeholder');
  });
});

test('getLatestProjectSelection reads the newest session of that provider in the project', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('session-old', 'claude', project, 'Old', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.createSession('session-new', 'claude', project, 'New', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    sessionsDb.createSession('session-codex', 'codex', project, 'Codex', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z');
    sessionsDb.createSession('session-other', 'claude', '/workspace/other', 'Other', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
    sessionsDb.setSessionModel('session-old', 'sonnet');
    sessionsDb.setSessionModel('session-new', 'opus');
    sessionsDb.setSessionEffort('session-new', 'high');
    sessionsDb.setSessionPermissionMode('session-new', 'acceptEdits');
    sessionsDb.setSessionModel('session-codex', 'gpt-5.4');
    sessionsDb.setSessionModel('session-other', 'haiku');

    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: 'opus',
      effort: 'high',
      permission_mode: 'acceptEdits',
    });
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'cursor'), null);

    sessionsDb.updateSessionIsArchived('session-new', true);
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'claude')?.model, 'sonnet');
  });
});

test('a fork keeps the permission mode of the session it was branched from', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createForkedSession({
      sessionId: 'fork', provider: 'claude', projectPath: '/workspace/demo-project', customName: 'Fork',
      providerSessionId: 'native-fork', jsonlPath: '/transcripts/fork.jsonl', forkedFromSessionId: 'source',
      model: 'opus', effort: 'high', permissionMode: 'plan', nameLocked: true,
    });
    assert.equal(sessionsDb.getSessionById('fork')?.permission_mode, 'plan');
  });
});
