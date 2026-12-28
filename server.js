const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs-extra');
const https = require('https');
const http = require('http');
const { createClient } = require('@supabase/supabase-js');

require('dotenv').config();

// Capture pipeline modules (merged from vuxi-capture)
const { URLDiscoveryService } = require('./url-discovery');
const { createDeduplicationKey, normalizeUrl } = require('./url-discovery/utils');
const { ScreenshotService } = require('./screenshot');
const { ELEMENT_MAP_SUFFIX } = require('./screenshot/element-map');
const { logIn } = require('./login');
const { createImageStore } = require('./image-store');

// Analysis pipeline modules
const { analysis } = require('./index');
const { createJobQueue, limitOptions } = require('./job-queue');
const { resolvePublic } = require('./safe-proxy');

const app = express();
const PORT = process.env.PIPELINE_PORT || 3001;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
const PIPELINE_SECRET = process.env.PIPELINE_SECRET;

if (!PIPELINE_SECRET) {
  console.error('❌ PIPELINE_SECRET is not set. It must match the value used by vuxi-frontend.');
  process.exit(1);
}

app.use(cors());

// Only the frontend server may call the API
const sha256 = value => crypto.createHash('sha256').update(value).digest();
app.use('/api', (req, res, next) => {
  const given = req.get('x-pipeline-secret') || '';
  if (!crypto.timingSafeEqual(sha256(given), sha256(PIPELINE_SECRET))) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

app.use(express.json({ limit: '10mb' }));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const images = createImageStore(supabase, process.env.SUPABASE_URL);

// ─── Job state ────────────────────────────────────────────────────────────────

const jobs = new Map();
const MAX_CONCURRENT_JOBS = Number(process.env.MAX_CONCURRENT_JOBS) || 1;
const MAX_WAITING_JOBS = 20;

// Unified status covering both capture and analysis phases
const JOB_STATUS = {
  PENDING:            'pending',
  RUNNING:            'running',
  URL_DISCOVERY:      'url_discovery',
  SCREENSHOT_CAPTURE: 'screenshot_capture',
  LIGHTHOUSE:         'lighthouse',
  LLM_ANALYSIS:       'llm_analysis',
  FORMATTING:         'formatting',
  REPORT_GENERATION:  'report_generation',
  COMPLETED:          'completed',
  FAILED:             'failed',
};

async function persistJob(job) {
  // Store lightweight status only — no large intermediate results
  const { error } = await supabase
    .from('AnalysisJob')
    .upsert({
      id: job.id,
      captureJobId: job.id, // same job, no separate capture job
      status: job.status,
      progress: job.progress || null,
      analysisData: job.analysisData || null,
      results: null,
      error: job.error || null,
      updatedAt: new Date().toISOString(),
    }, { onConflict: 'id' });
  if (error) console.error(`DB persist error for job ${job.id.slice(0, 8)}:`, error.message);
}

async function loadJob(jobId) {
  const { data, error } = await supabase
    .from('AnalysisJob')
    .select('*')
    .eq('id', jobId)
    .single();
  if (error || !data) return null;
  const job = {
    id: data.id,
    status: data.status,
    progress: data.progress,
    analysisData: data.analysisData,
    results: data.results,
    error: data.error,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
  // An unfinished job that isn't in memory was interrupted by a restart
  if (!PERSIST_STATUSES.has(job.status)) {
    job.status = JOB_STATUS.FAILED;
    job.error = 'The service restarted while this job was running. Please try again.';
  }
  return job;
}

const PERSIST_STATUSES = new Set([
  JOB_STATUS.COMPLETED,
  JOB_STATUS.FAILED,
]);

function updateJobStatus(jobId, status, updates = {}) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.status = status;
  job.updatedAt = new Date().toISOString();
  Object.assign(job, updates);
  console.log(`📊 Job ${jobId.slice(0, 8)}: ${status} — ${updates.progress?.message || ''}`);
  if (PERSIST_STATUSES.has(status)) persistJob(job);
}

// ─── Scans behind a login ─────────────────────────────────────────────────────

// job.login (the password) and job.session (what keeps us logged in) live only in memory, never in the database.
// Local copies of a private scan carry this file, so that /data doesn't serve them.
const PRIVATE_MARKER = '.private';
const SESSION_MS = 2 * 60 * 60 * 1000; // time to review the screenshots before starting the analysis
const jobDir = jobId => path.join(__dirname, 'data', `job_${jobId}`);

async function markPrivate(job) {
  job.isPrivate = true;
  await fs.outputFile(path.join(jobDir(job.id), PRIVATE_MARKER), '');
}

async function forgetPrivateJob(job) {
  delete job.login;
  delete job.session;
  if (job.isPrivate) await fs.remove(jobDir(job.id));
}

// Those of an earlier run of this service can't be finished any more
async function removeLeftovers() {
  const folders = await fs.readdir(path.join(__dirname, 'data')).catch(() => []);
  for (const folder of folders) {
    const dir = path.join(__dirname, 'data', folder);
    if (/^job_/.test(folder) && await fs.pathExists(path.join(dir, PRIVATE_MARKER))) await fs.remove(dir);
  }
}

async function startSession(job) {
  const { login } = job;
  delete job.login;
  await images.ensurePrivateBucket();
  await markPrivate(job);
  try {
    job.session = await logIn(login);
  } catch (err) {
    if (err.image) {
      job.loginImage = await images.upload(`job_${job.id}/login.png`, err.image, 'image/png', true).catch(() => null);
    }
    throw err;
  }
}

// ─── Reporting back to the frontend ───────────────────────────────────────────

// The frontend owns the database record for a run: it saves the report, emails the
// user, and refunds the credit on failure.
async function notifyFrontend(job, payload) {
  const analysisRunId = job.analysisData?.analysisRunId;
  if (!analysisRunId) return;

  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(`${FRONTEND_URL}/api/analysis/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-pipeline-secret': PIPELINE_SECRET },
        body: JSON.stringify({ analysisRunId, ...payload }),
      });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 2000));
  }
  throw new Error(`Could not save the result: ${lastError.message}`);
}

// Must finish before the job is marked completed, so clients can open the saved report
async function saveReport(job, reportData, screenshots) {
  delete reportData.screenshots; // base64 copies, already in Supabase Storage
  // Files can be renamed when downloaded for analysis, so give the walkthrough the stored image
  for (const { walkthrough } of reportData.page_analyses) {
    if (walkthrough) {
      walkthrough.imageUrl = screenshots.find(s => s.data?.filename === walkthrough.image)?.data.storageUrl || null;
    }
  }
  // Stored with the capture, so they are deleted with it. Repeat analyses must not overwrite each other's.
  const folder = `job_${job.analysisData.captureJobId || job.id}`;
  await Promise.all(reportData.visitor_tasks.flatMap(task => task.steps).map(async step => {
    try {
      const file = await fs.readFile(path.join(__dirname, 'data', `job_${job.id}`, 'visitor', step.image));
      step.imageUrl = await images.upload(`${folder}/${job.id.slice(0, 8)}_${step.image}`, file, 'image/jpeg', job.isPrivate);
    } catch (error) {
      console.warn(`☁️  Visitor step ${step.image} not saved: ${error.message}`);
    }
  }));
  await notifyFrontend(job, {
    status: 'completed',
    reportData,
    // The frontend already knows the pages of a capture it asked for
    ...(!job.analysisData.captureJobId && {
      captureJobId: job.id,
      pages: screenshots.map(({ url, data }) => ({ url, filename: data.filename, storageUrl: data.storageUrl })),
    }),
    overallScore: reportData.overall_summary?.overall_score ?? null,
  });
}

async function failJob(jobId, err) {
  console.error(`❌ Job ${jobId.slice(0, 8)} failed:`, err.message);
  updateJobStatus(jobId, JOB_STATUS.FAILED, {
    error: err.message,
    errorType: err.errorType || classifyError(err.message),
    progress: { stage: 'failed', percentage: 0, message: `Failed: ${err.message}` },
  });
  await notifyFrontend(jobs.get(jobId), { status: 'failed', error: err.message });
}

const queue = createJobQueue({
  maxRunning: MAX_CONCURRENT_JOBS,
  maxWaiting: MAX_WAITING_JOBS,
  onStart: jobId => updateJobStatus(jobId, JOB_STATUS.RUNNING, {
    progress: { stage: 'starting', percentage: 5, message: 'Starting...' },
  }),
  onWaiting: (jobId, position) => updateJobStatus(jobId, JOB_STATUS.PENDING, {
    progress: { stage: 'queued', percentage: 0, message: `Waiting in queue (position ${position})` },
  }),
  onFail: failJob,
});

// ─── Restarts and cleanup ─────────────────────────────────────────────────────

// analysisData.resume names how to run a job again. Without it (a login we no longer have, a recapture) it can't be.
const RESUME = {
  capture: job => runCapturePhase(job.id),
  analysis: job => runAnalysisPhase(job.id).finally(() => forgetPrivateJob(job)),
  pipeline: job => processJob(job.id),
};
const RESUME_MS = 6 * 60 * 60 * 1000; // after this the frontend has refunded the credit

/** Starts the jobs that a restart interrupted again, once each. Must finish before clients can ask about them. */
async function resumeJobs() {
  const { data, error } = await supabase
    .from('AnalysisJob')
    .select('*')
    .not('status', 'in', `(${[...PERSIST_STATUSES].join()})`)
    .gt('updatedAt', new Date(Date.now() - RESUME_MS).toISOString())
    .order('createdAt');
  if (error) throw new Error(error.message);

  for (const { id, createdAt, analysisData } of data) {
    const run = RESUME[analysisData?.resume];
    const job = { id, createdAt, status: JOB_STATUS.PENDING, analysisData: analysisData || {} };
    jobs.set(id, job);
    // A second interruption may be the job's own doing
    if (!run || job.analysisData.resumed) {
      await failJob(id, new Error('The service restarted while this job was running. Please try again.')).catch(err => console.error(err.message));
      continue;
    }
    job._captureOnly = analysisData.resume === 'capture';
    job.analysisData.resumed = true;
    await persistJob(job);
    console.log(`🔁 Resuming job ${id.slice(0, 8)}`);
    queue.add(id, () => run(job));
  }
}

const KEEP_FINISHED_MS = 24 * 60 * 60 * 1000;

// Reports and their images are in the database and in storage by then
async function removeFinishedJobs() {
  for (const job of jobs.values()) {
    if (!PERSIST_STATUSES.has(job.status) || Date.now() - Date.parse(job.updatedAt) < KEEP_FINISHED_MS) continue;
    jobs.delete(job.id);
    await fs.remove(jobDir(job.id));
  }
}

async function startDueRescans() {
  const response = await fetch(`${FRONTEND_URL}/api/rescans`, { method: 'POST', headers: { 'x-pipeline-secret': PIPELINE_SECRET } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

// ─── Error classification ─────────────────────────────────────────────────────

function classifyError(msg = '') {
  const m = msg.replace(/https?:\S+/gi, '').toLowerCase(); // an address may itself contain "bot" or "403"
  if (m.includes('403') || m.includes('forbidden') || m.includes('captcha') || m.includes('cloudflare') || m.includes('bot')) return 'bot_protection';
  if (m.includes('enotfound') || m.includes('getaddrinfo') || m.includes('dns')) return 'dns_error';
  if (m.includes('econnrefused') || m.includes('502') || m.includes('503') || m.includes('504')) return 'connection_error';
  if (m.includes('timeout') || m.includes('timed out')) return 'timeout';
  if (m.includes('no urls discovered')) return 'no_urls';
  return 'unknown';
}

// ─── Supabase Storage upload ──────────────────────────────────────────────────

async function uploadScreenshotsToSupabase(jobId, successful, isPrivate = false) {
  console.log(`☁️  Uploading ${successful.length} screenshots to Supabase...`);
  const results = [];

  for (const entry of successful) {
    const storagePath = `job_${jobId}/${entry.filename}`;
    try {
      const fileBuffer = entry.buffer || await fs.readFile(entry.outputPath);
      const storageUrl = await images.upload(storagePath, fileBuffer, 'image/png', isPrivate);

      if (entry.elements?.length) {
        await images.upload(storagePath + ELEMENT_MAP_SUFFIX, JSON.stringify(entry.elements), 'application/json', isPrivate)
          .catch(mapError => console.warn(`☁️  Element positions not saved for ${entry.filename}: ${mapError.message}`));
      }

      results.push({ ...entry, storageUrl });
      console.log(`☁️  Uploaded ${entry.filename}`);
    } catch (err) {
      console.error(`☁️  Failed to upload ${entry.filename}:`, err.message);
      results.push({ ...entry, storageUrl: null });
    }
  }

  console.log(`☁️  Upload complete: ${results.filter(r => r.storageUrl).length}/${results.length} succeeded`);
  return results;
}

// ─── Download helper (for remote storageUrls) ─────────────────────────────────

// Screenshot URLs come from the client, so only fetch from our own storage
function isStorageUrl(url) {
  try {
    return new URL(url).origin === new URL(process.env.SUPABASE_URL).origin;
  } catch {
    return false;
  }
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const file = require('fs').createWriteStream(destPath);
    proto.get(url, (res) => {
      if (res.statusCode !== 200) {
        file.close();
        fs.remove(destPath).catch(() => {});
        return reject(new Error(`Failed to download ${url}: HTTP ${res.statusCode}`));
      }
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', (err) => { fs.remove(destPath).catch(() => {}); reject(err); });
    }).on('error', (err) => { fs.remove(destPath).catch(() => {}); reject(err); });
  });
}

// ─── Main pipeline ────────────────────────────────────────────────────────────

async function processJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) throw new Error('Job not found');

  const { analysisData } = job;
  const outputDir = path.join(__dirname, 'data', `job_${jobId}`);
  const desktopDir = path.join(outputDir, 'desktop');

  await fs.ensureDir(desktopDir);
  await resolvePublic(new URL(analysisData.websiteUrl).hostname);

  // ── Phase 1: URL Discovery ──────────────────────────────────────────────────

  updateJobStatus(jobId, JOB_STATUS.URL_DISCOVERY, {
    progress: { stage: 'url_discovery', percentage: 10, message: 'Discovering URLs...' }
  });

  const urlService = new URLDiscoveryService({
    maxPages: analysisData.options?.maxPages || 20,
    timeout: analysisData.options?.timeout || 8000,
    concurrency: analysisData.options?.concurrency || 3,
    fastMode: analysisData.options?.fastMode !== false,
    outputDir,
  });

  const urlResult = await Promise.race([
    urlService.discover(analysisData.websiteUrl),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('URL discovery timeout after 2 minutes')), 120000)
    ),
  ]);

  if (!urlResult.success || !urlResult.urls?.length) {
    const err = new Error(urlResult.error || 'No URLs discovered from the website');
    err.errorType = classifyError(err.message);
    throw err;
  }

  console.log(`✅ URL discovery: ${urlResult.urls.length} URLs found`);

  updateJobStatus(jobId, JOB_STATUS.URL_DISCOVERY, {
    progress: { stage: 'url_discovery_complete', percentage: 25, message: `Found ${urlResult.urls.length} URLs` },
    urlDiscovery: { urls: urlResult.urls, stats: urlResult.stats },
  });

  // ── Phase 2: Screenshot Capture ────────────────────────────────────────────

  updateJobStatus(jobId, JOB_STATUS.SCREENSHOT_CAPTURE, {
    progress: { stage: 'screenshot_capture', percentage: 30, message: `Capturing screenshots for ${urlResult.urls.length} URLs...` }
  });

  const screenshotService = new ScreenshotService({
    outputDir,
    concurrent: analysisData.options?.concurrency || 4,
    timeout: analysisData.options?.timeout || 30000,
    enableInteractiveCapture: analysisData.options?.captureInteractive !== false,
    maxInteractions: analysisData.options?.maxInteractions,
    maxScreenshotsPerPage: analysisData.options?.maxScreenshotsPerPage,
  });

  const screenshotResult = await screenshotService.captureAll(urlResult.urls);

  if (!screenshotResult.success && (screenshotResult.successful?.length ?? 0) === 0) {
    const err = new Error(`Screenshot capture failed: ${screenshotResult.failed[0]?.error || 'all pages failed to load'}`);
    err.errorType = classifyError(err.message);
    throw err;
  }

  console.log(`✅ Screenshots: ${screenshotResult.successful?.length || 0} captured`);

  // Upload screenshots to Supabase Storage
  const screenshotsWithUrls = await uploadScreenshotsToSupabase(jobId, screenshotResult.successful || []);

  // Build the screenshots array in the shape the analysis pipeline expects
  const screenshots = screenshotsWithUrls.map(entry => ({
    url: entry.url,
    success: true,
    data: {
      filename: entry.filename,
      path: `desktop/${entry.filename}`,
      storageUrl: entry.storageUrl || null,
      outputPath: entry.outputPath,
    },
  }));

  // Persist screenshot results onto the job so polling clients can see them
  updateJobStatus(jobId, JOB_STATUS.SCREENSHOT_CAPTURE, {
    progress: { stage: 'screenshot_capture_complete', percentage: 45, message: `${screenshots.length} screenshots ready` },
    captureResults: {
      urls: urlResult.urls,
      screenshots,
      failed: screenshotResult.failed,
      stats: screenshotResult.stats,
    },
  });

  // ── Phase 3: Analysis ──────────────────────────────────────────────────────

  // Derive unique page URLs from screenshots
  const urls = [...new Set(screenshots.map(s => s.url).filter(u => u?.startsWith('http')))];
  if (!urls.length) urls.push(analysisData.websiteUrl);

  const analysisInput = {
    urls,
    organizationName: analysisData.organizationName,
    organizationType: 'organization',
    organizationPurpose: analysisData.primaryGoal || analysisData.sitePurpose,
    targetAudience: analysisData.targetAudience || '',
    primaryGoal: analysisData.primaryGoal || '',
    industry: analysisData.industry || '',
    websiteUrl: analysisData.websiteUrl,
    previousScan: analysisData.previousScan,
    captureJobId: jobId,          // analysis reads screenshots from data/job_{captureJobId}/desktop/
    screenshotsDir: desktopDir,   // explicit path, no cross-service resolution needed
  };

  const stageStatusMap = {
    lighthouse:         JOB_STATUS.LIGHTHOUSE,
    llm_analysis:       JOB_STATUS.LLM_ANALYSIS,
    formatting:         JOB_STATUS.FORMATTING,
    report_generation:  JOB_STATUS.REPORT_GENERATION,
  };

  const onProgress = (stage, percentage, message) => {
    updateJobStatus(jobId, stageStatusMap[stage] || JOB_STATUS.RUNNING, {
      progress: { stage, percentage, message },
    });
  };

  const result = await analysis(analysisInput, onProgress);

  if (!result.success) {
    throw new Error(result.error || 'Analysis failed');
  }

  await saveReport(job, result.reportData, screenshots);

  updateJobStatus(jobId, JOB_STATUS.COMPLETED, {
    results: {
      captureJobId: jobId,
      urls,
      screenshots,
      reportData: result.reportData,
      lighthouse: result.lighthouse,
      llmAnalysis: result.llmAnalysis,
      formatting: result.formatting,
      htmlReport: result.htmlReport,
    },
    progress: { stage: 'completed', percentage: 100, message: `Analysis complete for ${urls.length} page${urls.length === 1 ? '' : 's'}` },
  });

  console.log(`✅ Job ${jobId.slice(0, 8)} completed`);
}

// ─── API routes ───────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  const active = Array.from(jobs.values()).filter(j =>
    ![JOB_STATUS.COMPLETED, JOB_STATUS.FAILED, JOB_STATUS.PENDING].includes(j.status)
  ).length;
  res.json({ status: 'ok', service: 'vuxi-pipeline', activeJobs: active, timestamp: new Date().toISOString() });
});

app.get('/', (req, res) => {
  res.json({
    service: 'Vuxi Pipeline Service',
    version: '2.0.0',
    description: 'Unified capture + analysis pipeline',
    endpoints: {
      health: 'GET /health',
      startJob: 'POST /api/pipeline',
      getJob: 'GET /api/pipeline/:jobId',
      // Legacy aliases kept for frontend compatibility
      startCapture: 'POST /api/capture',
      getCapture: 'GET /api/capture/:jobId',
      startAnalysis: 'POST /api/analysis',
      getAnalysis: 'GET /api/analysis/:jobId',
    },
  });
});

// POST /api/pipeline — primary endpoint
app.post('/api/pipeline', async (req, res) => {
  try {
    const { analysisData } = req.body;

    if (!analysisData?.websiteUrl) {
      return res.status(400).json({ error: 'analysisData.websiteUrl is required' });
    }
    if (!analysisData?.organizationName) {
      return res.status(400).json({ error: 'analysisData.organizationName is required' });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
    }
    if (queue.isFull()) {
      return res.status(429).json({ error: 'Server is busy. Please try again in a few minutes.' });
    }

    const jobId = uuidv4();
    const job = {
      id: jobId,
      status: JOB_STATUS.PENDING,
      analysisData: { ...analysisData, options: limitOptions(analysisData.options), resume: 'pipeline' },
      progress: { stage: 'initializing', percentage: 0, message: 'Starting pipeline...' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    jobs.set(jobId, job);
    await persistJob(job);

    console.log(`🚀 Job ${jobId.slice(0, 8)} created for ${analysisData.websiteUrl}`);

    queue.add(jobId, () => processJob(jobId));

    res.json({ success: true, jobId, status: JOB_STATUS.PENDING });
  } catch (err) {
    console.error('Failed to create job:', err);
    res.status(500).json({ error: 'Failed to create job' });
  }
});

// GET /api/pipeline/:jobId
app.get('/api/pipeline/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId) || await loadJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.urlDiscovery && { urlDiscovery: job.urlDiscovery }),
    ...(job.captureResults && { captureResults: job.captureResults }),
    ...(job.status === JOB_STATUS.COMPLETED && { results: job.results }),
    ...(job.status === JOB_STATUS.FAILED && { error: job.error, errorType: job.errorType }),
  });
});

// ─── Legacy compatibility aliases ─────────────────────────────────────────────
// The frontend currently calls POST /api/capture and POST /api/analysis separately.
// These shims bridge the old two-service flow to the new unified pipeline so the
// frontend keeps working without changes.

// POST /api/capture — starts the pipeline, returns captureJobId = jobId
app.post('/api/capture', async (req, res) => {
  const { baseUrl, options, login } = req.body || {};
  if (!baseUrl) return res.status(400).json({ error: 'baseUrl is required' });
  if (login && !['loginUrl', 'username', 'password'].every(key => login[key] && typeof login[key] === 'string')) {
    return res.status(400).json({ error: 'login needs a loginUrl, username and password' });
  }
  if (queue.isFull()) {
    return res.status(429).json({ error: 'Server is busy. Please try again in a few minutes.' });
  }

  // Capture-only mode: run URL discovery + screenshots, stop before analysis.
  // The frontend polls for status=completed then calls /api/analysis separately.
  // We kick off the full pipeline but return early so the frontend can drive the flow.
  const jobId = uuidv4();
  const job = {
    id: jobId,
    status: JOB_STATUS.PENDING,
    analysisData: { websiteUrl: baseUrl, options: limitOptions(options), ...(!login && { resume: 'capture' }) },
    progress: { stage: 'initializing', percentage: 0, message: 'Starting capture...' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    _captureOnly: true,   // flag: stop after screenshots, wait for /api/analysis call
    login,
  };

  jobs.set(jobId, job);
  await persistJob(job);

  queue.add(jobId, async () => {
    try {
      await runCapturePhase(jobId);
    } catch (err) {
      await forgetPrivateJob(job);
      throw err;
    }
    // In case the analysis is never started
    if (job.session) setTimeout(() => job._captureOnly && forgetPrivateJob(job).catch(console.error), SESSION_MS).unref();
  });

  res.json({ jobId, status: JOB_STATUS.PENDING });
});

// POST /api/capture/single — recaptures one page of an existing capture, polled like any capture job
app.post('/api/capture/single', async (req, res) => {
  const { url, jobId: captureJobId } = req.body || {};
  if (!url || !/^[\w-]+$/.test(captureJobId || '')) {
    return res.status(400).json({ error: 'url and a valid jobId are required' });
  }
  if (queue.isFull()) {
    return res.status(429).json({ error: 'Server is busy. Please try again in a few minutes.' });
  }

  const jobId = uuidv4();
  const job = {
    id: jobId,
    status: JOB_STATUS.PENDING,
    analysisData: { websiteUrl: url },
    recaptureOf: captureJobId,
    progress: { stage: 'initializing', percentage: 0, message: 'Starting capture...' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  jobs.set(jobId, job);
  await persistJob(job);

  queue.add(jobId, () => recapturePage(jobId, url, captureJobId));

  res.json({ jobId, status: JOB_STATUS.PENDING });
});

// GET /api/capture/:jobId
app.get('/api/capture/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId) || await loadJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    baseUrl: job.analysisData?.websiteUrl,
    ...(job.urlDiscovery && { urlDiscovery: job.urlDiscovery }),
    captureJobId: job.recaptureOf || job.id, // whose folder the images are in
    ...(job.status === JOB_STATUS.COMPLETED && { results: job.captureResults }),
    ...(job.status === JOB_STATUS.FAILED && { error: job.error, errorType: job.errorType, loginImage: job.loginImage }),
  });
});

// POST /api/analysis — receives analysisData + captureJobId, runs analysis on already-captured screenshots
app.post('/api/analysis', async (req, res) => {
  try {
    const { analysisData, captureJobId } = req.body;

    if (!analysisData || !captureJobId) {
      return res.status(400).json({ error: 'Missing required fields: analysisData and captureJobId' });
    }
    if (queue.isFull()) {
      return res.status(429).json({ error: 'Server is busy. Please try again in a few minutes.' });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
    }

    // If there's an existing capture job with this ID, attach analysis to it
    const captureJob = jobs.get(captureJobId);
    if (captureJob && captureJob._captureOnly) {
      // Upgrade the capture job to a full analysis job
      captureJob._captureOnly = false;
      captureJob.analysisData = { ...captureJob.analysisData, ...analysisData, captureJobId, resume: 'analysis', resumed: false };
      // Leave 'completed' (from the capture) before the client starts polling for the analysis
      updateJobStatus(captureJobId, JOB_STATUS.PENDING, {
        progress: { stage: 'initializing', percentage: 0, message: 'Starting analysis...' },
      });
      await persistJob(captureJob);

      queue.add(captureJobId, () => runAnalysisPhase(captureJobId).finally(() => forgetPrivateJob(captureJob)));

      return res.json({ success: true, jobId: captureJobId, status: captureJob.status });
    }

    // No existing capture job — if screenshots were provided, skip capture and go straight to analysis
    const jobId = uuidv4();
    const hasScreenshots = Array.isArray(analysisData.screenshots) && analysisData.screenshots.length > 0;
    const job = {
      id: jobId,
      status: JOB_STATUS.PENDING,
      analysisData: { ...analysisData, options: limitOptions(analysisData.options), captureJobId, resume: hasScreenshots ? 'analysis' : 'pipeline' },
      ...(hasScreenshots && { captureResults: { screenshots: analysisData.screenshots } }),
      progress: { stage: 'initializing', percentage: 0, message: 'Starting analysis...' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    jobs.set(jobId, job);
    await persistJob(job);

    // Screenshots already provided — skip capture, run analysis directly
    queue.add(jobId, () => (hasScreenshots ? runAnalysisPhase(jobId).finally(() => forgetPrivateJob(job)) : processJob(jobId)));

    res.json({ success: true, jobId, status: JOB_STATUS.PENDING });
  } catch (err) {
    console.error('Failed to start analysis:', err);
    res.status(500).json({ error: 'Failed to start analysis' });
  }
});

// GET /api/analysis/:jobId
app.get('/api/analysis/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId) || await loadJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.status === JOB_STATUS.COMPLETED && { results: job.results }),
    ...(job.status === JOB_STATUS.FAILED && { error: job.error, analysisRunId: job.analysisData?.analysisRunId }),
  });
});

// GET /api/jobs
app.get('/api/jobs', (req, res) => {
  res.json(Array.from(jobs.values()).map(j => ({
    id: j.id,
    status: j.status,
    websiteUrl: j.analysisData?.websiteUrl,
    createdAt: j.createdAt,
    progress: j.progress,
  })));
});

// Serve screenshots for the report viewer. Images only: data/ also holds raw analyses.
app.use('/data', async (req, res, next) => {
  if (!/\.(png|jpe?g|webp)$/i.test(req.path)) return res.status(404).end();
  // The folder as the file server will read it, not as it was written in the address
  let folder;
  try {
    folder = path.posix.normalize(decodeURIComponent(req.path)).split('/').filter(Boolean)[0];
  } catch {
    return res.status(400).end();
  }
  if (await fs.pathExists(path.join(__dirname, 'data', folder, PRIVATE_MARKER))) return res.status(404).end();
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
}, express.static(path.join(__dirname, 'data')));

// ─── Capture-only phase (used by legacy /api/capture flow) ───────────────────

async function runCapturePhase(jobId) {
  const job = jobs.get(jobId);
  if (!job) throw new Error('Job not found');

  const { analysisData } = job;
  const outputDir = path.join(__dirname, 'data', `job_${jobId}`);
  const desktopDir = path.join(outputDir, 'desktop');
  await fs.ensureDir(desktopDir);
  await resolvePublic(new URL(analysisData.websiteUrl).hostname);

  if (job.login) {
    updateJobStatus(jobId, JOB_STATUS.RUNNING, { progress: { stage: 'login', percentage: 5, message: 'Logging in...' } });
    await startSession(job);
  }
  const { session } = job;

  // URL Discovery
  updateJobStatus(jobId, JOB_STATUS.URL_DISCOVERY, {
    progress: { stage: 'url_discovery', percentage: 10, message: 'Discovering URLs...' },
  });

  const urlService = new URLDiscoveryService({
    maxPages: analysisData.options?.maxPages || 20,
    timeout: analysisData.options?.timeout || 8000,
    concurrency: analysisData.options?.concurrency || 3,
    fastMode: analysisData.options?.fastMode !== false,
    outputDir,
    session,
    ...(session && { maxPerCategory: 5 }), // account pages often all sit at one level
  });

  const urlResult = await Promise.race([
    urlService.discover(session?.url || analysisData.websiteUrl),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('URL discovery timeout after 2 minutes')), 120000)
    ),
  ]);

  if (!urlResult.success || !urlResult.urls?.length) {
    const err = new Error(urlResult.error || 'No URLs discovered');
    err.errorType = classifyError(err.message);
    throw err;
  }
  if (session) {
    // Whatever else was found, include the page the login leads to and the homepage
    const key = createDeduplicationKey;
    const first = [session.url, analysisData.websiteUrl].map(normalizeUrl).filter((url, i, all) => all.findIndex(other => key(other) === key(url)) === i);
    const others = urlResult.urls.filter(url => !first.some(other => key(other) === key(url)));
    urlResult.urls = [...first, ...others].slice(0, analysisData.options?.maxPages || 20);
  }

  updateJobStatus(jobId, JOB_STATUS.URL_DISCOVERY, {
    progress: { stage: 'url_discovery_complete', percentage: 40, message: `Found ${urlResult.urls.length} URLs` },
    urlDiscovery: { urls: urlResult.urls, stats: urlResult.stats, originalUrlCount: urlResult.urls.length },
  });

  // Screenshot Capture
  updateJobStatus(jobId, JOB_STATUS.SCREENSHOT_CAPTURE, {
    progress: { stage: 'screenshot_capture', percentage: 50, message: `Capturing screenshots for ${urlResult.urls.length} URLs...` },
  });

  const screenshotService = new ScreenshotService({
    outputDir,
    session,
    concurrent: analysisData.options?.concurrency || 4,
    timeout: analysisData.options?.timeout || 30000,
    enableInteractiveCapture: analysisData.options?.captureInteractive !== false,
    maxInteractions: analysisData.options?.maxInteractions,
    maxScreenshotsPerPage: analysisData.options?.maxScreenshotsPerPage,
  });

  const screenshotResult = await screenshotService.captureAll(urlResult.urls);

  if (!screenshotResult.success && (screenshotResult.successful?.length ?? 0) === 0) {
    const err = new Error(`Screenshot capture failed: ${screenshotResult.failed[0]?.error || 'all pages failed'}`);
    err.errorType = classifyError(err.message);
    throw err;
  }

  const screenshotsWithUrls = await uploadScreenshotsToSupabase(jobId, screenshotResult.successful || [], job.isPrivate);

  const screenshots = screenshotsWithUrls.map(entry => ({
    url: entry.url,
    success: true,
    data: {
      filename: entry.filename,
      path: `desktop/${entry.filename}`,
      storageUrl: entry.storageUrl || null,
      outputPath: entry.outputPath,
    },
  }));

  updateJobStatus(jobId, JOB_STATUS.COMPLETED, {
    captureResults: { urls: urlResult.urls, screenshots, failed: screenshotResult.failed, stats: screenshotResult.stats },
    progress: { stage: 'completed', percentage: 100, message: `Captured ${screenshots.length} screenshots` },
  });

  console.log(`✅ Capture phase complete for job ${jobId.slice(0, 8)}`);
}

// ─── Single-page recapture ────────────────────────────────────────────────────

async function recapturePage(jobId, url, captureJobId) {
  const outputDir = jobDir(jobId);
  const session = jobs.get(captureJobId)?.session;
  const isPrivate = Boolean(session) || await images.hasPrivateImages(captureJobId);
  if (isPrivate && !session) {
    throw new Error('We are no longer logged in to this site. Upload a screenshot of this page instead, or scan the site again.');
  }
  if (isPrivate) await markPrivate(jobs.get(jobId));
  try {
    const { successful, failed } = await new ScreenshotService({ outputDir, session, timeout: 30000 }).captureAll([url]);
    if (!successful.length) throw new Error(failed[0]?.error.split('\n')[0] || 'Page could not be captured');

    // Stored with the original capture, under new names so the old images aren't overwritten
    const uploaded = await uploadScreenshotsToSupabase(
      captureJobId,
      successful.map(entry => ({ ...entry, filename: `recapture-${jobId.slice(0, 8)}_${entry.filename}` })),
      isPrivate
    );
    if (uploaded.some(entry => !entry.storageUrl)) throw new Error('The new screenshots could not be saved');

    updateJobStatus(jobId, JOB_STATUS.COMPLETED, {
      captureResults: {
        screenshots: uploaded.map(({ filename, storageUrl, timestamp }) => ({
          url,
          success: true,
          data: { url, filename, path: `desktop/${filename}`, storageUrl, timestamp },
        })),
      },
      progress: { stage: 'completed', percentage: 100, message: `Captured ${uploaded.length} screenshots` },
    });
  } finally {
    // The analysis phase downloads them from storage
    await fs.remove(outputDir);
  }
}

// ─── Analysis-only phase (used by legacy /api/analysis flow after capture) ────

async function runAnalysisPhase(jobId) {
  const job = jobs.get(jobId);
  if (!job) throw new Error('Job not found');

  const { analysisData } = job;
  // Prefer screenshots passed explicitly in analysisData (which reflect user edits at the review step)
  // over the stale captureResults cache from the capture phase.
  const screenshots = analysisData.screenshots?.length
    ? analysisData.screenshots
    : job.captureResults?.screenshots || [];
  const desktopDir = path.join(__dirname, 'data', `job_${jobId}`, 'desktop');
  const privatePath = screenshot => images.privatePath(screenshot.data?.storageUrl, analysisData.captureJobId);
  if (job.isPrivate || screenshots.some(privatePath)) await markPrivate(job);

  // Reconcile disk with the user-edited screenshots list:
  // delete any image files on disk that are NOT in the current screenshots array.
  const keptFilenames = new Set(
    screenshots
      .map(s => s.data?.filename)
      .filter(Boolean)
  );
  try {
    const diskFiles = await fs.readdir(desktopDir);
    for (const file of diskFiles) {
      if (!/\.(png|jpe?g|webp)$/i.test(file)) continue;
      if (!keptFilenames.has(file)) {
        await fs.remove(path.join(desktopDir, file));
        console.log(`🗑️  Removed stale screenshot from disk: ${file}`);
      }
    }
  } catch (_) {}

  // For any remote storageUrls not yet on disk, download them
  let existingCount = 0;
  try {
    const existing = await fs.readdir(desktopDir);
    existingCount = existing.filter(f => /\.(png|jpe?g|webp)$/i.test(f)).length;
  } catch (_) {}

  let customIndex = existingCount + 1;
  for (const screenshot of screenshots) {
    const storageUrl = screenshot.data?.storageUrl;
    const storedPrivately = privatePath(screenshot);
    if (!storedPrivately && !isStorageUrl(storageUrl)) continue;
    if (screenshot.data?.filename && await fs.pathExists(path.join(desktopDir, screenshot.data.filename))) continue;

    const pageUrl = screenshot.url;
    // The end of a captured file's name says what it shows (phone, opened menu): the analysis reads it
    const state = screenshot.data?.filename?.match(/_\d{2}_\w+(?=\.png$)/)?.[0] || '';
    let localFilename;
    try {
      const urlObj = new URL(pageUrl);
      const host = urlObj.hostname.replace(/^www\./, '');
      const pathPart = urlObj.pathname.split('/').filter(Boolean).slice(0, 3).join('-').replace(/[^a-z0-9-]/gi, '-');
      const ext = path.extname(storageUrl.split('?')[0]) || '.png';
      localFilename = `${String(customIndex).padStart(3, '0')}_${host.replace(/[^a-z0-9.-]/gi, '-')}${pathPart ? `_${pathPart}` : ''}${state}${ext}`;
    } catch (_) {
      localFilename = `${String(customIndex).padStart(3, '0')}_custom.png`;
    }

    const destPath = path.join(desktopDir, localFilename);
    try {
      await fs.ensureDir(desktopDir);
      const download = suffix => (storedPrivately
        ? images.downloadPrivate(storedPrivately + suffix, destPath + suffix)
        : downloadFile(storageUrl + suffix, destPath + suffix));
      await download('');
      // Uploaded screenshots have no element positions
      await download(ELEMENT_MAP_SUFFIX).catch(() => {});
      if (!screenshot.data) screenshot.data = {};
      screenshot.data.filename = localFilename;
      screenshot.data.path = `desktop/${localFilename}`;
    } catch (err) {
      console.warn(`⚠️  Could not download screenshot for ${pageUrl}: ${err.message}`);
    }
    customIndex++;
  }

  // Write url-map.json so the analyzer can map custom filenames to their page URLs
  const urlMap = {};
  for (const s of screenshots) {
    if (s.data?.filename) {
      urlMap[s.data.filename] = s.url;
    }
  }
  if (Object.keys(urlMap).length > 0) {
    await fs.ensureDir(desktopDir);
    await fs.writeJson(path.join(desktopDir, 'url-map.json'), urlMap);
  }

  // Only pass real HTTP URLs for Lighthouse — custom pages (e.g. "Map View") are skipped
  const httpUrls = [...new Set(screenshots.map(s => s.url).filter(u => u?.startsWith('http')))];

  const analysisInput = {
    // Lighthouse can't log in, so it would measure the login page
    urls: httpUrls.length && !job.isPrivate ? httpUrls : undefined,
    session: job.session,
    organizationName: analysisData.organizationName,
    organizationType: 'organization',
    organizationPurpose: analysisData.primaryGoal || analysisData.sitePurpose,
    targetAudience: analysisData.targetAudience || '',
    primaryGoal: analysisData.primaryGoal || '',
    industry: analysisData.industry || '',
    websiteUrl: analysisData.websiteUrl,
    previousScan: analysisData.previousScan,
    captureJobId: jobId,
    screenshotsDir: desktopDir,
  };

  const stageStatusMap = {
    lighthouse: JOB_STATUS.LIGHTHOUSE,
    llm_analysis: JOB_STATUS.LLM_ANALYSIS,
    formatting: JOB_STATUS.FORMATTING,
    report_generation: JOB_STATUS.REPORT_GENERATION,
  };

  const onProgress = (stage, percentage, message) => {
    updateJobStatus(jobId, stageStatusMap[stage] || JOB_STATUS.RUNNING, {
      progress: { stage, percentage, message },
    });
  };

  const result = await analysis(analysisInput, onProgress);
  if (!result.success) throw new Error(result.error || 'Analysis failed');

  await saveReport(job, result.reportData, screenshots);

  const pageCount = [...new Set(screenshots.map(s => s.url))].length;
  updateJobStatus(jobId, JOB_STATUS.COMPLETED, {
    results: {
      captureJobId: jobId,
      urls: httpUrls,
      screenshots,
      reportData: result.reportData,
      lighthouse: result.lighthouse,
      llmAnalysis: result.llmAnalysis,
      formatting: result.formatting,
      htmlReport: result.htmlReport,
    },
    progress: { stage: 'completed', percentage: 100, message: `Analysis complete for ${pageCount} page${pageCount === 1 ? '' : 's'}` },
  });

  console.log(`✅ Analysis phase complete for job ${jobId.slice(0, 8)}`);
}

// ─── Error handling ───────────────────────────────────────────────────────────

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ────────────────────────────────────────────────────────────────────

const HOUR = 60 * 60 * 1000;

async function start() {
  await removeLeftovers().catch(err => console.error('Could not remove old private scans:', err.message));
  setInterval(() => removeFinishedJobs().catch(err => console.error('Could not remove finished jobs:', err.message)), HOUR);
  // A developer's copy shares the database, so it must not take over the live service's jobs
  if (process.env.NODE_ENV === 'production') {
    await resumeJobs().catch(err => console.error('Could not resume jobs:', err.message));
    setInterval(() => startDueRescans().catch(err => console.error('Could not start re-scans:', err.message)), HOUR);
  }
  app.listen(PORT, onListening);
}

function onListening() {
  console.log(`🚀 Vuxi Pipeline Service running on port ${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('⚠️  WARNING: ANTHROPIC_API_KEY not set');
  }
  if (!process.env.SUPABASE_URL) {
    console.warn('⚠️  WARNING: SUPABASE_URL not set');
  }
}

start();

module.exports = app;
