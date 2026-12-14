const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

let cache = null;
let inFlight = null;

/**
 * Return cached public catalog payload/JSON, deduplicating concurrent refreshes.
 * Once populated, returns immediately even past TTL while refreshing quietly in the background
 * so visitors never block on an Atlas round-trip; cleared on admin edits or reviews.
 */
function startRefresh(loader) {
  if (!inFlight) {
    inFlight = (async () => {
      const payload = await loader();
      const json = JSON.stringify(payload);
      const bySlug = new Map();
      for (const p of payload.products || []) {
        if (p && p.id) {
          bySlug.set(p.id, JSON.stringify({ product: p }));
        }
      }
      cache = {
        payload,
        json,
        bySlug,
        expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
      };
      return cache;
    })().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function getPublicCatalog(loader) {
  if (cache) {
    if (Date.now() >= cache.expiresAt) {
      startRefresh(loader).catch(() => {});
    }
    return cache;
  }
  return startRefresh(loader);
}

function invalidateCatalogCache() {
  cache = null;
}

module.exports = {
  getPublicCatalog,
  invalidateCatalogCache,
};
