'use strict';

const { z } = require('zod');
const { sanitizeId } = require('../utils/url');
const { ISO_DATE } = require('../utils/date');

const MAX_URLS_PER_SITE = 200;
const MAX_SITES_PER_DAILY = 50;

const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'Must be an http(s) URL');

const siteId = z
  .union([z.string(), z.number()])
  .transform((v) => sanitizeId(v))
  .refine((v) => v.length > 0 && v.length <= 64, 'site_id must contain 1-64 of [a-z0-9_-]');

const credentials = z.object({ username: z.string().min(1), password: z.string() });

const pageEntry = z.string().trim().min(1).max(2048);

const thresholds = z
  .object({
    pass: z.number().min(0).max(100),
    fail: z.number().min(0).max(100),
  })
  .refine((t) => t.pass <= t.fail, 'thresholds.pass must be <= thresholds.fail');

const baseOptions = z
  .object({
    viewport: z.object({
      width: z.number().int().min(320).max(3840),
      height: z.number().int().min(320).max(2160),
    }),
    full_page: z.boolean(),
    wait_ms: z.number().int().min(0).max(30000),
    hide_selectors: z.array(z.string().min(1).max(200)).max(50),
    thresholds,
  })
  .partial();

const dailyOptions = baseOptions.extend({
  alert_threshold: z.number().min(0).max(100).optional(),
  history_depth: z.number().int().min(1).max(6).optional(),
  auto_promote_reference: z.boolean().optional(),
});

const siteBase = {
  site_id: siteId,
  post_id: z.union([z.number().int(), z.string()]).optional(),
  name: z.string().max(200).optional(),
  staging_url: httpUrl.optional(),
  live_url: httpUrl.optional(),
  staging_auth: credentials.optional(),
  live_auth: credentials.optional(),
};

const urlList = z.array(pageEntry).min(1).max(MAX_URLS_PER_SITE);

function requireUrl(field) {
  return (site, ctx) => {
    if (!site[field]) ctx.addIssue({ code: 'custom', path: [field], message: `${field} is required` });
  };
}

const env = z.enum(['staging', 'live']);

const beforeAfterParams = z.object({ env });

/** before: urls required. after: urls optional (defaults to what "before" captured). */
const beforeAfterBody = (phase) => (envName) =>
  z.object({
    site: z
      .object({ ...siteBase, urls: phase === 'before' ? urlList : urlList.optional() })
      .superRefine(requireUrl(envName === 'live' ? 'live_url' : 'staging_url')),
    options: baseOptions.default({}),
    callback_url: httpUrl.optional(),
  });

const compareBody = z.object({
  site: z
    .object({ ...siteBase, urls: urlList })
    .superRefine(requireUrl('staging_url'))
    .superRefine(requireUrl('live_url')),
  options: baseOptions.default({}),
  callback_url: httpUrl.optional(),
});

const dailySite = z.object({ ...siteBase, urls: urlList }).superRefine(requireUrl('live_url'));

const dailyBody = z.object({
  sites: z
    .array(dailySite)
    .min(1)
    .max(MAX_SITES_PER_DAILY)
    .refine((s) => new Set(s.map((x) => x.site_id)).size === s.length, 'site_id values must be unique'),
  options: dailyOptions.default({}),
  callback_url: httpUrl.optional(),
});

const siteIdParams = z.object({ siteId });
const siteEnvParams = z.object({ siteId, env });

const isoDate = z.string().regex(ISO_DATE, 'Expected YYYY-MM-DD');

const dailyHistoryQuery = z.object({ date: isoDate.optional() });

const referenceBody = z
  .object({
    date: isoDate.optional(),
    urls: z.array(pageEntry).max(MAX_URLS_PER_SITE).optional(),
  })
  .default({});

const waitQuery = z
  .object({ wait: z.enum(['true', 'false', '1', '0']).optional() })
  .transform((q) => ({ wait: q.wait === 'true' || q.wait === '1' }));

const jobParams = z.object({ jobId: z.string().uuid() });

const jobListQuery = z.object({
  status: z.enum(['queued', 'running', 'completed', 'failed']).optional(),
  site_id: siteId.optional(),
  type: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

module.exports = {
  beforeAfterParams,
  beforeBody: beforeAfterBody('before'),
  afterBody: beforeAfterBody('after'),
  compareBody,
  dailyBody,
  siteIdParams,
  siteEnvParams,
  dailyHistoryQuery,
  referenceBody,
  waitQuery,
  jobParams,
  jobListQuery,
  limits: { MAX_URLS_PER_SITE, MAX_SITES_PER_DAILY },
};
