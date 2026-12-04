import { Router } from 'express';
import { checkForUpdates, getUpdateJobState, startApplyUpdate } from '../updater/service.js';

export const updaterRouter = Router();

updaterRouter.get('/check', async (req, res, next) => {
  try {
    const force = req.query.force === '1' || req.query.force === 'true';
    const result = await checkForUpdates(force);
    res.json({ update: result, job: getUpdateJobState() });
  } catch (err) {
    next(err);
  }
});

updaterRouter.get('/status', (_req, res) => {
  res.json({ job: getUpdateJobState() });
});

updaterRouter.post('/apply', async (_req, res, next) => {
  try {
    const job = await startApplyUpdate();
    res.json({ job });
  } catch (err) {
    next(err);
  }
});
