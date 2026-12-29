import express from 'express';

import { isFirstActiveUser } from '@/modules/user/index.js';
import { asyncHandler, getSecureSameOriginRequestOrigin } from '@/shared/utils.js';

import { reportHub, type ReportHub } from './sherpa-tts/report-hub.js';
import { localTts, type LocalTts } from './sherpa-tts/local-tts.js';

const DELIVERY_ACK_PHASES = new Set(['playing', 'ended', 'error']);

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

type VoiceRoutesDeps = {
  localTts: Pick<LocalTts, 'status' | 'command' | 'synthesize' | 'claimReportAudio'>;
  reportHub: Pick<ReportHub, 'register' | 'pulse' | 'poll' | 'leave' | 'ack'>;
  isFirstActiveUser: typeof isFirstActiveUser;
};

/**
 * Creates the authenticated local-TTS router. Used by `voiceRoutes` and
 * `server/modules/voice/tests/` for isolated route validation tests.
 */
export function createVoiceRoutes(
  deps: VoiceRoutesDeps = { localTts, reportHub, isFirstActiveUser },
): express.Router {
  const router = express.Router();

  router.get(
    '/local-tts/status',
    asyncHandler(async (_req, res) => {
      res.set('Cache-Control', 'no-store').json(await deps.localTts.status());
    }),
  );

  router.use('/local-tts', (req, res, next) => {
    if (!getSecureSameOriginRequestOrigin(req.headers)) {
      res.status(403).json({ error: 'origin-required' });
      return;
    }
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'json-required' });
      return;
    }
    next();
  });

  router.post(
    '/local-tts/model/:action',
    asyncHandler(async (req, res) => {
      if (!deps.isFirstActiveUser((req as express.Request & { user?: { id?: number | string } }).user?.id)) {
        res.status(403).json({ error: 'owner-required' });
        return;
      }
      try {
        res.json(await deps.localTts.command(String(req.params.action), req.body?.modelId));
      } catch (e) {
        const code = e instanceof Error ? e.message : '';
        res
          .status(code === 'unknown-action' ? 400 : 409)
          .json({ error: code === 'busy' ? 'busy' : 'action-failed' });
      }
    }),
  );

  router.post(
    '/local-tts/speech',
    asyncHandler(async (req, res) => {
      const { text, sid } = req.body ?? {};
      if (typeof text !== 'string' || !Number.isInteger(sid)) {
        res.status(400).json({ error: 'invalid-input' });
        return;
      }
      const ctl = new AbortController();
      const abort = () => ctl.abort();
      res.once('close', abort);
      try {
        const wav = await deps.localTts.synthesize(text, sid, ctl.signal);
        if (!ctl.signal.aborted) res.set('Cache-Control', 'no-store').type('audio/wav').send(wav);
      } catch (e) {
        const error = e instanceof Error ? e.message : '';
        if (!ctl.signal.aborted) {
          res.status(['invalid-input', 'unsupported-text'].includes(error) ? 400 : error === 'busy' ? 429 : 503).json({
            error: ['invalid-input', 'unsupported-text', 'busy', 'model-not-ready'].includes(error) ? error : 'synthesis-failed',
          });
        }
      } finally {
        res.off('close', abort);
      }
    }),
  );

  router.post(
    '/local-tts/delivery/:action',
    asyncHandler(async (req, res) => {
      const owner = Number((req as express.Request & { user?: { id?: number | string } }).user?.id);
      if (!Number.isSafeInteger(owner) || owner < 1) {
        res.sendStatus(401);
        return;
      }
      const body = req.body ?? {};
      const client = readNonEmptyString(body.client);
      const id = readNonEmptyString(body.id);
      const phase = typeof body.phase === 'string' && DELIVERY_ACK_PHASES.has(body.phase) ? body.phase : null;
      const sid = body.sid;
      const interacted = body.interacted === true;

      const ctl = new AbortController();
      const close = () => ctl.abort();
      res.once('close', close);
      res.set('Cache-Control', 'no-store');
      try {
        switch (req.params.action) {
          case 'register':
            res.json({ client: deps.reportHub.register(owner) });
            return;
          case 'pulse':
            if (!client) {
              res.status(400).json({ error: 'invalid-input' });
              return;
            }
            deps.reportHub.pulse(owner, client, interacted);
            res.sendStatus(204);
            return;
          case 'poll':
            if (!client) {
              res.status(400).json({ error: 'invalid-input' });
              return;
            }
            res.json({ offer: await deps.reportHub.poll(owner, client, interacted, ctl.signal) });
            return;
          case 'leave':
            if (!client) {
              res.status(400).json({ error: 'invalid-input' });
              return;
            }
            deps.reportHub.leave(owner, client);
            res.sendStatus(204);
            return;
          case 'ack':
            if (!client || !id || !phase) {
              res.status(400).json({ error: 'invalid-input' });
              return;
            }
            deps.reportHub.ack(owner, client, id, phase);
            res.sendStatus(204);
            return;
          case 'claim': {
            if (!client || !id || !Number.isInteger(sid)) {
              res.status(400).json({ error: 'invalid-input' });
              return;
            }
            const wav = await deps.localTts.claimReportAudio(owner, client, id, sid, ctl.signal);
            if (!ctl.signal.aborted) res.type('audio/wav').send(wav);
            return;
          }
          default:
            res.sendStatus(404);
        }
      } catch (error) {
        if (!ctl.signal.aborted) {
          res.status(409).json({
            error: error instanceof Error && error.message === 'unsupported-text' ? 'unsupported-text' : 'unavailable',
          });
        }
      } finally {
        res.off('close', close);
      }
    }),
  );

  return router;
}

/** Used by `server/modules/voice/index.ts` to mount authenticated local TTS endpoints. No URL, filesystem path or key is accepted from clients. */
export const voiceRoutes = createVoiceRoutes();
