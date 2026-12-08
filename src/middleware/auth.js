'use strict';

const crypto = require('crypto');
const { UnauthorizedError } = require('../lib/errors');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Accepts the shared token as `X-Automation-Token: <token>` (same header the
 * TechOps plugin already sends) or `Authorization: Bearer <token>`.
 */
function requireToken(apiToken) {
  return (req, _res, next) => {
    const header = req.get('x-automation-token');
    const bearer = req.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
    const token = header || bearer;
    if (!token || !safeEqual(token, apiToken)) return next(new UnauthorizedError());
    next();
  };
}

module.exports = { requireToken, safeEqual };
