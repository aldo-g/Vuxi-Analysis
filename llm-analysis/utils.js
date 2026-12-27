const fs = require('fs-extra');
const path = require('path');
const sharp = require('sharp');

/**
 * Validates and cleans up structured data from LLM.
 * 
 * @param {Object} data - The structured data from formatting stage
 * @returns {Object} Validated and cleaned data
 */
function validateStructuredData(data) {
  const errors = [];
  
  // Check required top-level keys
  const requiredKeys = ["scores", "critical_issues", "recommendations", "summary"];
  for (const key of requiredKeys) {
    if (!data[key]) {
      errors.push(`Missing required key: ${key}`);
      data[key] = key === 'summary' ? { text: '', overall_score: 5 } : [];
    }
  }
  
  // Validate scores
  if (data.scores) {
    for (let i = 0; i < data.scores.length; i++) {
      const score = data.scores[i];
      if (!score.category) score.category = `Unnamed Category ${i + 1}`;
      if (typeof score.score !== 'number' || score.score < 1 || score.score > 10) {
        errors.push(`Score ${i} has invalid value: ${score.score}`);
        score.score = 5;
      }
      if (!score.description) score.description = 'No description provided';
    }
  }
  
  // Validate critical issues
  if (data.critical_issues) {
    for (let i = 0; i < data.critical_issues.length; i++) {
      const issue = data.critical_issues[i];
      if (!issue.id) issue.id = i + 1;
      if (!issue.title) issue.title = `Issue ${i + 1}`;
      if (!['High', 'Medium', 'Low'].includes(issue.severity)) {
        issue.severity = 'Medium';
        errors.push(`Issue ${i} has invalid severity: ${issue.severity}`);
      }
      if (!issue.description) issue.description = 'No description provided';
      if (!issue.area) issue.area = 'General';
    }
  }
  
  // Validate recommendations
  if (data.recommendations) {
    for (let i = 0; i < data.recommendations.length; i++) {
      const rec = data.recommendations[i];
      if (!rec.id) rec.id = i + 1;
      if (!rec.title) rec.title = `Recommendation ${i + 1}`;
      if (!['High', 'Medium', 'Low'].includes(rec.impact)) {
        rec.impact = 'Medium';
        errors.push(`Recommendation ${i} has invalid impact: ${rec.impact}`);
      }
      if (!rec.description) rec.description = 'No description provided';
      if (!rec.area) rec.area = 'General';
    }
  }
  
  // Validate summary
  if (data.summary) {
    if (!data.summary.text) data.summary.text = 'No summary provided';
    if (typeof data.summary.overall_score !== 'number' || 
        data.summary.overall_score < 1 || 
        data.summary.overall_score > 10) {
      errors.push(`Overall score has invalid value: ${data.summary.overall_score}`);
      data.summary.overall_score = 5;
    }
    if (!data.summary.priority_action) data.summary.priority_action = 'Review and improve the website to better achieve organizational goals';
  }
  
  // Add validation results to data
  data._validation = {
    valid: errors.length === 0,
    errors: errors
  };
  
  return data;
}

const SECTION_HEIGHT = 1000;
const MAX_SECTIONS = 12;
const PHONE_WIDTH = 500; // screenshots narrower than this are phone views
const PHONE_COLUMNS = 4;
const PHONE_COLUMN_HEIGHT = 1200;

/**
 * Cuts a full-page screenshot into readable images. The API shrinks one very tall image until its text is lost.
 * Phone views become columns side by side, as they are narrow.
 * @param {string} imagePath - Path to the image file
 * @returns {Promise<Array<{data: string, mediaType: string, note: string}>>}
 */
async function prepareSectionsForLLM(imagePath) {
  const original = await sharp(imagePath).metadata();
  const phone = original.width <= PHONE_WIDTH;
  const width = Math.min(original.width, 1440);
  const source = width === original.width ? imagePath : await sharp(imagePath).resize({ width }).png().toBuffer();
  const height = width === original.width ? original.height : (await sharp(source).metadata()).height;
  const cut = (top, tall) => sharp(source).extract({ left: 0, top, width, height: Math.min(tall, height - top) });
  const image = async (picture, note) => ({ data: (await picture.jpeg({ quality: 80 }).toBuffer()).toString('base64'), mediaType: 'image/jpeg', note });

  if (phone && height > PHONE_COLUMN_HEIGHT) {
    const tops = [...Array(Math.min(PHONE_COLUMNS * 2, Math.ceil(height / PHONE_COLUMN_HEIGHT))).keys()].map(i => i * PHONE_COLUMN_HEIGHT);
    const sheets = [];
    for (let i = 0; i < tops.length; i += PHONE_COLUMNS) {
      const columns = await Promise.all(tops.slice(i, i + PHONE_COLUMNS).map(async (top, column) => ({
        input: await cut(top, PHONE_COLUMN_HEIGHT).png().toBuffer(), left: column * (width + 20), top: 0,
      })));
      const sheet = sharp({ create: { width: columns.length * (width + 20) - 20, height: PHONE_COLUMN_HEIGHT, channels: 3, background: '#808080' } });
      sheets.push(await image(sheet.composite(columns), 'one page cut into columns, read left to right'));
    }
    if (tops.length * PHONE_COLUMN_HEIGHT < height) sheets.at(-1).note += '; the page continues below';
    return sheets;
  }

  // A little over one section isn't worth cutting
  if (height <= SECTION_HEIGHT * 1.4) return [await image(sharp(source), '')];
  const count = Math.min(MAX_SECTIONS, Math.ceil(height / SECTION_HEIGHT));
  const more = count * SECTION_HEIGHT < height ? '; the page continues below the last section' : '';
  return Promise.all([...Array(count).keys()].map(i =>
    image(cut(i * SECTION_HEIGHT, SECTION_HEIGHT), `section ${i + 1} of ${count}, top to bottom${more}`)));
}

/**
 * Processes raw LLM analysis results into structured format
 * @param {Object} rawAnalysis - Raw analysis from LLM
 * @param {Array} screenshots - Screenshot data
 * @param {Array} lighthouseData - Lighthouse report data
 * @returns {Promise<Object>} Structured analysis results
 */
async function processAnalysisResults(rawAnalysis, screenshots, lighthouseData) {
  try {
    // Structure the data for easier consumption
    const processed = {
      timestamp: new Date().toISOString(),
      summary: {
        overview: rawAnalysis.overview || '',
        technicalSummary: rawAnalysis.technicalSummary || '',
        keyFindings: extractKeyFindings(rawAnalysis),
        averageScores: calculateAverageScores(lighthouseData)
      },
      pages: [],
      recommendations: {
        priority: extractPriorityRecommendations(rawAnalysis.recommendations),
        technical: extractTechnicalRecommendations(rawAnalysis.recommendations),
        ux: extractUXRecommendations(rawAnalysis.recommendations),
        performance: extractPerformanceRecommendations(rawAnalysis.recommendations)
      },
      metadata: {
        totalPages: screenshots.length,
        analysisProvider: rawAnalysis.provider,
        analysisModel: rawAnalysis.model,
        generatedAt: rawAnalysis.timestamp
      }
    };
    
    // Process each page analysis
    for (let i = 0; i < rawAnalysis.pageAnalyses.length; i++) {
      const pageAnalysis = rawAnalysis.pageAnalyses[i];
      const screenshot = screenshots[i];
      const lighthouse = lighthouseData[i];
      
      processed.pages.push({
        url: screenshot?.url || lighthouse?.url,
        analysis: pageAnalysis,
        screenshots: screenshot ? [{
          filename: screenshot.filename,
          path: screenshot.path
        }] : [],
        lighthouse: lighthouse ? {
          scores: lighthouse.data.scores,
          metrics: lighthouse.data.metrics,
          coreWebVitals: lighthouse.data.coreWebVitals
        } : null,
        findings: extractPageFindings(pageAnalysis),
        suggestions: extractPageSuggestions(pageAnalysis)
      });
    }
    
    return processed;
  } catch (error) {
    console.error('Error processing analysis results:', error);
    throw error;
  }
}

/**
 * Calculate average lighthouse scores across all pages
 */
function calculateAverageScores(lighthouseData) {
  if (!lighthouseData || lighthouseData.length === 0) return null;
  
  const scores = {
    performance: 0,
    accessibility: 0,
    bestPractices: 0,
    seo: 0
  };
  
  let count = 0;
  
  lighthouseData.forEach(item => {
    if (item.data && item.data.scores) {
      if (item.data.scores.performance) scores.performance += item.data.scores.performance.score;
      if (item.data.scores.accessibility) scores.accessibility += item.data.scores.accessibility.score;
      if (item.data.scores['best-practices']) scores.bestPractices += item.data.scores['best-practices'].score;
      if (item.data.scores.seo) scores.seo += item.data.scores.seo.score;
      count++;
    }
  });
  
  if (count === 0) return null;
  
  return {
    performance: (scores.performance / count * 100).toFixed(1),
    accessibility: (scores.accessibility / count * 100).toFixed(1),
    bestPractices: (scores.bestPractices / count * 100).toFixed(1),
    seo: (scores.seo / count * 100).toFixed(1)
  };
}

/**
 * Extract key findings from raw analysis
 */
function extractKeyFindings(rawAnalysis) {
  // This would parse the LLM output to extract key findings
  // For now, we'll return a basic structure
  return {
    strengths: [],
    weaknesses: [],
    opportunities: [],
    threats: []
  };
}

/**
 * Extract recommendations by category
 */
function extractPriorityRecommendations(recommendations) {
  if (!recommendations) return [];
  
  // Parse LLM output to extract priority recommendations
  // This is a simplified version - you'd want more sophisticated parsing
  const lines = recommendations.split('\n');
  return lines
    .filter(line => line.includes('Priority') || line.includes('High') || line.includes('Critical'))
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

function extractTechnicalRecommendations(recommendations) {
  if (!recommendations) return [];
  
  const lines = recommendations.split('\n');
  return lines
    .filter(line => line.includes('Technical') || line.includes('Code') || line.includes('Performance'))
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

function extractUXRecommendations(recommendations) {
  if (!recommendations) return [];
  
  const lines = recommendations.split('\n');
  return lines
    .filter(line => line.includes('UX') || line.includes('User') || line.includes('Design'))
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

function extractPerformanceRecommendations(recommendations) {
  if (!recommendations) return [];
  
  const lines = recommendations.split('\n');
  return lines
    .filter(line => line.includes('Performance') || line.includes('Speed') || line.includes('Loading'))
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

/**
 * Extract findings from individual page analysis
 */
function extractPageFindings(pageAnalysis) {
  if (!pageAnalysis) return [];
  
  // Parse the analysis to extract specific findings
  const lines = pageAnalysis.split('\n');
  return lines
    .filter(line => line.startsWith('-') || line.startsWith('•') || line.startsWith('*'))
    .map(line => line.replace(/^[-•*]\s*/, '').trim())
    .filter(line => line.length > 0);
}

/**
 * Extract suggestions from individual page analysis
 */
function extractPageSuggestions(pageAnalysis) {
  if (!pageAnalysis) return [];
  
  // Parse the analysis to extract suggestions
  const lines = pageAnalysis.split('\n');
  return lines
    .filter(line => line.includes('suggest') || line.includes('recommend') || line.includes('improve'))
    .map(line => line.trim())
    .filter(line => line.length > 0);
}

module.exports = {
  prepareSectionsForLLM,
  processAnalysisResults,
  calculateAverageScores,
  extractKeyFindings,
  extractPriorityRecommendations,
  extractTechnicalRecommendations,
  extractUXRecommendations,
  extractPerformanceRecommendations,
  extractPageFindings,
  extractPageSuggestions,
  validateStructuredData
};