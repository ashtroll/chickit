'use strict';
/**
 * Request logging, 404 handling and the final error handler. Errors are
 * returned as { error: { code, message, details? } }. Unexpected errors are
 * logged with a request id and shown to the client only as a generic message.
 */
const crypto = require('node:crypto');
const { AppError } = require('../lib/errors');

function requestLogger(logger) {
  return (req, res, next) => {
    req.id = crypto.randomUUID();
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      // Tracking tokens are bearer secrets; never write them to logs.
      const path = req.originalUrl.split('?')[0].replace(/^\/api\/orders\/[^/]+$/, '/api/orders/:token');
      logger.info('request', {
        id: req.id,
        method: req.method,
        path,
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1000000n),
      });
    });
    next();
  };
}

function apiNotFound(_req, _res, next) {
  next(new AppError(404, 'NOT_FOUND', 'Unknown API endpoint.'));
}

function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    let status = 500;
    let body = { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side. Please try again.' };
    if (err instanceof AppError) {
      status = err.status;
      body = { code: err.code, message: err.message };
      if (err.details) body.details = err.details;
    } else if (err.type === 'entity.too.large') {
      status = 413;
      body = { code: 'PAYLOAD_TOO_LARGE', message: 'Request is too large.' };
    } else if (err.type === 'entity.parse.failed') {
      status = 400;
      body = { code: 'MALFORMED_JSON', message: 'Request body is not valid JSON.' };
    } else {
      logger.error('unhandled error', { id: req.id, name: err.name, message: err.message, stack: err.stack });
    }
    if (res.headersSent) return res.end();
    if (status === 429) res.set('Retry-After', '60');
    return res.status(status).json({ error: body });
  };
}

module.exports = { requestLogger, apiNotFound, errorHandler };
