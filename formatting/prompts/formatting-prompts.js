/**
 * Formatting prompts for individual pages and overall summary.
 * The output structure is enforced by formatting/schemas.js.
 */

function getFormattingPrompts(context) {
  const orgBlock = `ORGANIZATION CONTEXT:
- Name: ${context.org_name}
- Type: ${context.org_type}
- Purpose: ${context.org_purpose}`;

  return {
    individualPage: (pageAnalysis) => `Extract and structure the key information from this website page analysis.

${orgBlock}

URL: ${pageAnalysis.url}

<page_analysis>
${pageAnalysis.analysis}
</page_analysis>

Guidelines:
- page_type: a concise type such as Homepage, Contact Page, Product Detail or Article Page.
- title: a descriptive title based on the page's content.
- Scores: use the scores stated in the analysis. Where a section has no stated score, judge it from what the analysis says about that area.
- usability_accessibility covers the analysis section on user journey and decision support, plus any accessibility findings.
- overall_explanation: 1-2 sentences on what helped the score and what hurt it.
- Each section: a 1-2 sentence summary, 2-4 points, 1-2 sentences of specific evidence, and what helped or hurt its score.
- key_issues: up to 8 from the critical flaws, keeping any stated severity in the issue text.
- recommendations: up to 8 from the actionable recommendations, keeping any stated impact in the recommendation text.
- summary: 2-3 sentences on the page's main strengths and weaknesses in relation to the organization's purpose.
- Write plain text without markdown. Do not add findings that are not in the analysis.`,

    overallSummary: (rawAnalysisData, pageAnalyses, overallScore) => `Write a structured summary of this website analysis.

${orgBlock}

<site_overview>
${rawAnalysisData.overview}
</site_overview>

<technical_summary>
${rawAnalysisData.technicalSummary}
</technical_summary>

PAGE SCORES:
${pageAnalyses.map(page => `- ${page.title} (${page.url}): ${page.overall_score}/10`).join('\n')}

The overall site score is ${overallScore}/10, the average of the page scores.

Guidelines:
- executive_summary: 2-3 paragraphs on how well the site achieves its purpose and the most important areas to improve.
- site_score_explanation: 1-2 sentences on the main reasons for the ${overallScore}/10 score.
- most_critical_issues: up to 5 site-wide issues.
- top_recommendations: up to 5 high-priority, site-wide recommendations.
- key_strengths: up to 3 strengths.
- performance_summary: 1-2 sentences on technical performance from the technical summary. If it has no data, say that performance could not be measured.
- Write plain text without markdown. Do not add findings that are not in the material above.`,
  };
}

module.exports = { getFormattingPrompts };
