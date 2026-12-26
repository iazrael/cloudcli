import express from 'express';

import { userDb } from '@/modules/database/index.js';
import { asyncHandler, getSecureSameOriginRequestOrigin } from '@/shared/utils.js';

import { localAsr } from './local-asr.service.js';

/** Mounted behind the existing authenticated router; only the appliance's primary account may manage weights. */
export const asrModelRoutes = express.Router();
asrModelRoutes.get(
  '/model',
  asyncHandler(async (_request, response) => {
    response.json(await localAsr.status());
  }),
);
asrModelRoutes.post(
  '/model/:action',
  asyncHandler(async (request, response) => {
    if (!getSecureSameOriginRequestOrigin(request.headers)) {
      response.status(403).json({ error: 'origin-required' });
      return;
    }
    const principal = (request as express.Request & { user?: { id?: number | string } }).user?.id;
    const owner = userDb.getFirstUser()?.id;
    if (owner == null || principal == null || String(principal) !== String(owner)) {
      response.status(403).json({ error: 'owner-required' });
      return;
    }
    if (!request.is('application/json')) {
      response.status(415).json({ error: 'json-required' });
      return;
    }
    try {
      response.json(await localAsr.command(String(request.params.action)));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      response
        .status(code === 'unknown-action' ? 400 : 409)
        .json({ error: ['busy', 'unsupported', 'unknown-action'].includes(code) ? code : 'action-failed' });
    }
  }),
);
