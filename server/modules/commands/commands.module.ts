import * as fs from 'node:fs/promises';
import os from 'node:os';

import { sessionsDb } from '@/modules/database/index.js';
import { providerModelsService, providerTokenUsageService } from '@/modules/providers/index.js';
import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

import { createCommandsRouter } from './commands.routes.js';
import { createCommandsService } from './commands.service.js';

/** Shared custom Markdown command discovery & template expansion service. */
export const commandsService = createCommandsService({
  fileSystem: fs,
  homeDirectory: os.homedir,
});

/** Commands router assembled for the authenticated server mount. */
export const commandsRoutes = createCommandsRouter({
  fileSystem: fs,
  homeDirectory: os.homedir,
  commandsService,
  appRoot: findApplicationRoot(getModuleDirectory(import.meta.url)),
  // Lazy getters avoid eager ESM TDZ reads when websocket imports commands before providers finishes loading.
  get models() {
    return providerModelsService;
  },
  getSessionProvider: id => sessionsDb.getSessionById(id)?.provider,
  get tokenUsage() {
    return providerTokenUsageService;
  },
  runtime: {
    uptime: process.uptime,
    memoryUsage: process.memoryUsage,
    version: process.version,
    platform: process.platform,
    pid: process.pid,
  },
});
