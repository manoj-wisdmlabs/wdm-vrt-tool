'use strict';

const { ok } = require('../lib/response');
const { serializeJob } = require('../jobs/jobQueue');
const { NotFoundError } = require('../lib/errors');

const FINISHED = new Set(['completed', 'failed']);

function createVrtController({ queue, beforeAfter, compare, daily, storage, keys, config }) {
  /**
   * Queue a job and answer 202 with the job handle, or, when `?wait=true`,
   * hold the request until the job finishes (falls back to 202 on timeout).
   */
  async function dispatch(req, res, spec) {
    const job = queue.enqueue(spec);
    res.location(`/api/v1/jobs/${job.id}`);
    if (req.valid.query?.wait) {
      const finished = await queue.waitFor(job.id, config.jobs.syncWaitTimeoutMs);
      if (finished && FINISHED.has(finished.status)) return ok(res, serializeJob(finished), 200);
    }
    return ok(res, serializeJob(job, { includeResult: false }), 202);
  }

  const siteMeta = (site, extra = {}) => ({ site_id: site.site_id, post_id: site.post_id ?? null, ...extra });

  return {
    async before(req, res) {
      const { env } = req.valid.params;
      const { site, options, callback_url: callbackUrl } = req.valid.body;
      return dispatch(req, res, {
        type: 'before_after.before',
        lockKeys: [`before-after:${site.site_id}:${env}`],
        meta: siteMeta(site, { env }),
        callbackUrl,
        handler: (ctx) => beforeAfter.captureBefore({ site, env, options }, ctx),
      });
    },

    async after(req, res) {
      const { env } = req.valid.params;
      const { site, options, callback_url: callbackUrl } = req.valid.body;
      // Fail fast with 409 instead of queueing a job that cannot succeed.
      await beforeAfter.assertBeforeExists(site.site_id, env);
      return dispatch(req, res, {
        type: 'before_after.after',
        lockKeys: [`before-after:${site.site_id}:${env}`],
        meta: siteMeta(site, { env }),
        callbackUrl,
        handler: (ctx) => beforeAfter.captureAfter({ site, env, options }, ctx),
      });
    },

    async beforeAfterState(req, res) {
      const { siteId, env } = req.valid.params;
      return ok(res, await beforeAfter.getState(siteId, env));
    },

    async beforeAfterReset(req, res) {
      const { siteId, env } = req.valid.params;
      await beforeAfter.reset(siteId, env);
      return ok(res, { site_id: siteId, env, deleted: true });
    },

    async compare(req, res) {
      const { site, options, callback_url: callbackUrl } = req.valid.body;
      return dispatch(req, res, {
        type: 'compare.staging_live',
        lockKeys: [`compare:${site.site_id}`],
        meta: siteMeta(site),
        callbackUrl,
        handler: (ctx) => compare.run({ site, options }, ctx),
      });
    },

    async compareState(req, res) {
      return ok(res, await compare.getState(req.valid.params.siteId));
    },

    async compareReset(req, res) {
      const { siteId } = req.valid.params;
      await compare.reset(siteId);
      return ok(res, { site_id: siteId, deleted: true });
    },

    async dailyRun(req, res) {
      const { sites, options, callback_url: callbackUrl } = req.valid.body;
      return dispatch(req, res, {
        type: 'daily',
        lockKeys: sites.map((s) => `daily:${s.site_id}`),
        meta: { site_ids: sites.map((s) => s.site_id) },
        callbackUrl,
        handler: (ctx) => daily.runMany({ sites, options }, ctx),
      });
    },

    async dailyHistory(req, res) {
      return ok(res, await daily.getHistory(req.valid.params.siteId, req.valid.query));
    },

    async dailySetReference(req, res) {
      return ok(res, await daily.setReference(req.valid.params.siteId, req.valid.body));
    },

    async dailyReset(req, res) {
      const { siteId } = req.valid.params;
      await daily.reset(siteId);
      return ok(res, { site_id: siteId, deleted: true });
    },

    /** Storage plan usage, so the plugin can warn before a limit (the storage secret never leaves this service). */
    async usage(req, res) {
      return ok(res, await storage.usage());
    },

    /** Remove every stored image for a site (offboarding). */
    async purgeSite(req, res) {
      const { siteId } = req.valid.params;
      await storage.deleteByPrefix(`${keys.site(siteId)}/`);
      return ok(res, { site_id: siteId, deleted: true });
    },
  };
}

function createJobController({ queue }) {
  return {
    get(req, res) {
      const job = queue.get(req.valid.params.jobId);
      if (!job) throw new NotFoundError('Job not found or expired', 'JOB_NOT_FOUND');
      return ok(res, serializeJob(job));
    },

    list(req, res) {
      const { status, site_id: siteId, type, limit } = req.valid.query;
      const jobs = queue.list({ status, siteId, type, limit }).map((j) => serializeJob(j, { includeResult: false }));
      return ok(res, { jobs, stats: queue.stats() });
    },
  };
}

module.exports = { createVrtController, createJobController };
