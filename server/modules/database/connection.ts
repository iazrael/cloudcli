/**
 * Database connection management.
 *
 * Owns the single SQLite connection used across all repositories.
 * Handles path resolution, directory creation, legacy database migration,
 * and eager app_config bootstrap so the auth middleware can read the
 * JWT secret before the full schema is applied.
 *
 * Consumers should never create their own Database instance — they use
 * `getConnection()` to obtain the shared singleton.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import Database from 'better-sqlite3';

import { APP_CONFIG_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/**
 * Returns true when `dbPath` refers to an in-memory SQLite database
 * (`:memory:`, empty string, or `file:` URI with `mode=memory`).
 *
 * In-memory paths must skip filesystem directory creation, legacy DB file
 * migration (which would otherwise copy `auth.db` to a literal `:memory:` file
 * in the current working directory), and WAL journal mode.
 */
export function isInMemoryDatabasePath(dbPath: string): boolean {
  const trimmed = dbPath.trim();
  if (!trimmed || trimmed === ':memory:') {
    return true;
  }
  return (
    trimmed.startsWith('file::memory:')
    || (trimmed.startsWith('file:') && /[?&]mode=memory(?:&|$)/i.test(trimmed))
  );
}

/**
 * Resolves the database file path from environment or falls back
 * to the legacy location inside the server/database/ folder.
 *
 * Priority:
 *   1. DATABASE_PATH environment variable (set by cli.js or load-env-vars.js)
 *   2. Legacy path: server/database/auth.db
 */
function resolveDatabasePath(): string {
    // process.env.DATABASE_PATH is set by load-env-vars.js to either the .env value or a default(~/.cloudcli/auth.db) in the user's home directory. 
    return process.env.DATABASE_PATH || resolveLegacyDatabasePath();
}

/**
 * Resolves the legacy database path (always inside server/database/).
 * Used for the one-time migration to the new external location.
 */
function resolveLegacyDatabasePath(): string {
  const serverDir = path.resolve(__dirname, '..', '..', '..');
  return path.join(serverDir, 'database', 'auth.db');
}

// ---------------------------------------------------------------------------
// Directory & migration helpers
// ---------------------------------------------------------------------------

function ensureDatabaseDirectory(dbPath: string): void {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log('Created database directory:', dir);
  }
}

/**
 * If the database was moved to an external location (e.g. ~/.cloudcli/)
 * but the user still has a legacy auth.db inside the install directory,
 * copy it to the new location as a one-time migration.
 */
function migrateLegacyDatabase(targetPath: string): void {
  const legacyPath = resolveLegacyDatabasePath();

  if (targetPath === legacyPath) return;
  if (fs.existsSync(targetPath)) return;
  if (!fs.existsSync(legacyPath)) return;

  try {
    fs.copyFileSync(legacyPath, targetPath);
    console.log('Migrated legacy database', { from: legacyPath, to: targetPath });


    // copy the write-ahead log and shared memory files (auth.db-wal, auth.db-shm) if they exist, to preserve any uncommitted transactions
    for (const suffix of ['-wal', '-shm']) {
      const src = legacyPath + suffix;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, targetPath + suffix);
      }
    }
  } catch (err: any) {
    console.error('Could not migrate legacy database', { error: err.message });
  }
}


// ---------------------------------------------------------------------------
// Singleton connection
// ---------------------------------------------------------------------------

let instance: Database.Database | null = null;
const connectionCloseListeners = new Set<() => void>();

/**
 * Registers a cleanup callback invoked whenever `closeConnection()` runs
 * (used by ephemeral in-memory companion sandboxes such as Bot memory).
 */
export function onConnectionClosed(listener: () => void): () => void {
  connectionCloseListeners.add(listener);
  return () => {
    connectionCloseListeners.delete(listener);
  };
}

/**
 * Returns the shared database connection, creating it on first call.
 *
 * The first invocation:
 *   1. Resolves the target database path
 *   2. Ensures the parent directory exists (file-backed paths only)
 *   3. Migrates from the legacy install-directory path if needed (file-backed paths only)
 *   4. Opens the SQLite connection
 *   5. Eagerly creates the app_config table (auth reads JWT secret at import time)
 *   6. Logs the database location
 */
export function getConnection(): Database.Database {
  if (instance) return instance;

  const dbPath = resolveDatabasePath();
  const inMemory = isInMemoryDatabasePath(dbPath);

  if (!inMemory) {
    ensureDatabaseDirectory(dbPath);
    migrateLegacyDatabase(dbPath);
  }

  instance = new Database(dbPath);

  // WAL lets multi-session and managed-MCP writers overlap instead of
  // serializing on the rollback journal; busy_timeout waits out transient
  // write locks (5s) rather than surfacing SQLITE_BUSY to callers.
  if (!inMemory) {
    try {
      instance.pragma('journal_mode = WAL');
    } catch (err: any) {
      // WAL can fail on read-only or WAL-hostile filesystems — keep the
      // connection usable in rollback-journal mode instead of dying here.
      console.warn('Could not enable WAL journal mode', { path: dbPath, error: err.message });
    }
  }
  instance.pragma('busy_timeout = 5000');

  // app_config must exist immediately — the auth middleware reads
  // the JWT secret at module-load time, before initializeDatabase() runs.
  instance.exec(APP_CONFIG_TABLE_SCHEMA_SQL);

  return instance;
}

/**
 * Returns the resolved database file path without opening a connection.
 * Useful for diagnostics and CLI status commands.
 */
export function getDatabasePath(): string {
  return resolveDatabasePath();
}

/**
 * Whether the shared connection already exists. Read paths that can
 * legitimately run before/without `initializeDatabase` (provider history
 * readers exercised by DB-less tests) consult this to skip their lookups
 * rather than calling `getConnection` and spinning up a database file as a
 * side effect.
 */
export function hasConnection(): boolean {
  return instance !== null;
}

/**
 * Closes the database connection and clears the singleton.
 * Primarily used for graceful shutdown or testing.
 */
export function closeConnection(): void {
  if (instance) {
    instance.close();
    instance = null;
    console.log('Database connection closed');
  }
  for (const listener of connectionCloseListeners) {
    try {
      listener();
    } catch (error) {
      console.warn('Database connection close listener failed:', error);
    }
  }
}
