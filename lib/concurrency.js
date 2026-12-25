'use strict';

async function mapLimit(items, limit, mapper) {
  const list = Array.isArray(items) ? items : [];
  const concurrency = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  const results = new Array(list.length);
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const index = next++;
      results[index] = await mapper(list[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return results;
}

function singleflight(pending, key, factory) {
  if (pending.has(key)) return pending.get(key);
  const task = Promise.resolve().then(factory).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

module.exports = { mapLimit, singleflight };
