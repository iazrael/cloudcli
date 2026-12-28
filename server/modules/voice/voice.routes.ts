import express from 'express';

import { isFirstActiveUser } from '@/modules/user/index.js';
import { asyncHandler, getSecureSameOriginRequestOrigin } from '@/shared/utils.js';

import { reportHub, reportSynthesisBudget } from './sherpa-tts/report-hub.js';
import { localTts } from './sherpa-tts/local-tts.js';

/** Local authenticated speech endpoints. No URL, filesystem path or key is accepted from clients. */
export const voiceRoutes = express.Router();
voiceRoutes.get(
  '/local-tts/status',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'no-store').json(await localTts.status());
  }),
);
voiceRoutes.use('/local-tts', (req, res, next) => {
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
voiceRoutes.post(
  '/local-tts/model/:action',
  asyncHandler(async (req, res) => {
    if (!isFirstActiveUser((req as express.Request & { user?: { id?: number | string } }).user?.id)) {
      res.status(403).json({ error: 'owner-required' });
      return;
    }
    try {
      res.json(await localTts.command(String(req.params.action), req.body?.modelId));
    } catch (e) {
      const code = e instanceof Error ? e.message : '';
      res
        .status(code === 'unknown-action' ? 400 : 409)
        .json({ error: code === 'busy' ? 'busy' : 'action-failed' });
    }
  }),
);
voiceRoutes.post(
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
      const wav = await localTts.synthesize(text, sid, ctl.signal);
      if (!ctl.signal.aborted) res.set('Cache-Control', 'no-store').type('audio/wav').send(wav);
    } catch (e) {
      const error = e instanceof Error ? e.message : '';
      if (!ctl.signal.aborted)
        res.status(['invalid-input','unsupported-text'].includes(error) ? 400 : error === 'busy' ? 429 : 503).json({
          error: ['invalid-input', 'unsupported-text', 'busy', 'model-not-ready'].includes(error) ? error : 'synthesis-failed',
        });
    } finally {
      res.off('close', abort);
    }
  }),
);

voiceRoutes.post(
  '/local-tts/delivery/:action',
  asyncHandler(async (req, res) => {
    const owner = Number((req as express.Request & { user?: { id?: number | string } }).user?.id);
    if (!Number.isSafeInteger(owner) || owner < 1) {
      res.sendStatus(401);
      return;
    }
    const { client, id, sid, interacted, phase } = req.body ?? {};
    const ctl = new AbortController();
    const close = () => ctl.abort();
    res.once('close', close);
    res.set('Cache-Control', 'no-store');
    try {
      switch (req.params.action) {
        case 'register':
          res.json({ client: reportHub.register(owner) });
          return;
        case 'pulse':
          reportHub.pulse(owner, client, interacted === true);
          res.sendStatus(204);
          return;
        case 'poll':
          res.json({ offer: await reportHub.poll(owner, client, interacted === true, ctl.signal) });
          return;
        case 'leave':
          reportHub.leave(owner, client);
          res.sendStatus(204);
          return;
        case 'ack':
          reportHub.ack(owner, client, id, phase);
          res.sendStatus(204);
          return;
        case 'claim': {
          const receipt = reportHub.claim(owner, client, id);
          const sig = AbortSignal.any([ctl.signal, receipt.signal, AbortSignal.timeout(reportSynthesisBudget)]);
          const wav = await localTts.synthesize(receipt.text, sid, sig);
          if (!receipt.valid() || sig.aborted) throw Error('expired');
          res.type('audio/wav').send(wav);
          return;
        }
        default:
          res.sendStatus(404);
      }
    } catch (error) {
      if (!ctl.signal.aborted) res.status(409).json({ error: error instanceof Error && error.message==='unsupported-text' ? 'unsupported-text' : 'unavailable' });
    } finally {
      res.off('close', close);
    }
  }),
);
