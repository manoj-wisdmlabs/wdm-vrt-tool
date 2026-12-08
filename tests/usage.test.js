'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUsage } = require('../src/services/storage/cloudinary.storage');

test('usage: free plan credits drive used_percent', () => {
  const u = normalizeUsage({
    plan: 'Free',
    last_updated: '2026-11-20',
    credits: { usage: 18.4, limit: 25, used_percent: 73.6 },
    storage: { usage: 1200, credits_usage: 0.5 },
    bandwidth: { usage: 99, credits_usage: 0.1 },
    objects: { usage: 812 },
  });
  assert.equal(u.plan, 'Free');
  assert.equal(u.used_percent, 73.6);
  assert.deepEqual(u.credits, { usage: 18.4, limit: 25, used_percent: 73.6 });
  assert.deepEqual(u.objects, { usage: 812 });
});

test('usage: paid plan shape (Admin API docs sample) takes the highest percent', () => {
  const u = normalizeUsage({
    plan: 'Basic',
    transformations: { usage: 10151688, limit: 40003000, used_percent: 25.38 },
    bandwidth: { usage: 5995728643541, limit: 21993453780992, used_percent: 27.26 },
    storage: { usage: 2993024407597, limit: 21991843168256, used_percent: 13.61 },
  });
  assert.equal(u.used_percent, 27.26);
  assert.equal(u.credits, null);
});

test('usage: nothing known gives null, never 0', () => {
  assert.equal(normalizeUsage({}).used_percent, null);
});
