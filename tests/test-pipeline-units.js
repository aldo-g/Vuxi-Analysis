// Fast checks that need no network or API key: node tests/test-pipeline-units.js
const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { createJobQueue } = require('../job-queue');
const { Formatter } = require('../formatting/formatter');
const { SECTIONS } = require('../formatting/schemas');
const { LLMAnalyzer } = require('../llm-analysis/analyzer');

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const reply = (text, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text }] });

async function testQueue() {
  const log = [];
  let finishFirst;
  const queue = createJobQueue({
    maxRunning: 1, maxWaiting: 1,
    onStart: id => log.push(`start ${id}`),
    onWaiting: (id, position) => log.push(`wait ${id} ${position}`),
    onFail: async (id, err) => log.push(`fail ${id} ${err.message}`),
  });
  queue.add('a', () => new Promise((_, reject) => { finishFirst = () => reject(new Error('boom')); }));
  assert(!queue.isFull());
  queue.add('b', async () => log.push('ran b'));
  assert(queue.isFull());
  finishFirst();
  await tick();
  assert.deepStrictEqual(log, ['start a', 'wait b 1', 'fail a boom', 'start b', 'ran b']);
}

async function testFormatter() {
  const section = { score: 6, summary: 's', points: [], evidence: 'e', score_explanation: 'x' };
  const page = overall_score => JSON.stringify({
    page_type: 'Homepage', title: 'Home', overall_score, overall_explanation: 'o', summary: 's',
    sections: Object.fromEntries(Object.keys(SECTIONS).map(name => [name, section])),
    key_issues: [], recommendations: [],
  });
  const client = { messages: { create: async ({ messages, output_config }) => {
    assert.strictEqual(output_config.format.type, 'json_schema');
    const prompt = messages[0].content;
    if (prompt.includes('https://x.com/truncated')&& prompt.includes('<page_analysis>')) return reply('{"page', 'max_tokens');
    if (prompt.includes('<page_analysis>')) return reply(page(prompt.includes('https://x.com/a') ? 4 : 9));
    assert(prompt.includes('7/10') && prompt.includes('LCP is slow'));
    return reply(JSON.stringify({
      executive_summary: 'e', site_score_explanation: 's', most_critical_issues: Array(9).fill('i'),
      top_recommendations: [], key_strengths: [], performance_summary: 'p',
    }));
  } } };
  const result = await new Formatter({ client }).format({
    pageAnalyses: ['a', 'b', 'truncated'].map(slug => ({ url: `https://x.com/${slug}`, analysis: 'text' })),
    failedPages: ['https://x.com/down'], overview: '## KEY FINDINGS', technicalSummary: 'LCP is slow',
  });
  assert.strictEqual(result.status, 'success', result.error);
  assert.strictEqual(result.data.overall_summary.overall_score, 7); // mean of 4 and 9, rounded
  assert.strictEqual(result.data.overall_summary.most_critical_issues.length, 5);
  assert.strictEqual(result.data.page_analyses[0].section_scores.goal_alignment, 6);
  assert.deepStrictEqual(result.data.metadata.failed_pages, ['https://x.com/down', 'https://x.com/truncated']);
}

async function testAnalyzer() {
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test';
  const lighthouseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vuxi-test-'));
  try {
    await fs.writeJson(path.join(lighthouseDir, 'home_trimmed.json'), {
      requestedUrl: 'https://x.com/',
      scores: { performance: { score: 0.42 } },
      metrics: { firstContentfulPaint: 900 },
      coreWebVitals: { lcp: { value: 4321, score: 0.3 }, fid: { value: 10, score: 1 }, cls: { value: 0.12345, score: 0.8 } },
    });
    const analyzer = new LLMAnalyzer({ lighthouseDir });
    const prompts = [];
    let fail = false;
    analyzer.client = { messages: { create: async ({ messages }) => {
      const { content } = messages[0];
      prompts.push(typeof content === 'string' ? content : content[0].text);
      if (fail || prompts.at(-1).includes('URL: https://x.com/bad')) throw new Error('overloaded');
      return reply('analysis');
    } } };
    const shot = url => ({ url, filename: 'f.png', imageData: { mediaType: 'image/png', data: '' } });
    analyzer.screenshots = [shot('https://x.com'), shot('https://x.com/bad')];

    const analysis = await analyzer.analyzeWebsite();
    assert.strictEqual(analysis.pageAnalyses.length, 1);
    assert.strictEqual(analysis.pageAnalyses[0].lighthouse, 'included'); // trailing slash mismatch
    assert.deepStrictEqual(analysis.failedPages, ['https://x.com/bad']);
    const technical = prompts.find(prompt => prompt.includes('technical summary of website performance'));
    assert(technical.includes('LCP: 4321ms (Score: 30%)') && technical.includes('Performance Score: 42.0%'));

    fail = true;
    await assert.rejects(analyzer.analyzeWebsite(), /Every page failed/);
  } finally {
    await fs.remove(lighthouseDir);
  }
}

(async () => {
  await testQueue();
  await testFormatter();
  await testAnalyzer();
  console.log('✅ All pipeline unit checks passed');
})().catch(err => { console.error(err); process.exit(1); });
