'use strict';

const crypto = require('crypto');

const MAX_SLUG_LENGTH = 120;

/** Strip trailing slashes from a base URL: "https://a.com/" -> "https://a.com". */
function normalizeBaseUrl(url) {
  return String(url).trim().replace(/\/+$/, '');
}

/**
 * Accepts either a path ("/about/") or an absolute URL and returns a path
 * (with query string) relative to the site root. Absolute URLs are reduced
 * to their path so the same entry can be replayed against staging and live.
 */
function toPath(entry) {
  const raw = String(entry).trim();
  if (/^https?:\/\//i.test(raw)) {
    const u = new URL(raw);
    return `${u.pathname}${u.search}` || '/';
  }
  return raw.startsWith('/') ? raw : `/${raw}`;
}

/** Join a base URL with a path. */
function buildUrl(baseUrl, urlPath) {
  return `${normalizeBaseUrl(baseUrl)}${toPath(urlPath)}`;
}

/** Append a cache-busting query param (same trick as the TechOps pipeline). */
function withCacheBuster(url) {
  const u = new URL(url);
  u.searchParams.set('nocache', String(Date.now()));
  return u.toString();
}

/**
 * Deterministic, storage-safe slug for a page path. The same path always maps
 * to the same slug, which is what lets "after" find its "before" in storage
 * without the server keeping any state.
 *   "/"              -> "home"
 *   "/about-us/"     -> "about-us"
 *   "/shop/?page=2"  -> "shop__page-2"
 */
function slugifyPath(urlPath) {
  const p = toPath(urlPath);
  let slug = safeDecode(p)
    .toLowerCase()
    .replace(/^\/+|\/+$/g, '')
    .replace(/[?&#=/]+/g, '__')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (!slug) slug = 'home';
  if (slug.length > MAX_SLUG_LENGTH) {
    const hash = crypto.createHash('sha1').update(p).digest('hex').slice(0, 8);
    slug = `${slug.slice(0, MAX_SLUG_LENGTH - 9)}-${hash}`;
  }
  return slug;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Storage-safe identifier for site ids coming from WordPress. */
function sanitizeId(id) {
  return String(id)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** De-duplicate page entries by slug, preserving order. */
function uniquePages(urls) {
  const seen = new Map();
  for (const entry of urls) {
    const path = toPath(entry);
    const slug = slugifyPath(path);
    if (!seen.has(slug)) seen.set(slug, { path, slug });
  }
  return [...seen.values()];
}

module.exports = { normalizeBaseUrl, toPath, buildUrl, withCacheBuster, slugifyPath, sanitizeId, uniquePages };
