// The one way Fenix knows what it is still doing, so a restart waits for it: answers, analyses, confirmed changes and
// GitLab messages are tracked while they run, and app.js drains them before it exits.

/** @type {Set<Promise<void>>} */
const running = new Set();

/**
 * Count work as running until it ends, however it ends.
 * @template T
 * @param {Promise<T>} work
 * @returns {Promise<T>} the same work; its failure stays the caller's to handle
 */
export function track(work) {
  const ended = work.then(
    () => {},
    () => {},
  );
  running.add(ended);
  void ended.then(() => running.delete(ended));
  return work;
}

/**
 * Wait for the running work, and for what starts meanwhile.
 * @param {number} ms - at most this long
 * @returns {Promise<number>} how much was still running when the time was up
 */
export async function drain(ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let late = false;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(undefined);
    }, ms);
  });
  while (running.size && !late) await Promise.race([Promise.all(running), deadline]);
  clearTimeout(timer);
  return running.size;
}
