// Runs the static lint in a worker thread with a time limit, one source at a time, so no input can hold up the server.
import { Worker } from 'node:worker_threads';

const LIMIT_MS = 8000;
const MAX_WAITING = 16;

export class ScanError extends Error {}

let worker = null;
let last = Promise.resolve();
let waiting = 0;

function start() {
  worker = new Worker(new URL('./scan-worker.mjs', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 256 } });
  worker.unref();
}

/** Load the lint before the first request needs it. */
export const warmUp = () => worker || start();

function runOne(job, limit) {
  if (!worker) start();
  const w = worker;
  return new Promise((resolve, reject) => {
    // Only these listeners are removed: a worker thread keeps some of its own, and without them no later answer arrives.
    const on = {
      message: (m) => (m.failed ? settle(reject, new ScanError('The source could not be scanned. Try a smaller part of the file.')) : settle(resolve, m.hits)),
      error: () => settle(reject, new ScanError('The source could not be scanned. Try a smaller part of the file.'), true),
      exit: () => settle(reject, new ScanError('The scan stopped early. Try again.'), true),
    };
    const settle = (fn, value, broken) => {
      clearTimeout(timer);
      for (const [name, f] of Object.entries(on)) w.off(name, f);
      if (broken) {
        worker = null;
        w.on('error', () => {});
        w.terminate();
      }
      fn(value);
    };
    // The timer keeps the process alive while a scan runs; the idle worker does not.
    const timer = setTimeout(() => settle(reject, new ScanError(`The scan took longer than ${limit / 1000} s and was stopped. Send a smaller part of the file, without embedded data.`), true), limit);
    for (const [name, f] of Object.entries(on)) w.on(name, f);
    w.postMessage(job);
  });
}

/** Every hit of the static rules on one source: { source, ext, version } → [{ rule, level, title, line, snippet, fix, wcag }]. */
export async function scanSource(job, { limit = LIMIT_MS } = {}) {
  if (waiting >= MAX_WAITING) throw new ScanError('Too many scans are waiting. Try again in a few seconds.');
  waiting += 1;
  const mine = last.then(() => runOne(job, limit));
  last = mine.catch(() => {});
  try {
    return await mine;
  } finally {
    waiting -= 1;
  }
}
