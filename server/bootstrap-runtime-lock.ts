// Acquire the single-instance database runtime lock immediately after load-env.ts
// and before any feature module (notably auth middleware) opens SQLite at import time.
// The `exit` hook synchronously releases the lock right after `closeConnection()` and
// `process.exit(...)` during graceful shutdown or startup failure.
import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

import {
  acquireDatabaseRuntimeLock,
  DatabaseRuntimeLockError,
} from './modules/database/index.js';

const appRoot = findApplicationRoot(getModuleDirectory(import.meta.url));
const configuredPort = Number.parseInt(process.env.SERVER_PORT || '3001', 10);

try {
  const runtimeLock = acquireDatabaseRuntimeLock({
    port: Number.isFinite(configuredPort) ? configuredPort : undefined,
    appRoot,
  });
  process.once('exit', () => {
    runtimeLock.release();
  });
} catch (error) {
  if (error instanceof DatabaseRuntimeLockError) {
    console.error(`[ERROR] ${error.message}`);
  } else {
    console.error('[ERROR] Failed to acquire database runtime lock:', error);
  }
  process.exit(1);
}
