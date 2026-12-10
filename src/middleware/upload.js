'use strict';
/**
 * Multer configuration for product photos. Files are held in memory (max 5 MB,
 * one file) so they can be signature-checked and re-encoded before anything is
 * written to disk.
 */
const multer = require('multer');
const { MAX_UPLOAD_BYTES, isAllowedDeclaredType } = require('../services/images');
const { badRequest } = require('../lib/errors');

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, fieldSize: 2048, parts: 12 },
  fileFilter(_req, file, cb) {
    if (!isAllowedDeclaredType(file.originalname, file.mimetype)) {
      return cb(badRequest('Only JPG, JPEG, PNG and WebP images are allowed.', { image: 'Unsupported file type.' }));
    }
    return cb(null, true);
  },
}).single('image');

/** Wraps multer so its errors become friendly 400 responses. */
function productImageUpload(req, res, next) {
  parser(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return next(badRequest('Images must be 5 MB or smaller.', { image: 'File is too large.' }));
      return next(badRequest('The upload could not be processed. Attach a single image named "image".'));
    }
    return next(err);
  });
}

module.exports = { productImageUpload };
