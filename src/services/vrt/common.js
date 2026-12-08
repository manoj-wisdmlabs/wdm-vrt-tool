'use strict';

const { buildUrl, uniquePages } = require('../../utils/url');
const { mapWithConcurrency } = require('../../utils/concurrency');

const ENVIRONMENTS = Object.freeze(['staging', 'live']);

/** Base URL for an environment from the WordPress site payload. */
function baseUrlFor(site, env) {
  return env === 'live' ? site.live_url : site.staging_url;
}

/** Translate validated request options into ScreenshotService options. */
function captureOptions(site, env, options = {}) {
  return {
    viewport: options.viewport,
    fullPage: options.full_page,
    waitMs: options.wait_ms,
    hideSelectors: options.hide_selectors,
    httpCredentials: env === 'live' ? site.live_auth : site.staging_auth,
  };
}

function thresholdsFor(options, config) {
  return { ...config.compare.thresholds, ...(options?.thresholds || {}) };
}

/** Public projection of a storage asset for API responses. */
function assetView(asset) {
  if (!asset) return null;
  return {
    url: asset.url,
    thumbnail_url: asset.thumbnailUrl,
    width: asset.width,
    height: asset.height,
    captured_at: asset.context?.captured_at || asset.createdAt,
  };
}

function captureMeta(capture, extra = {}) {
  return {
    captured_at: capture.capturedAt,
    http_status: capture.httpStatus ?? '',
    truncated: capture.truncated ? '1' : '0',
    images_not_loaded: capture.imagesNotLoaded ?? '',
    ...extra,
  };
}

/**
 * Run `worker(page)` over every page with bounded concurrency, isolating
 * per-page failures and reporting progress. Each worker returns its own
 * result object; thrown errors become { status: 'error' } entries.
 */
async function forEachPage({ pages, concurrency, ctx, baseUrl, worker }) {
  let done = 0;
  ctx?.progress?.(0, pages.length);
  return mapWithConcurrency(pages, concurrency, async (page) => {
    const url = baseUrl ? buildUrl(baseUrl, page.path) : undefined;
    try {
      return await worker(page, url);
    } catch (err) {
      ctx?.logger?.warn({ path: page.path, err: err.message }, 'Page processing failed');
      return { path: page.path, slug: page.slug, url, status: 'error', error: err.message };
    } finally {
      ctx?.progress?.(++done, pages.length, page.path);
    }
  });
}

function countBy(results, key = 'status') {
  return results.reduce((acc, r) => {
    acc[r[key]] = (acc[r[key]] || 0) + 1;
    return acc;
  }, {});
}

module.exports = {
  ENVIRONMENTS,
  baseUrlFor,
  captureOptions,
  thresholdsFor,
  assetView,
  captureMeta,
  forEachPage,
  countBy,
  uniquePages,
};
