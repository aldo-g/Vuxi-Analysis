/**
 * In-memory FIFO queue that runs at most `maxRunning` jobs at once.
 * shortcut: server.js restarts interrupted jobs from the database, move to a persistent queue when running more than one instance.
 */
function createJobQueue({ maxRunning, maxWaiting, onStart, onWaiting, onFail }) {
  const waiting = [];
  let running = 0;

  function drain() {
    while (running < maxRunning && waiting.length) {
      const { jobId, work } = waiting.shift();
      running++;
      onStart(jobId);
      work()
        .catch(err => onFail(jobId, err))
        .catch(err => console.error(`Failure handler for job ${jobId} threw:`, err))
        .finally(() => { running--; drain(); });
    }
    waiting.forEach(({ jobId }, i) => onWaiting(jobId, i + 1));
  }

  return {
    isFull: () => waiting.length >= maxWaiting,
    add(jobId, work) {
      waiting.push({ jobId, work });
      drain();
    },
  };
}

const MOST = { maxPages: 20, timeout: 30000, concurrency: 4, maxInteractions: 6, maxScreenshotsPerPage: 6 };

/** Scan options come from the browser, so one scan can't be made to take over the service. */
function limitOptions(options) {
  const limited = { fastMode: options?.fastMode, captureInteractive: options?.captureInteractive };
  for (const [name, most] of Object.entries(MOST)) {
    if (options?.[name] > 0) limited[name] = Math.ceil(Math.min(options[name], most));
  }
  return limited;
}

module.exports = { createJobQueue, limitOptions };
