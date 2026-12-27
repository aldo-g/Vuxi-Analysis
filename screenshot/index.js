const { PageCapture } = require('./page-capture');

class ScreenshotService {
  constructor({ outputDir, concurrent = 4, ...captureOptions }) {
    this.outputDir = outputDir;
    this.concurrent = concurrent;
    this.captureOptions = captureOptions;
  }

  async captureAll(urls) {
    const startTime = Date.now();
    const capture = new PageCapture(this.outputDir, this.captureOptions);
    const successful = [];
    const failed = [];
    try {
      for (let i = 0; i < urls.length; i += this.concurrent) {
        const batch = urls.slice(i, i + this.concurrent);
        const results = await Promise.allSettled(batch.map((url, j) => capture.captureUrl(url, i + j + 1)));
        results.forEach(({ value, reason }, j) => {
          if (value) return successful.push(...value);
          console.error(`❌ [${i + j + 1}] ${batch[j]} - ${reason.message}`);
          failed.push({ url: batch[j], error: `Failed to capture ${batch[j]}: ${reason.message}` });
        });
      }
    } finally {
      await capture.close();
    }
    const duration = (Date.now() - startTime) / 1000;
    console.log(`✅ Captured ${successful.length} screenshots from ${urls.length - failed.length}/${urls.length} pages (${duration.toFixed(1)}s)`);
    return {
      success: successful.length > 0,
      successful,
      failed,
      stats: { totalScreenshots: successful.length, duration },
    };
  }
}

module.exports = { ScreenshotService };
