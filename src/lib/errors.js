'use strict';

/**
 * Operational errors carry an HTTP status and a stable machine-readable code
 * so the WordPress plugin can branch on `error.code` instead of messages.
 */
class AppError extends Error {
  constructor(message, { status = 500, code = 'INTERNAL_ERROR', details } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = status < 500;
  }
}

class ValidationError extends AppError {
  constructor(message, details) {
    super(message, { status: 422, code: 'VALIDATION_ERROR', details });
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Missing or invalid API token') {
    super(message, { status: 401, code: 'UNAUTHORIZED' });
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Resource not found', code = 'NOT_FOUND') {
    super(message, { status: 404, code });
  }
}

class ConflictError extends AppError {
  constructor(message, code = 'CONFLICT', details) {
    super(message, { status: 409, code, details });
  }
}

class QueueFullError extends AppError {
  constructor() {
    super('Job queue is full, retry later', { status: 503, code: 'QUEUE_FULL' });
  }
}

module.exports = { AppError, ValidationError, UnauthorizedError, NotFoundError, ConflictError, QueueFullError };
