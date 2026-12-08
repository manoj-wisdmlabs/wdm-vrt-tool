'use strict';

const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const pinoHttp = require('pino-http');

const { createKeys } = require('./services/storage/keys');
const { createStorage } = require('./services/storage');
const { ScreenshotService } = require('./services/browser/screenshot.service');
const { BeforeAfterService } = require('./services/vrt/beforeAfter.service');
const { CompareService } = require('./services/vrt/compare.service');
const { DailyService } = require('./services/vrt/daily.service');
const { WebhookService } = require('./services/webhook/webhook.service');
const { JobQueue } = require('./jobs/jobQueue');
const { createVrtController, createJobController } = require('./controllers/vrt.controller');
const { createApiRouter } = require('./routes');
const { notFound, errorHandler } = require('./middleware/errorHandler');
const pkg = require('../package.json');

/**
 * Composition root. Every dependency can be overridden (tests inject an
 * in-memory storage and a fake screenshot service).
 */
function buildContainer({ config, logger, overrides = {} }) {
  const keys = overrides.keys || createKeys(config.storage.rootFolder);
  const storage = overrides.storage || createStorage({ config, logger });
  const screenshots = overrides.screenshots || new ScreenshotService({ config, logger });
  const webhook = overrides.webhook || new WebhookService({ config, logger });
  const queue = overrides.queue || new JobQueue({ config, logger, webhook });
  const deps = { storage, screenshots, keys, config };

  return {
    config,
    logger,
    keys,
    storage,
    screenshots,
    webhook,
    queue,
    beforeAfter: new BeforeAfterService(deps),
    compare: new CompareService(deps),
    daily: new DailyService({ ...deps, clock: overrides.clock }),
  };
}

function createApp(container) {
  const { config, logger, queue, storage } = container;
  const app = express();

  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  app.use(helmet());
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = req.get('x-request-id') || crypto.randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      autoLogging: { ignore: (req) => req.url === '/health' },
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  // Liveness: process is up.
  app.get('/health', (_req, res) => res.json({ status: 'ok', version: pkg.version }));

  // Readiness: storage reachable + queue state.
  app.get('/ready', async (_req, res) => {
    try {
      await storage.ping();
      res.json({ status: 'ready', storage: config.storage.driver, queue: queue.stats() });
    } catch (err) {
      res.status(503).json({ status: 'unavailable', reason: err.message });
    }
  });

  const vrt = createVrtController(container);
  const jobs = createJobController(container);
  app.use('/api/v1', createApiRouter({ vrt, jobs, config }));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { buildContainer, createApp };
