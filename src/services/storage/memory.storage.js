'use strict';

const { toContext } = require('./storage.interface');
const { readPngSize } = require('../browser/screenshot.service');

/**
 * In-process storage used by the test-suite and for local dry-runs
 * (STORAGE_DRIVER=memory). Never use in production: data dies with the process.
 */
class MemoryStorage {
  constructor() {
    this.items = new Map();
    this.versionSeq = 1;
  }

  async upload(buffer, publicId, { context } = {}) {
    const version = this.versionSeq++;
    const { width, height } = readPngSize(buffer);
    const item = {
      buffer,
      asset: {
        publicId,
        url: `memory://${publicId}?v=${version}`,
        thumbnailUrl: `memory://${publicId}?v=${version}&thumb=1`,
        version,
        width,
        height,
        bytes: buffer.length,
        createdAt: new Date().toISOString(),
        context: toContext(context),
      },
    };
    this.items.set(publicId, item);
    return { ...item.asset };
  }

  async copy(sourceAsset, publicId, opts) {
    const src = this.items.get(sourceAsset.publicId);
    if (!src) throw new Error(`Source asset not found: ${sourceAsset.publicId}`);
    return this.upload(src.buffer, publicId, opts);
  }

  async get(publicId) {
    const item = this.items.get(publicId);
    return item ? { ...item.asset } : null;
  }

  async download(asset) {
    const item = this.items.get(asset.publicId);
    if (!item) throw new Error(`Asset not found: ${asset.publicId}`);
    return item.buffer;
  }

  async list(prefix) {
    return [...this.items.entries()]
      .filter(([id]) => id.startsWith(prefix))
      .map(([, item]) => ({ ...item.asset }));
  }

  async deleteByPrefix(prefix) {
    for (const id of [...this.items.keys()]) if (id.startsWith(prefix)) this.items.delete(id);
  }

  async deleteMany(publicIds) {
    for (const id of publicIds) this.items.delete(id);
  }

  async ping() {}

  /** Usage of the in-memory store (tests / local runs): no plan limits. */
  async usage() {
    return { plan: 'memory', last_updated: null, credits: null, storage: null, bandwidth: null, transformations: null, objects: { usage: this.items.size }, used_percent: null };
  }
}

module.exports = { MemoryStorage };
