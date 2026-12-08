'use strict';

const { PNG } = require('pngjs');
const pixelmatch = require('pixelmatch');

/** Copy the top-left w×h region of a decoded PNG. */
function cropPNG(png, w, h) {
  if (png.width === w && png.height === h) return png;
  const cropped = new PNG({ width: w, height: h });
  const rowBytes = w * 4;
  for (let y = 0; y < h; y++) {
    const src = y * png.width * 4;
    png.data.copy(cropped.data, y * rowBytes, src, src + rowBytes);
  }
  return cropped;
}

/**
 * Pixel-diff two PNG buffers (same algorithm as the TechOps pipeline):
 * when dimensions differ both images are cropped to the common area and the
 * result is flagged with `sizeMismatch`.
 *
 * @returns {{ diffBuffer:Buffer, mismatchPixels:number, totalPixels:number,
 *             diffPercent:number, sizeMismatch:boolean,
 *             dimensions:{ baseline:{width,height}, candidate:{width,height} } }}
 */
function compareImages(baselineBuffer, candidateBuffer, { pixelmatchThreshold = 0.1 } = {}) {
  const baseline = PNG.sync.read(baselineBuffer);
  const candidate = PNG.sync.read(candidateBuffer);

  const w = Math.min(baseline.width, candidate.width);
  const h = Math.min(baseline.height, candidate.height);
  const sizeMismatch = baseline.width !== candidate.width || baseline.height !== candidate.height;

  const a = cropPNG(baseline, w, h);
  const b = cropPNG(candidate, w, h);
  const diff = new PNG({ width: w, height: h });

  const mismatchPixels = pixelmatch(a.data, b.data, diff.data, w, h, {
    threshold: pixelmatchThreshold,
    includeAA: false,
  });

  const totalPixels = w * h;
  const diffPercent = totalPixels ? Number(((mismatchPixels / totalPixels) * 100).toFixed(2)) : 0;

  return {
    diffBuffer: PNG.sync.write(diff),
    mismatchPixels,
    totalPixels,
    diffPercent,
    sizeMismatch,
    dimensions: {
      baseline: { width: baseline.width, height: baseline.height },
      candidate: { width: candidate.width, height: candidate.height },
    },
  };
}

/** PASS < pass% <= WARN < fail% <= FAIL */
function classify(diffPercent, thresholds) {
  if (diffPercent < thresholds.pass) return 'pass';
  if (diffPercent < thresholds.fail) return 'warn';
  return 'fail';
}

module.exports = { compareImages, classify, cropPNG };
