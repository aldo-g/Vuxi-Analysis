const fs = require('fs-extra');
const path = require('path');

class ReportGenerator {
  constructor(options = {}) {
    this.outputDir = options.outputDir || '/app/data/reports'; 
    this.screenshotsSourceDir = options.screenshotsSourceDir || options.screenshotsDir || '/app/data/screenshots';
    this.usedIds = new Set();

    console.log(`📁 ReportGenerator initialized:`);
    console.log(`   Screenshots source: ${this.screenshotsSourceDir}`);
  }

  async generateTemporaryReport(analysisData) {
    try {
      console.log(`🔍 Generating temporary report for immediate display`);

      // Reset used IDs for each generation
      this.usedIds.clear();

      // Process the analysis data for Next.js consumption
      const reportData = await this.prepareReportDataForNextJs(analysisData);

      console.log(`✅ Temporary report data prepared successfully`);
      return {
        success: true,
        reportData: reportData,
        reportId: `temp_${Date.now()}` // Temporary ID for this session
      };
    } catch (error) {
      console.error(`❌ Error generating temporary report: ${error.message}`);
      console.error(error.stack);
      return {
        success: false,
        error: error.message
      };
    }
  }

  async prepareReportDataForNextJs(analysisData) {
    console.log('  📊 Preparing report data for Next.js...');
    
    if (!analysisData || !analysisData.page_analyses || !analysisData.overall_summary || !analysisData.metadata) {
      throw new Error('Invalid analysisData structure: missing overall_summary, page_analyses, or metadata.');
    }

    const processedPageAnalyses = analysisData.page_analyses.map((page, index) => {
      const pageId = this.createUniquePageId(page, index);
      const screenshotFilename = this.findActualScreenshotFilename(page.url, index, analysisData.page_analyses);
      
      return {
        ...page,
        id: pageId,
        detailed_analysis: this.cleanAnalysisContent(page.original_analysis || ''), 
        raw_analysis: page.original_analysis || 'No raw analysis data.',
        screenshot_path: screenshotFilename ? `assets/screenshots/${screenshotFilename}` : null
      };
    });

    const reportData = {
      organization: analysisData.metadata.organization_name || 'Analysis Report',
      analysis_date: new Date().toISOString(),
      timestamp: analysisData.timestamp || new Date().toISOString(),
      overall_summary: {
        ...analysisData.overall_summary,
        total_pages_analyzed: processedPageAnalyses.length
      },
      page_analyses: processedPageAnalyses,
      metadata: {
        organization_name: analysisData.metadata.organization_name,
        target_audience: analysisData.orgContext?.target_audience || analysisData.metadata.target_audience || '',
        primary_goal: analysisData.orgContext?.primary_goal || analysisData.metadata.primary_goal || '',
        industry: analysisData.orgContext?.industry || analysisData.metadata.industry || '',
        generated_at: new Date().toISOString(),
        total_pages: processedPageAnalyses.length,
        failed_pages: analysisData.metadata.failed_pages || []
      },
      // Add screenshot data directly to the report
      screenshots: await this.getScreenshotData()
    };

    console.log(`    ✅ Report data prepared for ${processedPageAnalyses.length} pages`);
    return reportData;
  }

  async getScreenshotData() {
    console.log('  📸 Collecting screenshot data...');
    
    try {
      // Check for screenshots in desktop subdirectory first
      const desktopDir = path.join(this.screenshotsSourceDir, 'desktop');
      const sourceDir = await fs.pathExists(desktopDir) ? desktopDir : this.screenshotsSourceDir;
      
      if (!await fs.pathExists(sourceDir)) {
        console.log(`    ⚠️  Screenshots directory not found: ${sourceDir}`);
        return {};
      }

      const files = await fs.readdir(sourceDir);
      const screenshotFiles = files.filter(file => /\.(png|jpg|jpeg|webp)$/i.test(file));

      if (screenshotFiles.length === 0) {
        console.log(`    ⚠️  No screenshot files found in: ${sourceDir}`);
        return {};
      }

      const screenshotData = {};
      for (const file of screenshotFiles) {
        const filePath = path.join(sourceDir, file);
        const buffer = await fs.readFile(filePath);
        const base64 = buffer.toString('base64');
        const ext = path.extname(file).toLowerCase().replace('.', '');
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
        screenshotData[file] = `data:${mime};base64,${base64}`;
      }
      
      console.log(`    ✅ ${screenshotFiles.length} screenshots encoded to base64`);
      return screenshotData;
    } catch (error) {
      console.error(`    ❌ Error collecting screenshot data: ${error.message}`);
      return {};
    }
  }

  createUniquePageId(page, index) {
    const baseId = page.id || 
                   page.title?.toLowerCase().replace(/[^a-z0-9]/g, '-').substring(0, 30) || 
                   `page-${index}`;
    
    let uniqueId = baseId;
    let counter = 1;
    
    while (this.usedIds.has(uniqueId)) {
      uniqueId = `${baseId}-${counter}`;
      counter++;
    }
    
    this.usedIds.add(uniqueId);
    return uniqueId;
  }
  
  findActualScreenshotFilename(url, index, allPageAnalyses) {
    const sourceBaseDir = path.join(this.screenshotsSourceDir, 'desktop');
    let filesInSourceDir = [];
    if (fs.existsSync(sourceBaseDir)) {
      filesInSourceDir = fs.readdirSync(sourceBaseDir);
    } else if (fs.existsSync(this.screenshotsSourceDir)) {
      filesInSourceDir = fs.readdirSync(this.screenshotsSourceDir);
    }

    const pngFiles = filesInSourceDir.filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f)).sort();

    // Use url-map.json to find the first screenshot that belongs to this page URL
    const urlMapPath = path.join(sourceBaseDir || this.screenshotsSourceDir, 'url-map.json');
    if (fs.existsSync(urlMapPath)) {
      try {
        const urlMap = JSON.parse(fs.readFileSync(urlMapPath, 'utf8'));
        // Normalize URL for comparison (strip trailing slash)
        const normalizeUrl = (u) => { try { const p = new URL(u); if (p.pathname === '/') p.pathname = ''; return p.href.replace(/\/$/, ''); } catch { return u?.replace(/\/$/, '') || u; } };
        const normalizedPageUrl = normalizeUrl(url);
        const match = pngFiles.find(f => normalizeUrl(urlMap[f]) === normalizedPageUrl);
        if (match) return match;
      } catch (_) {}
    }

    // Fallback: nth file by index
    if (pngFiles[index]) {
      return pngFiles[index];
    }

    return this.generateScreenshotFilenameFromUrl(url, index);
  }

  generateScreenshotFilenameFromUrl(url, index) {
    if (!url && index === undefined) return 'placeholder.png';
    try {
      const urlObj = new URL(url || 'http://localhost');
      let domain = urlObj.hostname.replace(/^www\./, '');
      let pathname = (urlObj.pathname + urlObj.search + urlObj.hash)
        .replace(/^\/+|\/+$/g, '')
        .replace(/[\/\?\=\&\#]/g, '_')
        .replace(/[^a-zA-Z0-9_-]/g, '') || 'index';

      if (pathname.length > 50) {
        pathname = pathname.substring(0, 50);
      }
      const safeIndex = String(index !== undefined ? index : 0).padStart(3, '0');
      return `${safeIndex}_${domain}_${pathname}.png`;
    } catch (error) {
      const safeIndex = String(index !== undefined ? index : 0).padStart(3, '0');
      return `${safeIndex}_invalid_url.png`;
    }
  }
  
  cleanAnalysisContent(analysisText) {
    if (!analysisText) return '';
    return analysisText.trim(); 
  }
}

module.exports = { ReportGenerator };