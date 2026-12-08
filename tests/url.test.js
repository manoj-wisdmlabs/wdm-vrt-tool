'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { slugifyPath, toPath, buildUrl, uniquePages, sanitizeId } = require('../src/utils/url');

test('slugifyPath produces stable, storage-safe slugs', () => {
  assert.equal(slugifyPath('/'), 'home');
  assert.equal(slugifyPath(''), 'home');
  assert.equal(slugifyPath('/about-us/'), 'about-us');
  assert.equal(slugifyPath('/shop/category/shoes/'), 'shop__category__shoes');
  assert.equal(slugifyPath('/shop/?page=2'), 'shop__page__2');
  assert.equal(slugifyPath('https://example.com/About Us/'), 'about-us');
  assert.equal(slugifyPath('/a'.repeat(200)).length <= 120, true);
});

test('toPath reduces absolute URLs to path + query', () => {
  assert.equal(toPath('https://x.com/a/b?c=1'), '/a/b?c=1');
  assert.equal(toPath('contact'), '/contact');
  assert.equal(toPath('/'), '/');
});

test('buildUrl joins base and path without double slashes', () => {
  assert.equal(buildUrl('https://x.com/', '/about/'), 'https://x.com/about/');
  assert.equal(buildUrl('https://x.com', 'https://other.com/about/'), 'https://x.com/about/');
});

test('uniquePages de-duplicates by slug', () => {
  const pages = uniquePages(['/', 'https://x.com/', '/about', '/about/']);
  assert.deepEqual(pages.map((p) => p.slug), ['home', 'about']);
});

test('sanitizeId', () => {
  assert.equal(sanitizeId('My Site.com'), 'my-site-com');
  assert.equal(sanitizeId(42), '42');
});
