// The one way Fenix caches something it fetches (a directory, a label list, an identity): every caller shares
// one load while it runs, the result is reused for `ttlMs`, and a failed load is not kept, so the next call
// tries again. Use it instead of an `{ at, value }` object and a timestamp check.

/**
 * @template T
 * @param {number} ttlMs - how long a finished load is reused
 * @param {() => Promise<T>} load
 * @returns {() => Promise<T>}
 */
export function cachedFor(ttlMs, load) {
  /** @type {Promise<T> | null} */
  let value = null;
  let at = 0;
  return () => {
    if (!value || Date.now() - at > ttlMs) {
      at = Date.now();
      const loading = load();
      value = loading;
      loading.catch(() => {
        if (value === loading) value = null;
      });
    }
    return value;
  };
}
