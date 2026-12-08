'use strict';

const { AppError, NotFoundError } = require('../lib/errors');

function notFound(req, _res, next) {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`, 'ROUTE_NOT_FOUND'));
}

function errorHandler(err, req, res, _next) {
  let error = err;
  if (err?.type === 'entity.parse.failed') {
    error = new AppError('Malformed JSON body', { status: 400, code: 'INVALID_JSON' });
  } else if (err?.type === 'entity.too.large') {
    error = new AppError('Request body too large', { status: 413, code: 'PAYLOAD_TOO_LARGE' });
  } else if (!(err instanceof AppError)) {
    error = new AppError('Internal server error');
  }

  if (error.status >= 500) req.log?.error({ err }, 'Request failed');

  res.status(error.status).json({
    success: false,
    error: {
      code: error.code,
      message: error.expose ? error.message : 'Internal server error',
      ...(error.details && { details: error.details }),
    },
    request_id: req.id,
  });
}

module.exports = { notFound, errorHandler };
