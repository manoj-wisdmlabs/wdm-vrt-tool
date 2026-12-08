'use strict';

const { Router } = require('express');
const { validate } = require('../middleware/validate');
const { requireToken } = require('../middleware/auth');
const s = require('../validators/vrt.schemas');

function createApiRouter({ vrt, jobs, config }) {
  const r = Router();
  r.use(requireToken(config.auth.apiToken));

  // Before / After (per environment)
  r.post(
    '/vrt/before-after/:env/before',
    validate({ params: s.beforeAfterParams, query: s.waitQuery, body: (req) => s.beforeBody(req.params.env) }),
    vrt.before,
  );
  r.post(
    '/vrt/before-after/:env/after',
    validate({ params: s.beforeAfterParams, query: s.waitQuery, body: (req) => s.afterBody(req.params.env) }),
    vrt.after,
  );
  r.get('/vrt/before-after/:env/:siteId', validate({ params: s.siteEnvParams }), vrt.beforeAfterState);
  r.delete('/vrt/before-after/:env/:siteId', validate({ params: s.siteEnvParams }), vrt.beforeAfterReset);

  // Staging vs Live
  r.post('/vrt/compare', validate({ query: s.waitQuery, body: s.compareBody }), vrt.compare);
  r.get('/vrt/compare/:siteId', validate({ params: s.siteIdParams }), vrt.compareState);
  r.delete('/vrt/compare/:siteId', validate({ params: s.siteIdParams }), vrt.compareReset);

  // Daily monitoring
  r.post('/vrt/daily', validate({ query: s.waitQuery, body: s.dailyBody }), vrt.dailyRun);
  r.get('/vrt/daily/:siteId', validate({ params: s.siteIdParams, query: s.dailyHistoryQuery }), vrt.dailyHistory);
  r.post('/vrt/daily/:siteId/reference', validate({ params: s.siteIdParams, body: s.referenceBody }), vrt.dailySetReference);
  r.delete('/vrt/daily/:siteId', validate({ params: s.siteIdParams }), vrt.dailyReset);

  // Storage usage (Cloudinary plan limits)
  r.get('/usage', vrt.usage);

  // Site offboarding
  r.delete('/sites/:siteId', validate({ params: s.siteIdParams }), vrt.purgeSite);

  // Jobs
  r.get('/jobs', validate({ query: s.jobListQuery }), jobs.list);
  r.get('/jobs/:jobId', validate({ params: s.jobParams }), jobs.get);

  return r;
}

module.exports = { createApiRouter };
