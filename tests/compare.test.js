'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compareImages, classify } = require('../src/services/diff/compare.service');
const { makePng } = require('./helpers');

test('identical images have 0% diff', () => {
  const a = makePng();
  const r = compareImages(a, a);
  assert.equal(r.diffPercent, 0);
  assert.equal(r.sizeMismatch, false);
  assert.ok(Buffer.isBuffer(r.diffBuffer));
});

test('changed region is measured as a percentage of pixels', () => {
  const a = makePng();
  const b = makePng({ rect: { x: 0, y: 0, w: 10, h: 10, color: [0, 0, 0] } });
  const r = compareImages(a, b);
  assert.equal(r.mismatchPixels, 100);
  assert.equal(r.diffPercent, 1);
});

test('size mismatch crops to the common area and is flagged', () => {
  const a = makePng({ width: 100, height: 100 });
  const b = makePng({ width: 100, height: 150 });
  const r = compareImages(a, b);
  assert.equal(r.sizeMismatch, true);
  assert.equal(r.totalPixels, 100 * 100);
  assert.equal(r.diffPercent, 0);
});

test('classify uses pass/fail thresholds', () => {
  const t = { pass: 1, fail: 5 };
  assert.equal(classify(0.5, t), 'pass');
  assert.equal(classify(1, t), 'warn');
  assert.equal(classify(4.99, t), 'warn');
  assert.equal(classify(5, t), 'fail');
});
