'use strict';

const { loadConfig } = require('./config');
const { createLogger } = require('./lib/logger');
const { buildContainer, createApp } = require('./app');

const SHUTDOWN_GRACE_MS = 60_000;

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const logger = createLogger({ level: config.logLevel });
  const container = buildContainer({ config, logger });
  const app = createApp(container);

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, env: config.env, storage: config.storage.driver }, 'VRT service listening');
  });
  // Long-poll (`?wait=true`) requests can legitimately run for minutes.
  server.requestTimeout = config.jobs.syncWaitTimeoutMs + 30_000;

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down: draining jobs');
    server.close();
    const { unfinished } = await container.queue.drain(SHUTDOWN_GRACE_MS);
    if (unfinished) logger.warn({ unfinished }, 'Exiting with unfinished jobs');
    await container.screenshots.close();
    logger.info('Shutdown complete');
    process.exit(0);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error({ reason }, 'Unhandled promise rejection'));
}

main();
