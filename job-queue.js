/**
 * In-memory FIFO queue that runs at most `maxRunning` jobs at once.
 * shortcut: queued jobs are lost on restart, move to a persistent queue when running more than one instance.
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

module.exports = { createJobQueue };
