'use strict';

const { PNG } = require('pngjs');
const { createLogger } = require('../src/lib/logger');
const { loadConfig } = require('../src/config');

const TEST_TOKEN = 'test-token-0123456789abcdef';

function testConfig(overrides = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    API_TOKEN: TEST_TOKEN,
    STORAGE_DRIVER: 'memory',
    LOG_LEVEL: 'silent',
    WEBHOOK_MAX_ATTEMPTS: '1',
    ...overrides,
  });
}

const silentLogger = () => createLogger({ level: 'silent' });

/** Solid-colour PNG, optionally with a filled rectangle painted on top. */
function makePng({ width = 100, height = 100, color = [255, 255, 255], rect } = {}) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const inRect = rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      const c = inRect ? rect.color : color;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

/**
 * Stand-in for ScreenshotService. `pages` maps a URL substring to a PNG
 * buffer (or { buffer, httpStatus }); unmatched URLs return a white page.
 */
class FakeScreenshots {
  constructor() {
    this.pages = new Map();
    this.calls = [];
  }
  set(match, value) {
    this.pages.set(match, value);
  }
  async capture(url) {
    this.calls.push(url);
    let entry;
    for (const [match, value] of this.pages) if (url.includes(match)) entry = value;
    if (entry instanceof Error) throw entry;
    const buffer = Buffer.isBuffer(entry) ? entry : entry?.buffer || makePng();
    return { buffer, width: 100, height: 100, truncated: false, imagesNotLoaded: entry?.imagesNotLoaded ?? 0, httpStatus: entry?.httpStatus ?? 200, capturedAt: new Date().toISOString() };
  }
  async close() {}
}

module.exports = { TEST_TOKEN, testConfig, silentLogger, makePng, FakeScreenshots };
