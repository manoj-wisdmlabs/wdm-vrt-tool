'use strict';

const { v2: cloudinary } = require('cloudinary');
const { toContext } = require('./storage.interface');
const { AppError } = require('../../lib/errors');

const LIST_PAGE_SIZE = 500;
const DELETE_CHUNK = 100;
const THUMB_WIDTH = 480;

class CloudinaryStorage {
  constructor({ config, logger }) {
    const c = config.storage.cloudinary;
    const creds = c.url ? parseCloudinaryUrl(c.url) : { cloudName: c.cloudName, apiKey: c.apiKey, apiSecret: c.apiSecret };
    cloudinary.config({ cloud_name: creds.cloudName, api_key: creds.apiKey, api_secret: creds.apiSecret, secure: true });
    this.sdk = cloudinary;
    this.logger = logger.child({ component: 'cloudinary' });
  }

  upload(buffer, publicId, { context, tags } = {}) {
    return new Promise((resolve, reject) => {
      const stream = this.sdk.uploader.upload_stream(
        {
          public_id: publicId,
          resource_type: 'image',
          type: 'upload',
          format: 'png',
          overwrite: true,
          invalidate: true,
          unique_filename: false,
          context: toContext(context),
          tags,
        },
        (err, result) => (err ? reject(wrap(err, 'upload', publicId)) : resolve(this.normalize(result, context))),
      );
      stream.end(buffer);
    });
  }

  /** Server-side copy: Cloudinary fetches the source URL itself, nothing transits this server. */
  async copy(sourceAsset, publicId, { context, tags } = {}) {
    try {
      const result = await this.sdk.uploader.upload(sourceAsset.url, {
        public_id: publicId,
        resource_type: 'image',
        type: 'upload',
        overwrite: true,
        invalidate: true,
        unique_filename: false,
        context: toContext(context),
        tags,
      });
      return this.normalize(result, context);
    } catch (err) {
      throw wrap(err, 'copy', publicId);
    }
  }

  async get(publicId) {
    try {
      const result = await this.sdk.api.resource(publicId, { resource_type: 'image', type: 'upload', context: true });
      return this.normalize(result);
    } catch (err) {
      if (httpCode(err) === 404) return null;
      throw wrap(err, 'get', publicId);
    }
  }

  async download(asset) {
    const res = await fetch(asset.url);
    if (!res.ok) {
      throw new AppError(`Failed to download ${asset.publicId}: HTTP ${res.status}`, {
        status: 502,
        code: 'STORAGE_DOWNLOAD_FAILED',
      });
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async list(prefix) {
    const assets = [];
    let cursor;
    do {
      let page;
      try {
        page = await this.sdk.api.resources({
          type: 'upload',
          resource_type: 'image',
          prefix,
          context: true,
          max_results: LIST_PAGE_SIZE,
          next_cursor: cursor,
        });
      } catch (err) {
        throw wrap(err, 'list', prefix);
      }
      for (const r of page.resources) assets.push(this.normalize(r));
      cursor = page.next_cursor;
    } while (cursor);
    return assets;
  }

  async deleteByPrefix(prefix) {
    try {
      let result;
      do {
        result = await this.sdk.api.delete_resources_by_prefix(prefix, { resource_type: 'image', invalidate: true });
      } while (result?.partial);
    } catch (err) {
      throw wrap(err, 'deleteByPrefix', prefix);
    }
  }

  async deleteMany(publicIds) {
    for (let i = 0; i < publicIds.length; i += DELETE_CHUNK) {
      const chunk = publicIds.slice(i, i + DELETE_CHUNK);
      try {
        await this.sdk.api.delete_resources(chunk, { resource_type: 'image', invalidate: true });
      } catch (err) {
        throw wrap(err, 'deleteMany', chunk[0]);
      }
    }
  }

  async ping() {
    await this.sdk.api.ping();
  }

  /**
   * Plan usage (Admin API `GET /usage`, one rate-limited call). The free plan reports a `credits` object; other
   * plans report storage / bandwidth / transformations. `used_percent` is the highest of them, so the plugin can
   * warn before any limit is hit without knowing the plan.
   */
  async usage() {
    let u;
    try {
      u = await this.sdk.api.usage();
    } catch (err) {
      throw wrap(err, 'usage', '');
    }
    return normalizeUsage(u);
  }

  normalize(r, fallbackContext) {
    const thumbnailUrl = this.sdk.url(r.public_id, {
      secure: true,
      version: r.version,
      transformation: [{ width: THUMB_WIDTH, crop: 'limit' }, { fetch_format: 'auto', quality: 'auto' }],
    });
    return {
      publicId: r.public_id,
      url: r.secure_url,
      thumbnailUrl,
      version: r.version,
      width: r.width,
      height: r.height,
      bytes: r.bytes,
      createdAt: r.created_at,
      context: r.context?.custom || toContext(fallbackContext),
    };
  }
}

/** cloudinary://<api_key>:<api_secret>@<cloud_name> */
function parseCloudinaryUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'cloudinary:' || !u.hostname || !u.username || !u.password) {
    throw new Error('CLOUDINARY_URL must look like cloudinary://<api_key>:<api_secret>@<cloud_name>');
  }
  return { cloudName: u.hostname, apiKey: decodeURIComponent(u.username), apiSecret: decodeURIComponent(u.password) };
}

function httpCode(err) {
  return err?.error?.http_code ?? err?.http_code;
}

function wrap(err, op, target) {
  const inner = err?.error || err;
  return new AppError(`Cloudinary ${op} failed for "${target}": ${inner?.message || 'unknown error'}`, {
    status: 502,
    code: 'STORAGE_ERROR',
  });
}

function pick(o) {
  if (!o || typeof o !== 'object') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { usage: n(o.usage), limit: n(o.limit), used_percent: n(o.used_percent) };
}

function normalizeUsage(u = {}) {
  const parts = {
    credits: pick(u.credits),
    storage: pick(u.storage),
    bandwidth: pick(u.bandwidth),
    transformations: pick(u.transformations),
  };
  const pcts = Object.values(parts).map((p) => p && p.used_percent).filter((v) => typeof v === 'number');
  return {
    plan: typeof u.plan === 'string' ? u.plan : null,
    last_updated: typeof u.last_updated === 'string' ? u.last_updated : null,
    ...parts,
    objects: u.objects && typeof u.objects.usage === 'number' ? { usage: u.objects.usage } : null,
    used_percent: pcts.length ? Math.max(...pcts) : null,
  };
}

module.exports = { normalizeUsage, CloudinaryStorage };
