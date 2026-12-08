'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildContainer, createApp } = require('../src/app');
const { MemoryStorage } = require('../src/services/storage/memory.storage');
const { TEST_TOKEN, testConfig, silentLogger, makePng, FakeScreenshots } = require('./helpers');

const CHANGED = makePng({ rect: { x: 0, y: 0, w: 30, h: 30, color: [0, 0, 0] } }); // 9% diff

async function startServer() {
  const config = testConfig();
  const screenshots = new FakeScreenshots();
  const webhookCalls = [];
  const container = buildContainer({
    config,
    logger: silentLogger(),
    overrides: {
      storage: new MemoryStorage(),
      screenshots,
      webhook: { deliver: async (url, event, payload) => webhookCalls.push({ url, event, payload }) },
    },
  });
  const app = createApp(container);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, body, { token = TEST_TOKEN } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { 'X-Automation-Token': token }) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };

  return { call, screenshots, webhookCalls, container, close: () => new Promise((r) => server.close(r)) };
}

const site = {
  site_id: 'acme',
  post_id: 12,
  name: 'Acme',
  staging_url: 'https://staging.acme.test',
  live_url: 'https://acme.test',
  urls: ['/', '/about/', '/contact/'],
};

test('API', async (t) => {
  const api = await startServer();
  t.after(() => api.close());

  await t.test('health is public', async () => {
    const r = await api.call('GET', '/health', null, { token: null });
    assert.equal(r.status, 200);
  });

  await t.test('usage needs the token and reports the storage plan', async () => {
    assert.equal((await api.call('GET', '/api/v1/usage', null, { token: null })).status, 401);
    const r = await api.call('GET', '/api/v1/usage');
    assert.equal(r.status, 200);
    assert.equal(r.body.data.plan, 'memory');
    assert.equal(r.body.data.used_percent, null);
  });

  await t.test('rejects missing/invalid token', async () => {
    assert.equal((await api.call('GET', '/api/v1/jobs', null, { token: null })).status, 401);
    const r = await api.call('GET', '/api/v1/jobs', null, { token: 'wrong-token-xxxxxxxxxx' });
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'UNAUTHORIZED');
  });

  await t.test('validates payloads', async () => {
    const r = await api.call('POST', '/api/v1/vrt/before-after/staging/before', { site: { site_id: 'x', urls: [] } });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'VALIDATION_ERROR');
    assert.ok(r.body.error.details.some((d) => d.path === 'body.site.staging_url'));

    const badEnv = await api.call('POST', '/api/v1/vrt/before-after/prod/before', { site });
    assert.equal(badEnv.status, 422);
  });

  await t.test('after without before -> 409 BEFORE_NOT_FOUND', async () => {
    const r = await api.call('POST', '/api/v1/vrt/before-after/live/after', { site: { ...site, urls: undefined } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'BEFORE_NOT_FOUND');
  });

  await t.test('async before returns 202 + job, which completes', async () => {
    const r = await api.call('POST', '/api/v1/vrt/before-after/staging/before', {
      site,
      callback_url: 'https://wp.test/wp-json/vrt/v1/callback',
    });
    assert.equal(r.status, 202);
    assert.equal(r.body.data.status, 'queued');
    assert.match(r.headers.get('location'), /\/api\/v1\/jobs\//);

    const done = await api.container.queue.waitFor(r.body.data.job_id, 5000);
    assert.equal(done.status, 'completed');
    const job = await api.call('GET', `/api/v1/jobs/${r.body.data.job_id}`);
    assert.equal(job.body.data.result.summary.captured, 3);
    assert.equal(job.body.data.site_id, 'acme');
    assert.equal(api.webhookCalls.at(-1).event, 'vrt.job.completed');

    const state = await api.call('GET', '/api/v1/vrt/before-after/staging/acme');
    assert.equal(state.body.data.phase, 'before_completed');
  });

  await t.test('after (wait=true) compares against stored before', async () => {
    api.screenshots.set('staging.acme.test/about/', CHANGED);
    const r = await api.call('POST', '/api/v1/vrt/before-after/staging/after?wait=true', {
      site: { site_id: 'acme', staging_url: site.staging_url },
    });
    assert.equal(r.status, 200);
    const { summary, results } = r.body.data.result;
    assert.deepEqual({ pass: summary.pass, fail: summary.fail }, { pass: 2, fail: 1 });
    const about = results.find((x) => x.path === '/about/');
    assert.equal(about.diff_percent, 9);
    assert.ok(about.before.url && about.after.url && about.diff.url);

    const state = await api.call('GET', '/api/v1/vrt/before-after/staging/acme');
    assert.equal(state.body.data.phase, 'after_completed');
    assert.equal(state.body.data.summary.fail, 1);
  });

  await t.test('new before resets the cycle (single instance)', async () => {
    api.screenshots.pages.clear();
    const r = await api.call('POST', '/api/v1/vrt/before-after/staging/before?wait=true', { site: { ...site, urls: ['/'] } });
    assert.equal(r.status, 200);
    const state = await api.call('GET', '/api/v1/vrt/before-after/staging/acme');
    assert.equal(state.body.data.results.length, 1);
    assert.equal(state.body.data.phase, 'before_completed');
  });

  await t.test('staging vs live', async () => {
    api.screenshots.set('https://acme.test/contact/', CHANGED);
    const r = await api.call('POST', '/api/v1/vrt/compare?wait=true', { site });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.result.summary.fail, 1);
    const got = await api.call('GET', '/api/v1/vrt/compare/acme');
    assert.equal(got.body.data.results.length, 3);
  });

  await t.test('daily returns alerts in the response', async () => {
    api.screenshots.pages.clear();
    const first = await api.call('POST', '/api/v1/vrt/daily?wait=true', { sites: [site] });
    assert.equal(first.body.data.result.summary.baseline, 3);
    assert.deepEqual(first.body.data.result.alerts, []);

    api.screenshots.set('https://acme.test/about/', CHANGED);
    const r = await api.call('POST', '/api/v1/vrt/daily?wait=true', { sites: [site] });
    const { alerts } = r.body.data.result;
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].page_url, 'https://acme.test/about/');

    const history = await api.call('GET', '/api/v1/vrt/daily/acme');
    assert.equal(history.status, 200);
    assert.equal(history.body.data.reference.length, 3);

    const ref = await api.call('POST', '/api/v1/vrt/daily/acme/reference', { urls: ['/about/'] });
    assert.equal(ref.body.data.promoted, 1);
  });

  await t.test('unknown job -> 404', async () => {
    const r = await api.call('GET', '/api/v1/jobs/00000000-0000-4000-8000-000000000000');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'JOB_NOT_FOUND');
  });

  await t.test('purge site', async () => {
    const r = await api.call('DELETE', '/api/v1/sites/acme');
    assert.equal(r.status, 200);
    assert.equal((await api.call('GET', '/api/v1/vrt/compare/acme')).status, 404);
  });
});
