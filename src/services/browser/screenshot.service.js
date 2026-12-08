'use strict';

const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const { withCacheBuster } = require('../../utils/url');

// Freeze motion so two captures of an unchanged page are pixel-identical.
// Injected on DOMContentLoaded because document.head does not exist yet when
// init scripts first run.
const STABILIZE_CSS = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    caret-color: transparent !important;
  }
  html { scroll-behavior: auto !important; }
`;

/**
 * Owns a single shared Chromium instance and produces full-page PNG captures.
 * Each capture gets its own BrowserContext so cookies/auth never leak between
 * sites or jobs.
 */
class ScreenshotService {
  constructor({ config, logger }) {
    this.config = config.screenshot;
    this.logger = logger.child({ component: 'screenshot' });
    this.browserPromise = null;
  }

  async getBrowser() {
    if (!this.browserPromise) {
      this.browserPromise = chromium
        .launch({
          headless: true,
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars'],
        })
        .then((browser) => {
          browser.on('disconnected', () => {
            this.logger.warn('Chromium disconnected, will relaunch on next capture');
            this.browserPromise = null;
          });
          return browser;
        })
        .catch((err) => {
          this.browserPromise = null;
          throw err;
        });
    }
    return this.browserPromise;
  }

  /**
   * @param {string} url absolute URL
   * @param {object} [opts]
   * @param {{width:number,height:number}} [opts.viewport]
   * @param {{username:string,password:string}} [opts.httpCredentials] HTTP basic auth (common on staging)
   * @param {string[]} [opts.hideSelectors] elements to hide (cookie banners, sliders, dates)
   * @param {number} [opts.waitMs] extra settle delay after load
   * @param {boolean} [opts.fullPage=true]
   * @returns {Promise<{buffer:Buffer,width:number,height:number,truncated:boolean,imagesNotLoaded:number|null,httpStatus:number|null,capturedAt:string}>}
   */
  async capture(url, opts = {}) {
    const attempts = this.config.retries + 1;
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.captureOnce(url, opts);
      } catch (err) {
        lastError = err;
        this.logger.warn({ url, attempt, err: err.message }, 'Screenshot attempt failed');
      }
    }
    throw lastError;
  }

  async captureOnce(url, opts) {
    const viewport = opts.viewport || this.config.viewport;
    const fullPage = opts.fullPage !== false;
    const browser = await this.getBrowser();
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      ignoreHTTPSErrors: true,
      httpCredentials: opts.httpCredentials,
    });

    try {
      const page = await context.newPage();
      page.setDefaultTimeout(this.config.timeoutMs);
      await page.addInitScript((css) => {
        const inject = () => {
          const style = document.createElement('style');
          style.setAttribute('data-vrt', 'stabilize');
          style.textContent = css;
          document.head.appendChild(style);
        };
        if (document.head) inject();
        else document.addEventListener('DOMContentLoaded', inject, { once: true });
      }, STABILIZE_CSS);

      const response = await page.goto(withCacheBuster(url), {
        waitUntil: 'domcontentloaded',
        timeout: this.config.timeoutMs,
      });

      // Wait for the load event (all initial images/styles), then make native
      // lazy media load now instead of when it nears the viewport.
      await page.waitForLoadState('load', { timeout: this.config.timeoutMs }).catch(() => {});
      await page.evaluate(forceEagerMedia).catch(() => {});

      // Best effort: let network settle, but never fail on chatty pages.
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

      // Scroll slowly enough for JS lazy-loaders (IntersectionObserver, data-src)
      // to fire, then wait for the requests that scrolling triggered.
      if (fullPage) {
        await autoScroll(page, this.config.scrollStepDelayMs);
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      }

      if (opts.hideSelectors?.length) {
        await page.addStyleTag({
          content: `${opts.hideSelectors.join(',')} { visibility: hidden !important; }`,
        });
      }

      await page.evaluate(() => document.fonts?.ready).catch(() => {});

      // Wait until every visible <img> and CSS background image has loaded and
      // decoded. If some are still missing, do one more scroll + wait pass.
      let imagesNotLoaded = await waitForImages(page, this.config.imageWaitTimeoutMs);
      if (imagesNotLoaded > 0) {
        if (fullPage) await autoScroll(page, this.config.scrollStepDelayMs);
        imagesNotLoaded = await waitForImages(page, this.config.imageWaitTimeoutMs);
        if (imagesNotLoaded > 0) this.logger.warn({ url, imagesNotLoaded }, 'Capturing with images still not loaded');
      }

      await page.waitForTimeout(opts.waitMs ?? this.config.settleDelayMs);

      const pageHeight = fullPage
        ? await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0))
        : viewport.height;
      const truncated = pageHeight > this.config.maxHeight;

      const buffer = await page.screenshot({
        type: 'png',
        fullPage,
        animations: 'disabled',
        caret: 'hide',
        ...(truncated && { clip: { x: 0, y: 0, width: viewport.width, height: this.config.maxHeight } }),
      });

      const { width, height } = readPngSize(buffer);
      return {
        buffer,
        width,
        height,
        truncated,
        imagesNotLoaded,
        httpStatus: response ? response.status() : null,
        capturedAt: new Date().toISOString(),
      };
    } finally {
      await context.close().catch(() => {});
    }
  }

  async close() {
    if (!this.browserPromise) return;
    const browser = await this.browserPromise.catch(() => null);
    this.browserPromise = null;
    await browser?.close().catch(() => {});
  }
}

/**
 * Scroll to the bottom in steps so lazy-loaded images/sections render, then
 * return to top. The page height is re-read every step because lazy sections
 * grow the page while we scroll.
 */
async function autoScroll(page, stepDelayMs = 250) {
  await page
    .evaluate(async (delay) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const step = Math.max(window.innerHeight * 0.8, 400);
      const maxSteps = 80;
      for (let i = 0; i < maxSteps; i++) {
        const before = window.scrollY;
        window.scrollBy(0, step);
        await sleep(delay);
        const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
        if (window.scrollY === before || atBottom) break;
      }
      await sleep(delay * 2); // let the last lazy batch start
      window.scrollTo(0, 0);
      await sleep(delay);
    }, stepDelayMs)
    .catch(() => {});
}

/** Switch native lazy images/iframes to eager so they all start loading now. */
function forceEagerMedia() {
  document.querySelectorAll('img[loading="lazy"], iframe[loading="lazy"]').forEach((el) => {
    el.setAttribute('loading', 'eager');
  });
}

/**
 * Wait (bounded by timeoutMs) until visible <img> elements are loaded and
 * decoded and CSS background images are fetched. Resolves to the number of
 * visible images still not loaded (broken or slow); null if the check failed.
 */
async function waitForImages(page, timeoutMs) {
  return page
    .evaluate(async (timeout) => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const s = getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden';
      };
      const imgs = [...document.images].filter((img) => (img.currentSrc || img.src) && isVisible(img));
      const imgReady = (img) =>
        (img.complete
          ? Promise.resolve()
          : new Promise((res) => {
              img.addEventListener('load', res, { once: true });
              img.addEventListener('error', res, { once: true });
            })
        ).then(() => (img.naturalWidth > 0 && img.decode ? img.decode().catch(() => {}) : undefined));

      // CSS background images (hero sections, sliders). Capped so huge DOMs stay fast.
      const bgUrls = new Set();
      const els = document.querySelectorAll('body *');
      for (let i = 0; i < els.length && i < 5000 && bgUrls.size < 100; i++) {
        const bg = getComputedStyle(els[i]).backgroundImage;
        if (!bg || bg === 'none') continue;
        for (const m of bg.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
          if (!m[1].startsWith('data:')) bgUrls.add(m[1]);
        }
      }
      const bgReady = [...bgUrls].map(
        (src) =>
          new Promise((res) => {
            const probe = new Image();
            probe.onload = probe.onerror = res;
            probe.src = src;
          }),
      );

      await Promise.race([
        Promise.all([...imgs.map(imgReady), ...bgReady]),
        new Promise((res) => setTimeout(res, timeout)),
      ]);
      return imgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
    }, timeoutMs)
    .catch(() => null);
}

/** Read width/height from the PNG IHDR chunk without decoding pixels. */
function readPngSize(buffer) {
  if (buffer.length > 24 && buffer.toString('ascii', 12, 16) === 'IHDR') {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  const png = PNG.sync.read(buffer);
  return { width: png.width, height: png.height };
}

module.exports = { ScreenshotService, readPngSize };
