'use strict';

const { compareImages, classify } = require('../diff/compare.service');
const { NotFoundError, ValidationError } = require('../../lib/errors');
const { formatDate, addDays } = require('../../utils/date');
const { slugifyPath } = require('../../utils/url');
const { captureOptions, thresholdsFor, assetView, captureMeta, forEachPage, countBy, uniquePages } = require('./common');

/** Daily captures whose status makes them trustworthy fallbacks. */
const TRUSTED_STATUSES = new Set(['pass', 'baseline']);

/**
 * Decide the daily verdict for one page.
 *
 *  1. No reference yet               -> "baseline" (today becomes the reference)
 *  2. Today ~= reference             -> "pass"
 *  3. Today ~= any of the last N
 *     trusted daily captures         -> "pass" (reference is probably outdated)
 *  4. Otherwise                      -> "alert"
 *
 * `compare(asset)` must resolve to a compareImages() result for today vs asset.
 * Kept free of storage/browser concerns so it can be unit-tested directly.
 */
async function evaluateDaily({ reference, history, alertThreshold, compare }) {
  if (!reference) return { status: 'baseline', referenceCmp: null, comparedWith: [] };

  const referenceCmp = await compare(reference.asset);
  if (referenceCmp.diffPercent < alertThreshold) {
    return { status: 'pass', matched: 'reference', referenceCmp, comparedWith: [] };
  }

  const comparedWith = [];
  for (const entry of history) {
    const cmp = await compare(entry.asset);
    comparedWith.push({ date: entry.date, diff_percent: cmp.diffPercent });
    if (cmp.diffPercent < alertThreshold) {
      return { status: 'pass', matched: 'history', matchedDate: entry.date, referenceCmp, comparedWith };
    }
  }
  return { status: 'alert', referenceCmp, comparedWith };
}

/**
 * Daily monitoring on live sites: one capture per page per day, compared to a
 * pinned reference with a fallback to the last trusted days, and a rolling
 * retention window (default 7 days). All state lives in storage.
 */
class DailyService {
  constructor({ storage, screenshots, keys, config, clock = () => new Date() }) {
    this.storage = storage;
    this.screenshots = screenshots;
    this.keys = keys;
    this.config = config;
    this.clock = clock;
  }

  today() {
    return formatDate(this.clock(), this.config.daily.timezone);
  }

  /** Run daily VRT for several sites; one site failing never aborts the others. */
  async runMany({ sites, options = {} }, ctx = {}) {
    const date = this.today();
    const siteResults = [];
    let pagesDone = 0;
    const totalPages = sites.reduce((n, s) => n + uniquePages(s.urls).length, 0);

    for (const site of sites) {
      const siteCtx = {
        ...ctx,
        logger: ctx.logger?.child({ site_id: site.site_id }),
        progress: (done, _total, message) => ctx.progress?.(pagesDone + done, totalPages, message && `${site.site_id} ${message}`),
      };
      try {
        siteResults.push(await this.runSite({ site, options, date }, siteCtx));
      } catch (err) {
        ctx.logger?.error({ site_id: site.site_id, err: err.message }, 'Daily VRT failed for site');
        siteResults.push({
          site_id: site.site_id,
          post_id: site.post_id ?? null,
          name: site.name ?? null,
          date,
          status: 'failed',
          error: err.message,
          summary: null,
          alerts: [],
          results: [],
        });
      }
      pagesDone += uniquePages(site.urls).length;
    }

    const alerts = siteResults.flatMap((s) => s.alerts);
    const pageSummaries = siteResults.filter((s) => s.summary).map((s) => s.summary);
    const sum = (k) => pageSummaries.reduce((n, s) => n + (s[k] || 0), 0);

    return {
      date,
      summary: {
        sites: siteResults.length,
        failed_sites: siteResults.filter((s) => s.status === 'failed').length,
        pages: sum('total'),
        pass: sum('pass'),
        baseline: sum('baseline'),
        alert: sum('alert'),
        error: sum('error'),
      },
      alerts,
      sites: siteResults,
    };
  }

  async runSite({ site, options = {}, date = this.today() }, ctx = {}) {
    const siteId = site.site_id;
    const pages = uniquePages(site.urls);
    const opts = captureOptions(site, 'live', options);
    const thresholds = thresholdsFor(options, this.config);
    const alertThreshold = options.alert_threshold ?? thresholds.fail;
    const historyDepth = options.history_depth ?? this.config.daily.historyDepth;
    const tags = ['vrt', 'daily', `site-${siteId}`];

    const [captures, references] = await Promise.all([
      this.storage.list(this.keys.daily.capturesPrefix(siteId)),
      this.storage.list(this.keys.daily.referencePrefix(siteId)),
    ]);
    const capturesByDate = groupCapturesByDate(captures, this.keys.daily.capturesPrefix(siteId));
    const referenceBySlug = new Map(references.map((a) => [this.keys.slugOf(a.publicId), a]));
    const previousDates = [...capturesByDate.keys()].filter((d) => d < date).sort().reverse();

    const results = await forEachPage({
      pages,
      concurrency: this.config.jobs.pageConcurrency,
      ctx,
      baseUrl: site.live_url,
      worker: async (page, url) => {
        const shot = await this.screenshots.capture(url, opts);
        const httpError = shot.httpStatus !== null && shot.httpStatus >= 400;
        const referenceAsset = referenceBySlug.get(page.slug);

        const history = [];
        for (const d of previousDates) {
          if (history.length >= historyDepth) break;
          const asset = capturesByDate.get(d).get(page.slug);
          if (asset && TRUSTED_STATUSES.has(asset.context.status)) history.push({ date: d, asset });
        }

        const verdict = await evaluateDaily({
          reference: referenceAsset && { asset: referenceAsset },
          history,
          alertThreshold,
          compare: async (asset) =>
            compareImages(await this.storage.download(asset), shot.buffer, {
              pixelmatchThreshold: this.config.compare.pixelmatchThreshold,
            }),
        });

        // An error page must never become (or silently pass against) a baseline.
        let status = verdict.status;
        let reason = null;
        if (httpError) {
          status = 'alert';
          reason = 'http_error';
        } else if (status === 'alert') {
          reason = 'visual_change';
        }

        const refCmp = verdict.referenceCmp;
        const level = refCmp ? classify(refCmp.diffPercent, thresholds) : null;
        const referenceOutdated = verdict.matched === 'history';
        const promote = status === 'baseline' || (referenceOutdated && status === 'pass' && options.auto_promote_reference === true);

        const meta = captureMeta(shot, {
          page_path: page.path,
          page_url: url,
          status,
          reason: reason ?? undefined,
          diff_vs_reference: refCmp?.diffPercent,
          matched: verdict.matched,
          matched_date: verdict.matchedDate,
          reference_date: referenceAsset?.context.source_date,
        });

        const uploads = [
          this.storage.upload(shot.buffer, this.keys.daily.capture(siteId, date, page.slug), { context: meta, tags }),
        ];
        if (refCmp && refCmp.diffPercent >= thresholds.pass) {
          uploads.push(
            this.storage.upload(refCmp.diffBuffer, this.keys.daily.diff(siteId, date, page.slug), {
              context: { ...meta, captured_at: shot.capturedAt },
              tags: [...tags, 'diff'],
            }),
          );
        }
        const [todayAsset, diffAsset] = await Promise.all(uploads);

        let reference = referenceAsset;
        if (promote) {
          reference = await this.storage.upload(shot.buffer, this.keys.daily.reference(siteId, page.slug), {
            context: captureMeta(shot, { page_path: page.path, page_url: url, source_date: date }),
            tags: [...tags, 'reference'],
          });
        }

        return {
          path: page.path,
          slug: page.slug,
          url,
          status,
          reason,
          level,
          http_status: shot.httpStatus,
          images_not_loaded: shot.imagesNotLoaded ?? null,
          diff_vs_reference: refCmp?.diffPercent ?? null,
          size_mismatch: refCmp?.sizeMismatch ?? false,
          matched: verdict.matched ?? null,
          matched_date: verdict.matchedDate ?? null,
          compared_with: verdict.comparedWith,
          reference_outdated: referenceOutdated,
          reference_promoted: promote && status !== 'baseline',
          today: assetView(todayAsset),
          reference: reference ? { ...assetView(reference), source_date: reference.context.source_date || null } : null,
          diff: assetView(diffAsset),
        };
      },
    });

    const deletedDates = await this.applyRetention(siteId, [...capturesByDate.keys(), date], date);

    const alerts = results
      .filter((r) => r.status === 'alert' || r.status === 'error')
      .map((r) => ({
        site_id: siteId,
        post_id: site.post_id ?? null,
        site_name: site.name ?? null,
        date,
        path: r.path,
        page_url: r.url,
        reason: r.status === 'error' ? 'capture_failed' : r.reason,
        error: r.error,
        http_status: r.http_status ?? null,
        images_not_loaded: r.images_not_loaded ?? null,
        diff_vs_reference: r.diff_vs_reference ?? null,
        compared_with: r.compared_with ?? [],
        today_url: r.today?.url ?? null,
        reference_url: r.reference?.url ?? null,
        diff_url: r.diff?.url ?? null,
      }));

    const counts = countBy(results);
    return {
      site_id: siteId,
      post_id: site.post_id ?? null,
      name: site.name ?? null,
      date,
      status: 'completed',
      thresholds: { ...thresholds, alert: alertThreshold },
      summary: {
        total: results.length,
        pass: counts.pass || 0,
        baseline: counts.baseline || 0,
        alert: counts.alert || 0,
        error: counts.error || 0,
        reference_outdated: results.filter((r) => r.reference_outdated).length,
      },
      retention: { days: this.config.daily.retentionDays, deleted_dates: deletedDates },
      alerts,
      results,
    };
  }

  /** Keep the newest `retentionDays` calendar days (today included). */
  async applyRetention(siteId, dates, today) {
    const cutoff = addDays(today, -(this.config.daily.retentionDays - 1));
    const expired = [...new Set(dates)].filter((d) => d < cutoff).sort();
    for (const d of expired) {
      await this.storage.deleteByPrefix(this.keys.daily.capturesPrefix(siteId, d));
      await this.storage.deleteByPrefix(this.keys.daily.diffsPrefix(siteId, d));
    }
    return expired;
  }

  /**
   * Pin a day's captures as the reference. Defaults to the latest stored day;
   * `urls` limits the promotion to specific pages.
   */
  async setReference(siteId, { date, urls } = {}) {
    const captures = await this.storage.list(this.keys.daily.capturesPrefix(siteId));
    const byDate = groupCapturesByDate(captures, this.keys.daily.capturesPrefix(siteId));
    if (!byDate.size) throw new NotFoundError(`No daily captures stored for site "${siteId}"`, 'NO_DATA');

    const targetDate = date || [...byDate.keys()].sort().pop();
    const day = byDate.get(targetDate);
    if (!day) {
      throw new NotFoundError(
        `No daily captures for ${targetDate}. Available: ${[...byDate.keys()].sort().join(', ')}`,
        'DATE_NOT_FOUND',
      );
    }

    let selected = [...day.values()];
    if (urls?.length) {
      const wanted = new Set(urls.map(slugifyPath));
      selected = selected.filter((a) => wanted.has(this.keys.slugOf(a.publicId)));
      if (!selected.length) throw new ValidationError('None of the given urls were captured on that date');
    }

    const promoted = await Promise.all(
      selected.map(async (asset) => {
        const slug = this.keys.slugOf(asset.publicId);
        const ref = await this.storage.copy(asset, this.keys.daily.reference(siteId, slug), {
          context: {
            page_path: asset.context.page_path,
            page_url: asset.context.page_url,
            captured_at: asset.context.captured_at,
            source_date: targetDate,
          },
          tags: ['vrt', 'daily', `site-${siteId}`, 'reference'],
        });
        return { path: asset.context.page_path, slug, reference: { ...assetView(ref), source_date: targetDate } };
      }),
    );

    return { site_id: siteId, source_date: targetDate, promoted: promoted.length, pages: promoted };
  }

  /** Stored daily history (up to the retention window) plus current references. */
  async getHistory(siteId, { date } = {}) {
    const [captures, diffs, references] = await Promise.all([
      this.storage.list(this.keys.daily.capturesPrefix(siteId, date)),
      this.storage.list(this.keys.daily.diffsPrefix(siteId, date)),
      this.storage.list(this.keys.daily.referencePrefix(siteId)),
    ]);
    if (!captures.length && !references.length) {
      throw new NotFoundError(`No daily data for site "${siteId}"${date ? ` on ${date}` : ''}`, 'NO_DATA');
    }

    const capturesByDate = groupCapturesByDate(captures, this.keys.daily.capturesPrefix(siteId));
    const diffsByDate = groupCapturesByDate(diffs, this.keys.daily.diffsPrefix(siteId));

    const dates = [...capturesByDate.keys()]
      .sort()
      .reverse()
      .map((d) => {
        const pages = [...capturesByDate.get(d).entries()].map(([slug, asset]) => {
          const c = asset.context;
          return {
            path: c.page_path,
            slug,
            url: c.page_url,
            status: c.status,
            reason: c.reason || null,
            http_status: c.http_status ? Number(c.http_status) : null,
            images_not_loaded: c.images_not_loaded !== undefined && c.images_not_loaded !== '' ? Number(c.images_not_loaded) : null,
            diff_vs_reference: c.diff_vs_reference !== undefined ? Number(c.diff_vs_reference) : null,
            matched: c.matched || null,
            matched_date: c.matched_date || null,
            today: assetView(asset),
            diff: assetView(diffsByDate.get(d)?.get(slug)),
          };
        });
        const counts = countBy(pages);
        return {
          date: d,
          summary: { total: pages.length, pass: counts.pass || 0, baseline: counts.baseline || 0, alert: counts.alert || 0 },
          pages,
        };
      });

    return {
      site_id: siteId,
      retention_days: this.config.daily.retentionDays,
      reference: references.map((a) => ({
        path: a.context.page_path,
        slug: this.keys.slugOf(a.publicId),
        source_date: a.context.source_date || null,
        ...assetView(a),
      })),
      dates,
    };
  }

  async reset(siteId) {
    await this.storage.deleteByPrefix(`${this.keys.site(siteId)}/daily/`);
  }
}

/** Map<date, Map<slug, asset>> from assets under `{prefix}{date}/{slug}`. */
function groupCapturesByDate(assets, prefix) {
  const byDate = new Map();
  for (const asset of assets) {
    const [date, slug] = asset.publicId.slice(prefix.length).split('/');
    if (!slug) continue;
    if (!byDate.has(date)) byDate.set(date, new Map());
    byDate.get(date).set(slug, asset);
  }
  return byDate;
}

module.exports = { DailyService, evaluateDaily };
