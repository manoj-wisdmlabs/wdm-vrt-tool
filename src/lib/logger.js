'use strict';

const pino = require('pino');

function createLogger({ level = 'info' } = {}) {
  return pino({
    level,
    base: { service: 'vrt-automation' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers["x-automation-token"]',
        'req.headers.authorization',
        '*.password',
        '*.*.password',
      ],
      censor: '[REDACTED]',
    },
  });
}

module.exports = { createLogger };
