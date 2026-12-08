'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DailyService, evaluateDaily } = require('../src/services/vrt/daily.service');
const { MemoryStorage } = require('../src/services/storage/memory.storage');
const { createKeys } = require('../src/services/storage/keys');
const { testConfig, makePng, FakeScreenshots } = require('./helpers');

const WHITE = makePng();
const CHANGED = makePng({ rect: { x: 0, y: 0, w: 50, h: 50, color: [255, 0, 0] } }); // 25% diff
const CHANGED_2 = makePng({ rect: { x: 50, y: 50, w: 50, h: 50, color: [0, 0, 255] } });

const site = { site_id: 'acme', post_id: 7, name: 'Acme', live_url: 'https://acme.test', urls: ['/', '/about/'] };

function setup() {
  const config = testConfig({ DAILY_TIMEZONE: 'UTC' });
  const storage = new MemoryStorage();
  const screenshots = new FakeScreenshots();
  let now = new Date('2026-10-01T06:00:00Z');
  const daily = new DailyService({ storage, screenshots, keys: createKeys('vrt'), config, clock: () => now });
  return {
    storage,
    screenshots,
    daily,
    setDay: (d) => {
      now = new Date(`${d}T06:00:00Z`);
    },
  };
}

test('evaluateDaily: decision table', async () => {
  const cmp = (pct) => async () => ({ diffPercent: pct });
  assert.equal((await evaluateDaily({ reference: null, history: [], alertThreshold: 5, compare: cmp(0) })).status, 'baseline');
  assert.equal((await evaluateDaily({ reference: { asset: {} }, history: [], alertThreshold: 5, compare: cmp(1) })).status, 'pass');
  assert.equal((await evaluateDaily({ reference: { asset: {} }, history: [], alertThreshold: 5, compare: cmp(9) })).status, 'alert');

  const byAsset = new Map([['ref', 30], ['d1', 20], ['d2', 0.2]]);
  const v = await evaluateDaily({
    reference: { asset: 'ref' },
    history: [{ date: '2026-10-02', asset: 'd1' }, { date: '2026-10-01', asset: 'd2' }],
    alertThreshold: 5,
    compare: async (a) => ({ diffPercent: byAsset.get(a) }),
  });
  assert.equal(v.status, 'pass');
  assert.equal(v.matched, 'history');
  assert.equal(v.matchedDate, '2026-10-01');
  assert.deepEqual(v.comparedWith.map((c) => c.date), ['2026-10-02', '2026-10-01']);
});

test('first run creates baselines, unchanged next day passes', async () => {
  const { daily, setDay } = setup();
  const day1 = await daily.runMany({ sites: [site] });
  assert.equal(day1.summary.baseline, 2);
  assert.equal(day1.alerts.length, 0);

  setDay('2026-10-02');
  const day2 = await daily.runMany({ sites: [site] });
  assert.equal(day2.summary.pass, 2);
  assert.equal(day2.sites[0].results[0].matched, 'reference');
});

test('a change against reference AND last trusted days raises an alert with URLs', async () => {
  const { daily, screenshots, setDay } = setup();
  await daily.runMany({ sites: [site] });
  setDay('2026-10-02');
  await daily.runMany({ sites: [site] });

  setDay('2026-10-03');
  screenshots.set('/about/', CHANGED);
  const day3 = await daily.runMany({ sites: [site] });
  assert.equal(day3.summary.alert, 1);
  const [alert] = day3.alerts;
  assert.equal(alert.reason, 'visual_change');
  assert.equal(alert.path, '/about/');
  assert.equal(alert.post_id, 7);
  assert.ok(alert.today_url && alert.reference_url && alert.diff_url);
  assert.deepEqual(alert.compared_with.map((c) => c.date), ['2026-10-02', '2026-10-01']);

  // Alerted captures are not trusted: the same change on day 4 is still an alert.
  setDay('2026-10-04');
  const day4 = await daily.runMany({ sites: [site] });
  assert.equal(day4.summary.alert, 1);
});

test('outdated reference falls back to trusted history and can auto-promote', async () => {
  const { daily, storage, screenshots, setDay } = setup();
  // Reference pinned to an old design, but recent days are consistent.
  screenshots.set('/about/', CHANGED_2);
  await daily.runMany({ sites: [site] }); // baseline = CHANGED_2
  screenshots.set('/about/', WHITE);
  setDay('2026-10-02');
  const d2 = await daily.runMany({ sites: [site] }); // differs from ref, no history yet
  assert.equal(d2.alerts.length, 1);

  // Accept the new design by pinning day 2 as the reference.
  await daily.setReference('acme', { date: '2026-10-02' });
  setDay('2026-10-03');
  const d3 = await daily.runMany({ sites: [site] });
  assert.equal(d3.summary.pass, 2);

  // Now pin the reference back to the old design: today matches history, not reference.
  await daily.setReference('acme', { date: '2026-10-01', urls: ['/about/'] });
  setDay('2026-10-04');
  const d4 = await daily.runMany({ sites: [site], options: { auto_promote_reference: true } });
  const about = d4.sites[0].results.find((r) => r.path === '/about/');
  assert.equal(about.status, 'pass');
  assert.equal(about.matched, 'history');
  assert.equal(about.matched_date, '2026-10-03');
  assert.equal(about.reference_outdated, true);
  assert.equal(about.reference_promoted, true);

  const ref = await storage.get('vrt/acme/daily/reference/about');
  assert.equal(ref.context.source_date, '2026-10-04');
});

test('HTTP errors alert and never become a baseline', async () => {
  const { daily, screenshots, storage } = setup();
  screenshots.set('/about/', { buffer: WHITE, httpStatus: 500 });
  const r = await daily.runMany({ sites: [site] });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].reason, 'http_error');
  assert.equal(await storage.get('vrt/acme/daily/reference/about'), null);
});

test('capture failures are reported as alerts', async () => {
  const { daily, screenshots } = setup();
  screenshots.set('/about/', new Error('net::ERR_NAME_NOT_RESOLVED'));
  const r = await daily.runMany({ sites: [site] });
  assert.equal(r.alerts[0].reason, 'capture_failed');
  assert.match(r.alerts[0].error, /ERR_NAME_NOT_RESOLVED/);
});

test('retention keeps only the last 7 days', async () => {
  const { daily, storage, setDay } = setup();
  for (let d = 1; d <= 10; d++) {
    setDay(`2026-10-${String(d).padStart(2, '0')}`);
    await daily.runMany({ sites: [site] });
  }
  const history = await daily.getHistory('acme');
  assert.deepEqual(
    history.dates.map((d) => d.date),
    ['2026-10-10', '2026-10-09', '2026-10-08', '2026-10-07', '2026-10-06', '2026-10-05', '2026-10-04'],
  );
  // reference survives retention
  assert.ok(await storage.get('vrt/acme/daily/reference/home'));
});

test('images_not_loaded is reported in the run, its alerts and the stored read-back', async () => {
  const { daily, screenshots, setDay } = setup();
  await daily.runMany({ sites: [site] });
  setDay('2026-10-02');
  screenshots.set('/about/', { buffer: CHANGED, imagesNotLoaded: 3 });
  const run = await daily.runMany({ sites: [site] });
  const about = run.sites[0].results.find((r) => r.path === '/about/');
  assert.equal(about.images_not_loaded, 3);
  assert.equal(run.sites[0].results.find((r) => r.path === '/').images_not_loaded, 0);
  assert.equal(run.alerts[0].images_not_loaded, 3);
  const stored = await daily.getHistory('acme', { date: '2026-10-02' });
  const page = stored.dates[0].pages.find((p) => p.path === '/about/');
  assert.equal(page.images_not_loaded, 3);
});
