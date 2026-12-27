// Fast checks that need no network or API key: node tests/test-pipeline-units.js
const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { createJobQueue } = require('../job-queue');
const { Formatter } = require('../formatting/formatter');
const { SECTIONS } = require('../formatting/schemas');
const { LLMAnalyzer } = require('../llm-analysis/analyzer');
const { addWalkthroughs } = require('../walkthrough');
const sharp = require('sharp');
const { chromium } = require('playwright');
const { dismissCookieConsent } = require('../screenshot/cookie-consent');
const { ScreenshotService } = require('../screenshot');
const { prepareSectionsForLLM } = require('../llm-analysis/utils');
const http = require('http');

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
    const shot = url => ({ url, filename: 'f.png', sections: [{ mediaType: 'image/jpeg', data: '', note: '' }] });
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

async function testWalkthrough() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vuxi-test-'));
  try {
    const image = { create: { width: 1440, height: 2500, channels: 3, background: '#fff' } };
    for (const name of ['mapped.png', 'uploaded.png']) await sharp(image).png().toFile(path.join(dir, name));
    await fs.writeJson(path.join(dir, 'mapped.png.elements.json'), [
      { tag: 'main', text: 'everything', x: 0, y: 0, w: 1440, h: 2400 }, // too tall to point at
      { tag: 'a', text: 'Book a demo', x: 100, y: 1200, w: 200, h: 40 },
    ]);
    const step = (slice, element) => ({ title: 't', problem: 'p', fix: 'f', slice, element });
    const client = { messages: { create: async ({ messages }) => {
      const { content } = messages[0];
      if (content[0].text.includes('https://x.com/broken')) throw new Error('overloaded');
      assert.strictEqual(content.filter(block => block.type === 'image').length, 3);
      const text = content.map(block => block.text).join('\n');
      assert(!text.includes('everything'));
      if (content[0].text.includes('https://x.com/mapped')) assert(text.includes('e1 a x100 y200 200x40 "Book a demo"'));
      return reply(JSON.stringify({ steps: [step(2, 'e1'), step(3, 'none'), step(0, 'none'), step(9, 'e99'), step(1, 'none'), step(1, 'none')] }));
    } } };
    const page = (slug, screenshot) => ({ url: `https://x.com/${slug}`, screenshot, key_issues: [{ issue: 'i', how_to_fix: 'h' }] });
    const pages = [page('mapped', 'mapped.png'), page('uploaded', 'uploaded.png'), page('broken', 'mapped.png')];
    await addWalkthroughs(pages, dir, { client });

    const [mapped, uploaded, broken] = pages.map(({ walkthrough }) => walkthrough);
    assert.deepStrictEqual(mapped.steps.map(({ box, top }) => [box, top]), [
      [{ x: 100, y: 1200, w: 200, h: 40 }, 1200], [null, 2000], [null, null], [null, null], [null, 0], // at most 5
    ]);
    assert.deepStrictEqual(uploaded.steps[0], { title: 't', problem: 'p', fix: 'f', box: null, top: 1000 });
    assert.strictEqual(broken, undefined);
  } finally {
    await fs.remove(dir);
  }
}

async function testCookieConsent() {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  try {
    const page = await browser.newPage();
    let html = '';
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
    const load = async body => {
      html = `<body class="has-cookie-banner"><main><h1>Shop</h1></main>${body}
        <script>document.addEventListener('click', e => { window.clicked = e.target.textContent || e.target.value; })</script></body>`;
      await page.goto('https://x.com/');
    };
    const clicked = () => page.evaluate(() => window.clicked);

    // Ordinary page content is left alone
    for (const body of [
      '<a href="/a">Tokenized homes</a><a href="/b">Books</a><button>OK</button>',
      '<button>I agree</button><p>Terms of sale</p>',
      '<div class="cookie-banner">We use cookies <a href="/policy">Accept</a></div>',
      '<div class="cookie-banner">We use cookies <button>Do not accept</button></div>',
      '<section class="privacy">Privacy and data</section><div class="modal">Your data</div>',
    ]) {
      await load(body);
      const before = await page.evaluate(() => document.body.innerHTML);
      assert.strictEqual(await page.evaluate(dismissCookieConsent), false, body);
      assert.strictEqual(await clicked(), undefined, body);
      assert.strictEqual(await page.evaluate(() => document.body.innerHTML), before);
    }
    for (const [body, label] of [
      ['<div class="cookie-banner"><button>Reject</button><button>Accept all</button></div>', 'Accept all'],
      ['<div><p>We use cookies.</p><div><a href="#">OK</a></div></div>', 'OK'],
      ['<button>Accept additional cookies</button>', 'Accept additional cookies'],
      ['<div id="onetrust-banner"><input type="submit" value="I Accept"></div>', 'I Accept'],
    ]) {
      await load(body);
      assert.strictEqual(await page.evaluate(dismissCookieConsent), true, body);
      assert.strictEqual(await clicked(), label);
    }
    await load('<div id="b" class="cookie-bar" style="position:fixed">Cookies! <button>Einverstanden</button></div>');
    assert.strictEqual(await page.evaluate(dismissCookieConsent), true);
    assert.strictEqual(await page.$('#b'), null);
  } finally {
    await browser.close();
  }
}

async function testPageCapture() {
  const html = `<meta name="viewport" content="width=device-width"><style>[hidden]{display:none}</style>
    <header><button aria-expanded="false" class="menu" onclick="const open = panel.hidden; panel.hidden = !open; this.setAttribute('aria-expanded', open)">Products</button>
    <div id="panel" hidden>${'Everything we sell. '.repeat(5)}</div></header>
    <button class="menu-dead">Does nothing</button>
    <button class="menu-leave" onclick="location = '/gone'">Leaves</button>
    <details><summary>Delivery</summary>${'Two days. '.repeat(9)}</details>
    <div style="height:3000px"></div><button aria-haspopup="dialog" onclick="dlg.showModal()">Contact</button><dialog id="dlg">Call us</dialog>`;
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/missing' ? 404 : 200, { 'Content-Type': 'text/html' });
    res.end(req.url === '/gone' ? 'Another page' : html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vuxi-test-'));
  try {
    // The same page twice: neither loses its screenshots for looking like the other
    const { successful, failed } = await new ScreenshotService({ outputDir: dir }).captureAll([`${base}/`, `${base}/missing`, `${base}/twin`]);
    assert.deepStrictEqual(failed.map(({ url }) => url), [`${base}/missing`]);
    assert(/HTTP 404/.test(failed[0].error));
    const shots = successful.filter(({ url }) => url === `${base}/`);
    assert.strictEqual(successful.length, shots.length * 2);
    assert.deepStrictEqual(shots.map(({ filename }) => filename.replace(/^001_127.0.0.1_index_/, '')), [
      '00_baseline.png', '01_open_products.png', '02_open_delivery.png', '03_open_contact.png', '04_mobile.png', '05_mobile_open_products.png',
    ]);
    const sizes = await Promise.all(shots.map(({ buffer }) => sharp(buffer).metadata()));
    assert(sizes[0].height > 3000 && sizes[1].height === 900 && sizes[4].width === 390);
    assert(shots[0].elements.some(({ text }) => text === 'Contact'));

    const sections = await prepareSectionsForLLM(shots[0].outputPath);
    assert.strictEqual(sections.length, Math.ceil(sizes[0].height / 1000));
    assert.strictEqual((await prepareSectionsForLLM(shots[1].outputPath)).length, 1);
    const [sheet, ...rest] = await prepareSectionsForLLM(shots[4].outputPath);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual((await sharp(Buffer.from(sheet.data, 'base64')).metadata()).height, 1200);
  } finally {
    server.close();
    await fs.remove(dir);
  }
}

(async () => {
  await testQueue();
  await testPageCapture();
  await testCookieConsent();
  await testWalkthrough();
  await testFormatter();
  await testAnalyzer();
  console.log('✅ All pipeline unit checks passed');
})().catch(err => { console.error(err); process.exit(1); });
