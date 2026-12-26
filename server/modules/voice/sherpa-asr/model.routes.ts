import express from 'express';

import { userDb } from '@/modules/database/index.js';
import { asyncHandler, getSecureSameOriginRequestOrigin } from '@/shared/utils.js';

import { localAsr } from './local-asr.service.js';

function isOwner(request: express.Request) {
  const principal = (request as express.Request & { user?: { id?: number | string } }).user?.id;
  const owner = userDb.getFirstUser()?.id;
  return owner != null && principal != null && String(principal) === String(owner);
}

/** Mounted behind the existing authenticated router; only the appliance's primary account may manage weights. */
export const asrModelRoutes = express.Router();
asrModelRoutes.get(
  '/model',
  asyncHandler(async (request, response) => {
    const status = await localAsr.status();
    // Only the model administrator needs cross-account activity for the switch controls.
    response.json({ ...status, active: isOwner(request) ? status.active : undefined });
  }),
);
asrModelRoutes.post(
  '/model/:action',
  asyncHandler(async (request, response) => {
    if (!getSecureSameOriginRequestOrigin(request.headers)) {
      response.status(403).json({ error: 'origin-required' });
      return;
    }
    if (!isOwner(request)) {
      response.status(403).json({ error: 'owner-required' });
      return;
    }
    if (!request.is('application/json')) {
      response.status(415).json({ error: 'json-required' });
      return;
    }
    try {
      const selected: unknown = request.body?.modelId;
      if (selected !== undefined && typeof selected !== 'string') {
        response.status(400).json({ error: 'unknown-model' });
        return;
      }
      response.json(await localAsr.command(String(request.params.action), selected));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      response
        .status(['unknown-action', 'unknown-model'].includes(code) ? 400 : 409)
        .json({ error: ['busy', 'unsupported', 'unknown-action', 'unknown-model'].includes(code) ? code : 'action-failed' });
    }
  }),
);
