import express, { type RequestHandler } from 'express';

import { createApiSuccessResponse } from '@/shared/utils.js';

import type { PreviewGrants } from './local-proxy.service.js';

/** Main listener: only an authenticated ticket issuer, never an upstream response. */
export function createLocalProxyRouter(authenticate: RequestHandler, grants: PreviewGrants): express.Router {
  const router = express.Router();
  router.post('/tickets', authenticate, express.json({ limit: '16kb' }), (req, res) => {
    const { user, authExpiresAt } = req as express.Request & {
      user?: { id: number | string };
      authExpiresAt?: number;
    };
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.json(
      createApiSuccessResponse(
        grants.mint(req.body?.url, String(user?.id ?? ''), Number(authExpiresAt) * 1000),
      ),
    );
  });
  router.use((_req, res) => {
    res.sendStatus(404);
  });
  return router;
}
