/* Early catalog prefetch + short-lived live API sessionStorage cache.
   Never stores stale products.js data; only caches verified /api/products responses. */
(function (global) {
  var CACHE_KEY = "nb_live_catalog_v2";
  var CACHE_TTL_MS = 5 * 60 * 1000;
  var inflight = null;

  function readCached() {
    try {
      var raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (
        !parsed ||
        !Array.isArray(parsed.products) ||
        typeof parsed.ts !== "number" ||
        Date.now() - parsed.ts > CACHE_TTL_MS
      ) {
        return null;
      }
      return {
        products: parsed.products,
        categories: Array.isArray(parsed.categories) ? parsed.categories : null,
      };
    } catch (e) {
      return null;
    }
  }

  function writeCached(data) {
    if (!data || !Array.isArray(data.products)) return;
    try {
      sessionStorage.setItem(
        CACHE_KEY,
        JSON.stringify({
          ts: Date.now(),
          categories: Array.isArray(data.categories) ? data.categories : [],
          products: data.products,
        })
      );
    } catch (e) {
      /* ignore quota / private mode */
    }
  }

  async function runFetchWithRetry() {
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        var res = await fetch("/api/products");
        if (!res.ok) throw new Error("api");
        var data = await res.json();
        if (data && Array.isArray(data.products)) {
          writeCached(data);
          return { ok: true, data: data };
        }
        throw new Error("invalid");
      } catch (err) {
        if (attempt === 0) {
          await new Promise(function (r) {
            setTimeout(r, 350);
          });
        }
      }
    }
    return { ok: false, data: null };
  }

  function fetchLive() {
    if (!inflight) {
      inflight = runFetchWithRetry().finally(function () {
        inflight = null;
      });
    }
    return inflight;
  }

  function refreshLive() {
    inflight = null;
    return fetchLive();
  }

  global.NastroCatalogBoot = {
    readCached: readCached,
    writeCached: writeCached,
    fetchLive: fetchLive,
    refreshLive: refreshLive,
  };

  // Start /api/products immediately in <head> before body scripts finish parsing
  fetchLive();
})(window);
