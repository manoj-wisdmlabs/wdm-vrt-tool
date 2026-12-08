'use strict';

const { compareImages, classify } = require('../diff/compare.service');
const { ConflictError, NotFoundError } = require('../../lib/errors');
const {
  baseUrlFor,
  captureOptions,
  thresholdsFor,
  assetView,
  captureMeta,
  forEachPage,
  countBy,
  uniquePages,
} = require('./common');

/**
 * Before/After VRT for one environment (staging or live).
 *
 * The two phases run as separate requests, possibly hours apart. Only one
 * cycle is kept per site+env: a new "before" wipes the previous cycle's
 * after/diff images, and "after" locates the baseline purely from the
 * deterministic storage path, so the server holds no state in between.
 */
class BeforeAfterService {
  constructor({ storage, screenshots, keys, config }) {
    this.storage = storage;
    this.screenshots = screenshots;
    this.keys = keys;
    this.config = config;
  }

  async captureBefore({ site, env, options = {} }, ctx = {}) {
    const pages = uniquePages(site.urls);
    const baseUrl = baseUrlFor(site, env);
    const opts = captureOptions(site, env, options);
    const cycleId = ctx.jobId || new Date().toISOString();

    const results = await forEachPage({
      pages,
      concurrency: this.config.jobs.pageConcurrency,
      ctx,
      baseUrl,
      worker: async (page, url) => {
        const shot = await this.screenshots.capture(url, opts);
        const asset = await this.storage.upload(shot.buffer, this.keys.beforeAfter.asset(site.site_id, env, 'before', page.slug), {
          context: captureMeta(shot, { page_path: page.path, page_url: url, cycle_id: cycleId }),
          tags: ['vrt', 'before-after', `site-${site.site_id}`],
        });
        return {
          path: page.path,
          slug: page.slug,
          url,
          status: 'captured',
          http_status: shot.httpStatus,
          truncated: shot.truncated,
          before: assetView(asset),
        };
      },
    });

    // A new cycle starts: drop the previous after/diff and every "before"
    // left over from an older cycle (removed URLs, or pages that failed this
    // time). Done after uploading so the cleanup never runs ahead of capture.
    await Promise.all([
      this.storage.deleteByPrefix(this.keys.beforeAfter.prefix(site.site_id, env, 'after')),
      this.storage.deleteByPrefix(this.keys.beforeAfter.prefix(site.site_id, env, 'diff')),
    ]);
    const existing = await this.storage.list(this.keys.beforeAfter.prefix(site.site_id, env, 'before'));
    const stale = existing.filter((a) => a.context.cycle_id !== cycleId);
    if (stale.length) await this.storage.deleteMany(stale.map((a) => a.publicId));

    const counts = countBy(results);
    return {
      phase: 'before',
      env,
      cycle_id: cycleId,
      base_url: baseUrl,
      summary: { total: results.length, captured: counts.captured || 0, error: counts.error || 0 },
      results,
    };
  }

  /** Throws 409 if no "before" exists, so the API can reject before queueing. */
  async assertBeforeExists(siteId, env) {
    const before = await this.storage.list(this.keys.beforeAfter.prefix(siteId, env, 'before'));
    if (!before.length) {
      throw new ConflictError(
        `No "before" screenshots found for site "${siteId}" (${env}). Run the before phase first.`,
        'BEFORE_NOT_FOUND',
      );
    }
    return before;
  }

  async captureAfter({ site, env, options = {} }, ctx = {}) {
    const beforeAssets = await this.assertBeforeExists(site.site_id, env);
    const beforeBySlug = new Map(beforeAssets.map((a) => [this.keys.slugOf(a.publicId), a]));

    // URLs are optional for "after": default to exactly what "before" captured.
    const pages = site.urls?.length
      ? uniquePages(site.urls)
      : uniquePages(beforeAssets.map((a) => a.context.page_path || `/${this.keys.slugOf(a.publicId)}`));

    const baseUrl = baseUrlFor(site, env);
    const opts = captureOptions(site, env, options);
    const thresholds = thresholdsFor(options, this.config);
    const cycleId = beforeAssets[0]?.context?.cycle_id;

    await Promise.all([
      this.storage.deleteByPrefix(this.keys.beforeAfter.prefix(site.site_id, env, 'after')),
      this.storage.deleteByPrefix(this.keys.beforeAfter.prefix(site.site_id, env, 'diff')),
    ]);

    const results = await forEachPage({
      pages,
      concurrency: this.config.jobs.pageConcurrency,
      ctx,
      baseUrl,
      worker: async (page, url) => {
        const before = beforeBySlug.get(page.slug);
        const shot = await this.screenshots.capture(url, opts);

        if (!before) {
          const after = await this.storage.upload(shot.buffer, this.keys.beforeAfter.asset(site.site_id, env, 'after', page.slug), {
            context: captureMeta(shot, { page_path: page.path, page_url: url, status: 'missing_before' }),
            tags: ['vrt', 'before-after', `site-${site.site_id}`],
          });
          return { path: page.path, slug: page.slug, url, status: 'missing_before', after: assetView(after) };
        }

        const beforeBuffer = await this.storage.download(before);
        const cmp = compareImages(beforeBuffer, shot.buffer, { pixelmatchThreshold: this.config.compare.pixelmatchThreshold });
        const status = classify(cmp.diffPercent, thresholds);
        const meta = { page_path: page.path, page_url: url, status, diff_percent: cmp.diffPercent, cycle_id: cycleId };

        const [after, diff] = await Promise.all([
          this.storage.upload(shot.buffer, this.keys.beforeAfter.asset(site.site_id, env, 'after', page.slug), {
            context: captureMeta(shot, meta),
            tags: ['vrt', 'before-after', `site-${site.site_id}`],
          }),
          this.storage.upload(cmp.diffBuffer, this.keys.beforeAfter.asset(site.site_id, env, 'diff', page.slug), {
            context: { ...meta, captured_at: shot.capturedAt },
            tags: ['vrt', 'before-after', 'diff', `site-${site.site_id}`],
          }),
        ]);

        return {
          path: page.path,
          slug: page.slug,
          url,
          status,
          diff_percent: cmp.diffPercent,
          mismatch_pixels: cmp.mismatchPixels,
          size_mismatch: cmp.sizeMismatch,
          http_status: shot.httpStatus,
          before: assetView(before),
          after: assetView(after),
          diff: assetView(diff),
        };
      },
    });

    return {
      phase: 'after',
      env,
      cycle_id: cycleId,
      base_url: baseUrl,
      thresholds,
      summary: summarizeComparison(results),
      results,
    };
  }

  /** Current stored cycle for a site+env, rebuilt entirely from storage. */
  async getState(siteId, env) {
    const assets = await this.storage.list(this.keys.beforeAfter.prefix(siteId, env));
    if (!assets.length) throw new NotFoundError(`No before/after data for site "${siteId}" (${env})`, 'NO_DATA');

    const prefix = this.keys.beforeAfter.prefix(siteId, env);
    const bySlug = new Map();
    for (const asset of assets) {
      const [phase, slug] = asset.publicId.slice(prefix.length).split('/');
      if (!bySlug.has(slug)) bySlug.set(slug, { slug });
      bySlug.get(slug)[phase] = asset;
    }

    const results = [...bySlug.values()].map(({ slug, before, after, diff }) => {
      const ctxSrc = after?.context || before?.context || {};
      const status = after ? ctxSrc.status || 'pending' : 'pending_after';
      return {
        path: ctxSrc.page_path,
        slug,
        url: ctxSrc.page_url,
        status,
        diff_percent: after?.context?.diff_percent !== undefined ? Number(after.context.diff_percent) : null,
        before: assetView(before),
        after: assetView(after),
        diff: assetView(diff),
      };
    });

    const hasAfter = results.some((r) => r.after);
    return {
      site_id: siteId,
      env,
      cycle_id: assets.find((a) => a.context.cycle_id)?.context.cycle_id || null,
      phase: hasAfter ? 'after_completed' : 'before_completed',
      summary: hasAfter ? summarizeComparison(results) : { total: results.length, pending_after: results.length },
      results,
    };
  }

  async reset(siteId, env) {
    await this.storage.deleteByPrefix(this.keys.beforeAfter.prefix(siteId, env));
  }
}

function summarizeComparison(results) {
  const c = countBy(results);
  return {
    total: results.length,
    pass: c.pass || 0,
    warn: c.warn || 0,
    fail: c.fail || 0,
    missing_before: c.missing_before || 0,
    error: c.error || 0,
  };
}

module.exports = { BeforeAfterService, summarizeComparison };
