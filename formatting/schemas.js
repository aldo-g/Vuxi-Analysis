/**
 * JSON schemas the model's output must match (Claude structured outputs)
 */
const SECTIONS = {
  first_impression_clarity: 'First Impression & Clarity',
  goal_alignment: 'Goal Alignment',
  visual_design: 'Visual Design',
  content_quality: 'Content Quality',
  usability_accessibility: 'Usability & Accessibility',
  conversion_optimization: 'Conversion Optimization',
  technical_execution: 'Technical Execution',
};

const string = { type: 'string' };
const strings = { type: 'array', items: string };
const score = { type: 'integer', enum: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
const object = properties => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const section = object({ score, summary: string, points: strings, evidence: string, score_explanation: string });

const PAGE_SCHEMA = object({
  page_type: string,
  title: string,
  overall_score: score,
  overall_explanation: string,
  sections: object(Object.fromEntries(Object.keys(SECTIONS).map(name => [name, section]))),
  key_issues: { type: 'array', items: object({ issue: string, how_to_fix: string }) },
  recommendations: { type: 'array', items: object({ recommendation: string, benefit: string }) },
  summary: string,
});

const SUMMARY_SCHEMA = object({
  executive_summary: string,
  site_score_explanation: string,
  most_critical_issues: strings,
  top_recommendations: strings,
  key_strengths: strings,
  performance_summary: string,
});

module.exports = { SECTIONS, PAGE_SCHEMA, SUMMARY_SCHEMA };
