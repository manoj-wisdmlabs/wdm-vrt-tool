'use strict';

/**
 * Map over items with at most `limit` promises in flight.
 * Results keep input order; a rejected mapper rejects the whole call,
 * so mappers that should not abort the batch must catch their own errors.
 */
async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index], index);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

module.exports = { mapWithConcurrency };
