'use strict';
/**
 * Product image handling.
 *
 * Uploads go through three independent checks: file extension, declared MIME
 * type and the file's real signature (magic bytes). The image is then decoded
 * and re-encoded with sharp, which:
 *   - proves the file is a real image (corrupt or polyglot files fail to decode),
 *   - strips EXIF metadata such as phone GPS coordinates,
 *   - resizes multi-megabyte phone photos to a web-friendly size.
 * Files are saved under a random UUID name, so user-supplied names never touch
 * the filesystem.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { badRequest } = require('../lib/errors');

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_DIMENSION = 1200;
const EXTENSION_TYPES = Object.freeze({ '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp' });
const MIME_TYPES = Object.freeze({ 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' });
const STORED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

/** Identify the real file type from its first bytes. */
function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Image type implied by the client-supplied file name and MIME type (undefined when not allowed). */
function declaredTypes(originalName, mimeType) {
  return {
    byExt: EXTENSION_TYPES[path.extname(String(originalName || '')).toLowerCase()],
    byMime: MIME_TYPES[String(mimeType || '').toLowerCase()],
  };
}

const unsupportedTypeError = () =>
  badRequest('Only JPG, JPEG, PNG and WebP images are allowed.', { image: 'Unsupported file type.' });
const tooLargeError = () => badRequest('Images must be 5 MB or smaller.', { image: 'File is too large.' });

/** Cheap pre-check used by multer before the file body is buffered. */
function isAllowedDeclaredType(originalName, mimeType) {
  const { byExt, byMime } = declaredTypes(originalName, mimeType);
  return Boolean(byExt && byMime);
}

function assertValidUpload(file) {
  const { byExt, byMime } = declaredTypes(file.originalname, file.mimetype);
  const bySignature = detectImageType(file.buffer);
  if (!byExt || !byMime) throw unsupportedTypeError();
  if (file.size > MAX_UPLOAD_BYTES) throw tooLargeError();
  if (!bySignature || bySignature !== byExt || bySignature !== byMime) {
    throw badRequest('The file content does not match a JPG, PNG or WebP image.', { image: 'File content is not a valid image.' });
  }
}

/** Resolve a stored filename to an absolute path, refusing anything outside uploadsDir. */
function safeUploadPath(uploadsDir, filename) {
  if (typeof filename !== 'string' || !STORED_NAME.test(filename)) return null;
  const root = path.resolve(uploadsDir);
  const full = path.resolve(root, filename);
  return full.startsWith(root + path.sep) ? full : null;
}

/** Validate, re-encode and store an uploaded file. Returns the stored filename. */
async function storeUploadedImage(uploadsDir, file) {
  assertValidUpload(file);
  let output;
  try {
    output = await sharp(file.buffer, { limitInputPixels: 50_000_000, failOn: 'error' })
      .rotate() // respect EXIF orientation before the metadata is dropped
      .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    throw badRequest('The image could not be read. Please upload a different photo.', { image: 'Image is damaged or unsupported.' });
  }
  return writeImage(uploadsDir, output);
}

/** Atomically write already-encoded WebP bytes under a fresh random name. */
function writeImage(uploadsDir, webpBuffer) {
  const filename = `${crypto.randomUUID()}.webp`;
  const finalPath = safeUploadPath(uploadsDir, filename);
  const tmpPath = `${finalPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, webpBuffer, { mode: 0o640 });
  fs.renameSync(tmpPath, finalPath);
  return filename;
}

/**
 * Delete an image file only if no product references it any more.
 * Must be called after the referencing row has been updated or deleted.
 */
function deleteImageIfUnreferenced(db, uploadsDir, filename, logger) {
  if (!filename) return false;
  const stillUsed = db.prepare('SELECT 1 FROM products WHERE image_filename = ? LIMIT 1').get(filename);
  if (stillUsed) return false;
  const full = safeUploadPath(uploadsDir, filename);
  if (!full) {
    logger?.warn('refused to delete image with unexpected name');
    return false;
  }
  try {
    fs.unlinkSync(full);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') logger?.error('image delete failed', { code: err.code });
    return false;
  }
}

/** Remove a just-written file after a failed database write (best effort). */
function discardImage(uploadsDir, filename) {
  const full = safeUploadPath(uploadsDir, filename);
  if (full) fs.rmSync(full, { force: true });
}

module.exports = {
  MAX_UPLOAD_BYTES,
  detectImageType,
  isAllowedDeclaredType,
  unsupportedTypeError,
  tooLargeError,
  safeUploadPath,
  storeUploadedImage,
  writeImage,
  deleteImageIfUnreferenced,
  discardImage,
};
