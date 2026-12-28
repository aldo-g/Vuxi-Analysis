require('dotenv').config();

const path = require('path');
const { LighthouseService } = require('./lighthouse');
const { LLMAnalysisService } = require('./llm-analysis');
const { FormattingService } = require('./formatting');
const { HTMLReportService } = require('./html-report');
const { addWalkthroughs } = require('./walkthrough');
const { runVisitorTasks } = require('./visitor-tasks');
const { pickTopProblems } = require('./top-problems');

async function analysis(data, onProgress) {
  const { urls: rawUrls, organizationName, organizationType, organizationPurpose, targetAudience, primaryGoal, industry, captureJobId, websiteUrl, previousScan, session } = data;
  // urls may be omitted when screenshots are pre-selected (runAnalysisPhase with user-edited list)
  const urls = rawUrls && rawUrls.length > 0 ? rawUrls : null;
  const notify = onProgress || (() => {});

  console.log(`🔬 Starting analysis for: ${organizationName}`);
  console.log(`🎯 URLs to analyze: ${urls ? urls.join(', ') : 'all on disk'}`);
  console.log(`📦 Capture job: ${captureJobId}`);

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('❌ ANTHROPIC_API_KEY environment variable is not set');
    return { success: false, error: 'ANTHROPIC_API_KEY not configured' };
  }

  // Screenshots live in this service's own data directory (merged service)
  // Accept an explicit screenshotsDir override, or derive from captureJobId
  const screenshotsDir = data.screenshotsDir ||
    path.join(__dirname, 'data', `job_${captureJobId}`, 'desktop');

  // Analysis outputs
  // Per job, so concurrent jobs and earlier sites can't leak into this report
  const analysisDataDir = path.join(__dirname, 'data', `job_${captureJobId}`);

  console.log(`📸 Screenshots dir: ${screenshotsDir}`);
  console.log(`📁 Analysis output: ${analysisDataDir}`);

  await require('fs-extra').ensureDir(path.join(analysisDataDir, 'analysis'));
  await require('fs-extra').ensureDir(path.join(analysisDataDir, 'lighthouse'));
  await require('fs-extra').ensureDir(path.join(analysisDataDir, 'reports'));

  // Run Lighthouse audits — only for real HTTP URLs
  let lighthouseResult = { success: true, results: [] };
  if (urls && urls.length > 0) {
    notify('lighthouse', 20, `Running Lighthouse performance audit...`);
    const lighthouseService = new LighthouseService({
      outputDir: path.join(analysisDataDir, 'lighthouse')
    });
    lighthouseResult = await lighthouseService.auditAll(urls);
  } else {
    notify('lighthouse', 20, `Skipping Lighthouse (no HTTP URLs to audit)`);
  }

  // Run LLM analysis pointing at the correct job screenshot directory.
  // Don't pass specificUrls — the disk has already been reconciled to only
  // contain the user-selected screenshots, so analyze everything on disk.
  notify('llm_analysis', 45, `Analyzing screenshots and trying the site as a visitor...`);
  const about = { organizationName, primaryGoal: primaryGoal || organizationPurpose, targetAudience };
  const llmService = new LLMAnalysisService({
    screenshotsDir,
    lighthouseDir: path.join(analysisDataDir, 'lighthouse', 'trimmed'),
    outputDir: path.join(analysisDataDir, 'analysis'),
    org_name: organizationName,
    org_type: organizationType || 'organization',
    org_purpose: organizationPurpose,
    target_audience: targetAudience || '',
    primary_goal: primaryGoal || '',
    industry: industry || '',
  });
  // After Lighthouse, whose timings a second browser would spoil
  const [llmResult, visitorTasks] = await Promise.all([
    llmService.analyze(),
    /^https?:/i.test(websiteUrl || '') ? runVisitorTasks({
      url: session?.url || websiteUrl,
      session,
      outputDir: path.join(analysisDataDir, 'visitor'),
      // Someone logged in wants other things than a new visitor
      previousTasks: Boolean(previousScan?.loggedIn) === Boolean(session) ? previousScan?.tasks : undefined,
      ...about,
    }) : [],
  ]);
  
  if (!llmResult.success) {
    return { success: false, error: llmResult.error, lighthouse: lighthouseResult };
  }
  
  // Format the analysis
  notify('formatting', 75, 'Structuring analysis results...');
  const formattingService = new FormattingService({
    inputPath: path.join(analysisDataDir, 'analysis', 'analysis.json'),
    outputPath: path.join(analysisDataDir, 'analysis', 'structured-analysis.json')
  });
  const formattingResult = await formattingService.format();

  if (!formattingResult.success) {
    return { success: false, error: formattingResult.error, lighthouse: lighthouseResult, llmAnalysis: llmResult };
  }

  notify('formatting', 82, 'Preparing the walkthrough...');
  const structuredPath = path.join(analysisDataDir, 'analysis', 'structured-analysis.json');
  const checkedProblems = await addWalkthroughs(formattingResult.data.page_analyses, screenshotsDir, { previousProblems: previousScan?.problems });
  const topProblems = await pickTopProblems(formattingResult.data.page_analyses, visitorTasks, about);
  await require('fs-extra').writeJson(structuredPath, formattingResult.data, { spaces: 2 });

  // Generate report
  notify('report_generation', 90, 'Generating report...');
  const htmlService = new HTMLReportService({
    outputDir: path.join(analysisDataDir, 'reports'),
    screenshotsDir
  });
  const htmlResult = await htmlService.generateTemporaryFromFile(structuredPath);
  if (htmlResult.success) {
    Object.assign(htmlResult.reportData, { top_problems: topProblems, visitor_tasks: visitorTasks, logged_in: Boolean(session) });
    if (previousScan) htmlResult.reportData.changes = { previousReportId: previousScan.reportId, problems: checkedProblems };
  }
  
  return {
    success: htmlResult.success,
    lighthouse: lighthouseResult,
    llmAnalysis: llmResult,
    formatting: formattingResult,
    htmlReport: htmlResult,
    reportData: htmlResult.reportData,
    reportId: htmlResult.reportId
  };
}

module.exports = { analysis };
