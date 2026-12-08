'use strict';

const { compareImages, classify } = require('../diff/compare.service');
const { NotFoundError } = require('../../lib/errors');
const { buildUrl } = require('../../utils/url');
const { captureOptions, thresholdsFor, assetView, captureMeta, forEachPage, uniquePages } = require('./common');
const { summarizeComparison } = require('./beforeAfter.service');

/**
 * Staging vs Live: capture the same paths on both environments right now and
 * diff them (live = baseline, staging = candidate). One instance per site.
 */
class CompareService {
  constructor({ storage, screenshots, keys, config }) {
    this.storage = storage;
    this.screenshots = screenshots;
    this.keys = keys;
    this.config = config;
  }

  async run({ site, options = {} }, ctx = {}) {
    const pages = uniquePages(site.urls);
    const thresholds = thresholdsFor(options, this.config);
    const stagingOpts = captureOptions(site, 'staging', options);
    const liveOpts = captureOptions(site, 'live', options);
    const runId = ctx.jobId || new Date().toISOString();
    const tags = ['vrt', 'compare', `site-${site.site_id}`];

    await this.storage.deleteByPrefix(this.keys.compare.prefix(site.site_id));

    const results = await forEachPage({
      pages,
      concurrency: this.config.jobs.pageConcurrency,
      ctx,
      worker: async (page) => {
        const stagingUrl = buildUrl(site.staging_url, page.path);
        const liveUrl = buildUrl(site.live_url, page.path);
        const [stagingShot, liveShot] = await Promise.all([
          this.screenshots.capture(stagingUrl, stagingOpts),
          this.screenshots.capture(liveUrl, liveOpts),
        ]);

        const cmp = compareImages(liveShot.buffer, stagingShot.buffer, {
          pixelmatchThreshold: this.config.compare.pixelmatchThreshold,
        });
        const status = classify(cmp.diffPercent, thresholds);
        const meta = { page_path: page.path, status, diff_percent: cmp.diffPercent, run_id: runId };

        const [staging, live, diff] = await Promise.all([
          this.storage.upload(stagingShot.buffer, this.keys.compare.asset(site.site_id, 'staging', page.slug), {
            context: captureMeta(stagingShot, { ...meta, page_url: stagingUrl }),
            tags,
          }),
          this.storage.upload(liveShot.buffer, this.keys.compare.asset(site.site_id, 'live', page.slug), {
            context: captureMeta(liveShot, { ...meta, page_url: liveUrl }),
            tags,
          }),
          this.storage.upload(cmp.diffBuffer, this.keys.compare.asset(site.site_id, 'diff', page.slug), {
            context: { ...meta, captured_at: stagingShot.capturedAt },
            tags: [...tags, 'diff'],
          }),
        ]);

        return {
          path: page.path,
          slug: page.slug,
          staging_url: stagingUrl,
          live_url: liveUrl,
          status,
          diff_percent: cmp.diffPercent,
          mismatch_pixels: cmp.mismatchPixels,
          size_mismatch: cmp.sizeMismatch,
          http_status: { staging: stagingShot.httpStatus, live: liveShot.httpStatus },
          staging: assetView(staging),
          live: assetView(live),
          diff: assetView(diff),
        };
      },
    });

    return {
      run_id: runId,
      staging_base_url: site.staging_url,
      live_base_url: site.live_url,
      thresholds,
      summary: summarizeComparison(results),
      results,
    };
  }

  async getState(siteId) {
    const prefix = this.keys.compare.prefix(siteId);
    const assets = await this.storage.list(prefix);
    if (!assets.length) throw new NotFoundError(`No staging-vs-live data for site "${siteId}"`, 'NO_DATA');

    const bySlug = new Map();
    for (const asset of assets) {
      const [kind, slug] = asset.publicId.slice(prefix.length).split('/');
      if (!bySlug.has(slug)) bySlug.set(slug, { slug });
      bySlug.get(slug)[kind] = asset;
    }

    const results = [...bySlug.values()].map(({ slug, staging, live, diff }) => {
      const meta = diff?.context || staging?.context || live?.context || {};
      return {
        path: meta.page_path,
        slug,
        staging_url: staging?.context.page_url,
        live_url: live?.context.page_url,
        status: meta.status || 'error',
        diff_percent: meta.diff_percent !== undefined ? Number(meta.diff_percent) : null,
        staging: assetView(staging),
        live: assetView(live),
        diff: assetView(diff),
      };
    });

    return {
      site_id: siteId,
      run_id: assets.find((a) => a.context.run_id)?.context.run_id || null,
      summary: summarizeComparison(results),
      results,
    };
  }

  async reset(siteId) {
    await this.storage.deleteByPrefix(this.keys.compare.prefix(siteId));
  }
}

module.exports = { CompareService };
