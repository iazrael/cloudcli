import express from 'express';

import { AppError, createApiSuccessResponse } from '@/shared/utils.js';

import type { createKeepAwakeService } from './keep-awake.service.js';
import { SYSTEM_UPDATE_DISABLED } from './system.service.js';
import type { createSystemUpdateService } from './system.service.js';

/**
 * Creates thin system routes that delegate self-update and keep-awake settings to their services.
 * Installs that cannot update themselves keep answering an update request with HTTP 410.
 * Used by the system module to mount them, and by the keep-awake route tests with a fake-backed service.
 */
export function createSystemRouter(
  systemUpdateService: ReturnType<typeof createSystemUpdateService>,
  keepAwakeService: ReturnType<typeof createKeepAwakeService>,
): express.Router {
  const router = express.Router();

  router.get('/update/status', async (request, response, next) => {
    try {
      const refresh = request.query.refresh === '1' || request.query.refresh === 'true';
      response.json(await systemUpdateService.getStatus({ refresh }));
    } catch (error) {
      next(error);
    }
  });

  router.post('/update', async (request, response, next) => {
    try {
      const target: unknown = request.body?.target;
      if (target !== undefined && (typeof target !== 'string' || target.length > 64 || !/^[0-9a-f.]+$/.test(target))) {
        throw new AppError('Invalid update target', { code: 'INVALID_UPDATE_TARGET', statusCode: 400 });
      }
      const { supported } = await systemUpdateService.getStatus();
      if (!supported) {
        response.status(410).json(SYSTEM_UPDATE_DISABLED);
        return;
      }
      response.status(202).json({ success: true, ...(await systemUpdateService.startUpdate(target)) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/keep-awake', (_request, response) => {
    response.json(createApiSuccessResponse(keepAwakeService.getStatus()));
  });

  router.put('/keep-awake', (request, response, next) => {
    try {
      const enabled = (request.body as { enabled?: unknown } | undefined)?.enabled;
      if (typeof enabled !== 'boolean') {
        throw new AppError('"enabled" must be true or false', {
          code: 'INVALID_KEEP_AWAKE_SETTING',
          statusCode: 400,
        });
      }
      response.json(createApiSuccessResponse(keepAwakeService.setEnabled(enabled)));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
