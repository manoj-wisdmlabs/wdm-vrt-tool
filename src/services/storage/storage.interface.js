'use strict';

/**
 * Storage provider contract. Implementations: CloudinaryStorage (production),
 * MemoryStorage (tests / local dry-runs).
 *
 * Asset shape returned by every method:
 * @typedef {object} Asset
 * @property {string} publicId
 * @property {string} url           full-resolution, versioned, cache-safe URL
 * @property {string} thumbnailUrl  width-limited preview for list views
 * @property {number} version
 * @property {number} width
 * @property {number} height
 * @property {number} bytes
 * @property {string} createdAt     ISO timestamp
 * @property {Record<string,string>} context  string metadata stored with the asset
 *
 * Methods:
 *   upload(buffer, publicId, { context?, tags? })        -> Promise<Asset>
 *   copy(sourceAsset, publicId, { context?, tags? })     -> Promise<Asset>
 *   get(publicId)                                         -> Promise<Asset|null>
 *   download(asset)                                       -> Promise<Buffer>
 *   list(prefix)                                          -> Promise<Asset[]>
 *   deleteByPrefix(prefix)                                -> Promise<void>
 *   deleteMany(publicIds)                                 -> Promise<void>
 *   ping()                                                -> Promise<void>
 */

/** Cloudinary context values must be strings. */
function toContext(obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return out;
}

module.exports = { toContext };
