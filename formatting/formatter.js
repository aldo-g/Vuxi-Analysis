require('dotenv').config();

const Anthropic = require('@anthropic-ai/sdk');
const { getFormattingPrompts } = require('./prompts/formatting-prompts');
const { SECTIONS, PAGE_SCHEMA, SUMMARY_SCHEMA } = require('./schemas');

class Formatter {
  constructor(options = {}) {
    this.model = options.model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6';
    this.concurrency = options.concurrency || 4;
    this.prompts = getFormattingPrompts(options.orgContext || {
      org_name: 'the organization',
      org_type: 'organization',
      org_purpose: 'to achieve its business goals and serve its users effectively'
    });
    this.client = options.client || new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
      maxRetries: 4,
    });
  }

  async requestJSON(prompt, schema) {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 16000,
      messages: [{ role: 'user', content: prompt }],
      output_config: { format: { type: 'json_schema', schema } },
    });
    // The schema is only guaranteed for a response that finished normally
    if (response.stop_reason !== 'end_turn') {
      throw new Error(`Formatting stopped early (${response.stop_reason})`);
    }
    return JSON.parse(response.content.find(block => block.type === 'text').text);
  }

  async format(rawAnalysisData) {
    try {
      const { pages, failedPages } = await this.formatPages(rawAnalysisData.pageAnalyses || []);
      if (pages.length === 0) {
        throw new Error('No page analyses could be formatted');
      }

      return {
        status: 'success',
        data: {
          timestamp: new Date().toISOString(),
          overall_summary: await this.createOverallSummary(rawAnalysisData, pages),
          page_analyses: pages,
          metadata: {
            total_pages: pages.length,
            failed_pages: [...(rawAnalysisData.failedPages || []), ...failedPages],
            analysis_provider: rawAnalysisData.provider,
            analysis_model: rawAnalysisData.model,
            generated_at: new Date().toISOString(),
          }
        }
      };
    } catch (error) {
      console.error('Error during main formatting process:', error);
      return { status: 'error', error: error.message, data: rawAnalysisData };
    }
  }

  async formatPages(pageAnalyses) {
    console.log(`📄 Formatting ${pageAnalyses.length} page analyses (${this.concurrency} at a time)...`);
    const pages = [];
    const failedPages = [];

    for (let i = 0; i < pageAnalyses.length; i += this.concurrency) {
      const batch = pageAnalyses.slice(i, i + this.concurrency);
      const results = await Promise.allSettled(batch.map(page => this.formatIndividualPage(page)));
      results.forEach((result, j) => {
        if (result.status === 'fulfilled') {
          pages.push(result.value);
        } else {
          console.error(`     ❌ Formatting failed for ${batch[j].url}:`, result.reason.message);
          failedPages.push(batch[j].url);
        }
      });
    }
    return { pages, failedPages };
  }

  async formatIndividualPage(pageAnalysis) {
    const parsed = await this.requestJSON(this.prompts.individualPage(pageAnalysis), PAGE_SCHEMA);
    const sections = Object.entries(SECTIONS).map(([name, title]) => ({ name, title, ...parsed.sections[name] }));

    return {
      ...parsed,
      sections,
      section_scores: Object.fromEntries(sections.map(section => [section.name, section.score])),
      key_issues: parsed.key_issues.slice(0, 8),
      recommendations: parsed.recommendations.slice(0, 8),
      url: pageAnalysis.url,
      screenshot: pageAnalysis.screenshots?.[0],
      original_analysis: pageAnalysis.analysis,
    };
  }

  async createOverallSummary(rawAnalysisData, pages) {
    console.log('📊 Creating overall summary...');
    // Calculated, not generated, so scores are comparable between runs
    const overallScore = Math.round(pages.reduce((sum, page) => sum + page.overall_score, 0) / pages.length);
    const summary = await this.requestJSON(
      this.prompts.overallSummary(rawAnalysisData, pages, overallScore),
      SUMMARY_SCHEMA
    );

    return {
      ...summary,
      overall_score: overallScore,
      total_pages_analyzed: pages.length,
      most_critical_issues: summary.most_critical_issues.slice(0, 5),
      top_recommendations: summary.top_recommendations.slice(0, 5),
      key_strengths: summary.key_strengths.slice(0, 3),
      detailed_markdown_content: rawAnalysisData.overview,
    };
  }
}

module.exports = { Formatter };
