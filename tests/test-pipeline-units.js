// Fast checks that need no network or API key: node tests/test-pipeline-units.js
process.env.ALLOW_PRIVATE_ADDRESSES = '1'; // the tests scan a local server
const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { createJobQueue, limitOptions } = require('../job-queue');
const { proxyArgs, resolvePublic } = require('../safe-proxy');
const { Formatter } = require('../formatting/formatter');
const { SECTIONS } = require('../formatting/schemas');
const { LLMAnalyzer } = require('../llm-analysis/analyzer');
const { addWalkthroughs } = require('../walkthrough');
const sharp = require('sharp');
const { chromium } = require('playwright');
const { dismissCookieConsent, dismissCookies } = require('../screenshot/cookie-consent');
const { runVisitorTasks } = require('../visitor-tasks');
const { pickTopProblems } = require('../top-problems');
const { ScreenshotService } = require('../screenshot');
const { prepareSectionsForLLM } = require('../llm-analysis/utils');
const http = require('http');
const { logIn, isRiskyUrl } = require('../login');
const { URLDiscoveryService } = require('../url-discovery');
const { createImageStore } = require('../image-store');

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
    assert.strictEqual(mapped.steps[0].text, 'Book a demo');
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

    // Banners in a frame of their own; other frames are left alone
    const frames = {
      accept: '<p>We use cookies</p><button onclick="top.accepted = true">Accept all</button>',
      foreign: '<p>Cookies</p><button>Einverstanden</button>',
      form: '<p>Newsletter terms</p><button onclick="top.accepted = true">I agree</button>',
    };
    await page.route('**/frame/*', route => route.fulfill({ contentType: 'text/html', body: frames[route.request().url().split('/').pop()] }));
    const loadFrame = (name, position) => load(`<div id="wrap" style="position:${position}"><iframe src="/frame/${name}" width="400" height="200"></iframe></div>`);
    for (const [name, position, dismissed, accepted, kept] of [
      ['accept', 'fixed', true, true, true], ['foreign', 'fixed', true, undefined, false],
      ['foreign', 'static', false, undefined, true], ['form', 'fixed', false, undefined, true],
    ]) {
      await loadFrame(name, position);
      assert.strictEqual(await dismissCookies(page), dismissed, name);
      assert.strictEqual(await page.evaluate(() => window.accepted), accepted, name);
      assert.strictEqual(Boolean(await page.$('#wrap')), kept, name);
    }
  } finally {
    await browser.close();
  }
}

async function testRescan() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vuxi-test-'));
  try {
    await sharp({ create: { width: 1440, height: 900, channels: 3, background: '#fff' } }).png().toFile(path.join(dir, 'a.png'));
    await fs.writeJson(path.join(dir, 'a.png.elements.json'), [{ tag: 'a', text: 'Submit', x: 1, y: 1, w: 90, h: 30 }]);
    const step = previous_id => ({ title: 't', problem: 'p', fix: 'f', slice: 1, element: 'e1', previous_id });
    const client = { messages: { create: async ({ messages }) => {
      assert(messages[0].content[0].text.includes('old2. Two: p') && !messages[0].content[0].text.includes('Elsewhere'));
      return reply(JSON.stringify({
        previous: [{ id: 'old1', status: 'fixed', reason: 'gone' }, { id: 'old2', status: 'fixed', reason: 'gone' }],
        steps: [step('old2'), step('none')],
      }));
    } } };
    const old = (title, url) => ({ title, url, problem: 'p', fix: 'f' });
    const pages = [{ url: 'https://x.com', screenshot: 'a.png', key_issues: [] }];
    const checked = await addWalkthroughs(pages, dir, {
      client, previousProblems: [old('One', 'https://x.com'), old('Two', 'https://x.com'), old('Elsewhere', 'https://x.com/b')],
    });
    assert.deepStrictEqual(checked.map(({ status }) => status), ['fixed', 'still_there', 'unclear']);
    assert.deepStrictEqual(pages[0].walkthrough.steps.map(({ previousId }) => previousId), ['old2', undefined]);
    assert.strictEqual(pages[0].walkthrough.steps[0].text, 'Submit');

    // The report leads with what matters most, using the page's own words for the current text
    pages[0].title = 'Home';
    const stuck = { goal: 'Find prices', outcome: 'stuck', summary: 's', fix: 'f', steps: [{ url: 'https://x.com/shop' }] };
    const choice = (id, same_as, new_text) => ({ id, same_as, title: 't', problem: 'p', fix: 'f', new_text });
    const problems = await pickTopProblems(pages, [{ ...stuck, outcome: 'done' }, stuck], {}, { client: { messages: { create: async () =>
      reply(JSON.stringify({ problems: [choice('p1', ['p2'], 'x'), choice('p1', [], ''), choice('p9', [], ''), choice('p2', [], 'Book a visit')] })),
    } } });
    assert.deepStrictEqual(problems.map(({ source, rewording, also_on }) => [source, rewording, also_on]), [
      [{ task: 1, url: 'https://x.com/shop' }, null, ['https://x.com']],
      [{ step: 0, url: 'https://x.com' }, { from: 'Submit', to: 'Book a visit' }, []],
    ]);
  } finally {
    await fs.remove(dir);
  }
}

function testLimitOptions() {
  const none = { fastMode: undefined, captureInteractive: undefined };
  assert.deepStrictEqual(limitOptions({ maxPages: 5000, concurrency: '3', timeout: -1, maxInteractions: 'x', outputDir: '/' }), { ...none, maxPages: 20, concurrency: 3 });
  assert.deepStrictEqual(limitOptions(undefined), none);
}

async function testPrivateAddresses() {
  const requests = [];
  const server = http.createServer((req, res) => { requests.push(req.url); res.end('secret'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, args: await proxyArgs() });
  try {
    const page = await browser.newPage();
    const open = async url => (await page.goto(url).catch(() => null))?.status() ?? 'refused';
    assert.strictEqual(await open(`http://127.0.0.1:${port}/allowed`), 200);

    delete process.env.ALLOW_PRIVATE_ADDRESSES;
    for (const host of ['127.0.0.1', 'localhost', '10.1.2.3', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', '[fd00::1]', '2130706433', '0.0.0.0']) {
      await assert.rejects(resolvePublic(new URL(`http://${host}`).hostname), /not publicly/, host);
    }
    assert.strictEqual(await resolvePublic('8.8.8.8'), '8.8.8.8');
    assert.strictEqual(await open(`http://127.0.0.1:${port}/a`), 502);
    assert.strictEqual(await open(`http://localhost:${port}/b`), 502);
    assert.strictEqual(await open(`https://127.0.0.1:${port}/c`), 'refused');
    assert.deepStrictEqual(requests.filter(url => url !== '/favicon.ico'), ['/allowed']);
  } finally {
    process.env.ALLOW_PRIVATE_ADDRESSES = '1';
    await browser.close();
    server.close();
  }
}

async function testVisitorTasks() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/away') return res.writeHead(302, { Location: `http://localhost:${server.address().port}/elsewhere` }).end();
    if (req.url === '/blank') return res.end('<body></body>');
    res.end(req.url === '/plans' ? '<h1>Plans</h1><p>10 a month</p>' : `<h1>Shop</h1>
      <input type="search" placeholder="Search"><a href="/plans" target="_blank">Plans</a>
      <a href="https://other.example/pay">Pay elsewhere</a><a href="/away">Redirects</a><a href="mailto:a@b.c">Mail</a>
      <button onclick="fetch('/order', { method: 'POST' })">Buy now</button>
      <button onclick="new WebSocket('ws://' + location.host + '/socket')">Chat</button>
      <form method="post" action="/signup"><input name="email"><input type="password"><button>Join</button></form>
      <button onclick="document.forms[0].submit()">Quick join</button><a href="/blank">Blank</a>`);
  });
  server.on('upgrade', (req, socket) => { requests.push('socket'); socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vuxi-test-'));
  try {
    const prompts = [];
    const visit = (moves, outcome = 'done') => runVisitorTasks({ url, outputDir, previousTasks: [{ goal: 'Find prices', success: 's', outcome: 'stuck' }] }, {
      client: { messages: { create: async ({ messages }) => {
        const prompt = messages[0].content[1].text;
        prompts.push(prompt);
        const label = moves.shift();
        const element = label && prompt.match(new RegExp(`(e\\d+) .*"${label}"`))?.[1];
        return reply(JSON.stringify({ thought: 't', action: label ? 'click' : 'finish', element: element || '', text: '', outcome: label ? 'not_finished' : outcome, summary: 's', fix: '' }));
      } } },
    });

    const [task] = await visit(['Pay elsewhere', 'Redirects', 'Chat', 'Quick join', 'Plans']);
    for (const hidden of ['Mail', 'Join"', 'email', 'password']) assert(!prompts[0].includes(`"${hidden}`), hidden);
    assert.deepStrictEqual(task.steps.map(({ action }) => action), [
      'Clicked “Pay elsewhere”, which leads to another website (other.example)',
      'Clicked “Redirects”, which leads to another website (localhost)',
      'Clicked “Chat”', 'Clicked “Quick join”, which would send or change something, so we stopped there', 'Clicked “Plans”', 'Got there',
    ]);
    assert.strictEqual(task.steps.at(-1).url, `${url}plans`); // opened here although the link asks for a new tab
    assert.deepStrictEqual([task.outcome, task.previousOutcome], ['done', 'stuck']);
    assert(task.steps[0].box.w > 8 && await fs.pathExists(path.join(outputDir, task.steps[0].image)));

    // Gives up after the last move; not reported when our own limits may be the cause
    const [lost] = await visit([...Array(8).fill('Nothing'), undefined], 'stuck'); // the first uses every move, the second gives up at once
    assert.deepStrictEqual([lost.outcome, lost.steps.length], ['stuck', 1]);
    assert(prompts.some(prompt => prompt.includes('you must finish now')));
    assert.strictEqual((await visit([undefined, 'Plans'], 'stuck'))[0].outcome, 'stuck');
    assert.deepStrictEqual(await visit(['Buy now'], 'stuck'), []);
    // A blank screen is not the site's fault
    assert.deepStrictEqual(await visit(['Blank'], 'stuck'), []);
    assert.deepStrictEqual(await visit([], 'blocked'), []);
    assert(requests.every(request => request.startsWith('GET')), requests.join());
  } finally {
    server.close();
    await fs.remove(outputDir);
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

async function testLogin() {
  for (const [path, risky] of Object.entries({
    '/logout': true, '/account/sign-out?x': true, '/userLogout': true, '/projects/3/delete': true, '/deleteUser?id=1': true, '/orders?action=cancel': true,
    '/catalogoutlet': false, '/blog': false, '/items?removed=false': false, '/orders/cancelled': false,
  })) assert.strictEqual(isRiskyUrl(`https://x.com${path}`), risky, path);

  const requests = [];
  const page = body => `<h1>App</h1>${body}`;
  const loginForm = `<form action="/newsletter"><input type="email" name="news"><button>Join</button></form>
    <form method="post" action="/login"><input name="company"><input name="username"><input type="password" name="password"><button type="button">Show</button><button>Log in</button></form>`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      const loggedIn = /sid=ok/.test(req.headers.cookie || '');
      const send = (html, headers = {}, status = 200) => res.writeHead(status, { 'Content-Type': 'text/html', ...headers }).end(html);
      if (req.url === '/login' && req.method === 'POST') {
        const form = new URLSearchParams(body);
        if (form.get('username') === 'code') return send(page('Enter it <input name="otp">'));
        if (form.get('username') !== 'ann' || form.get('password') !== 'pa55 word') return send(page(`Wrong${loginForm}`));
        return send('', { Location: '/dashboard', 'Set-Cookie': 'sid=ok; HttpOnly; Path=/' }, 303);
      }
      if (req.url === '/login') return send(page(loginForm));
      if (req.url === '/two-step') return send(page(`<input type="email" id="user"><button onclick="document.getElementById('second').hidden = false">Next</button>
        <div id="second" hidden><input type="password"><button onclick="if (document.querySelector('[type=password]').value === 'pa55 word') { localStorage.token = 1; location = '/spa'; }">Sign in</button></div>`));
      if (req.url === '/spa') return send(page(`<script>if (!localStorage.token) location = '/login'</script>`));
      if (req.url === '/gone') return send(page('Not found'), {}, 404);
      if (req.url === '/empty') return send(page('No form here'));
      if (req.url === '/') return send(page('<a href="/login">Log in</a>'));
      if (!loggedIn) return send('', { Location: '/login' }, 302);
      if (req.url === '/graphql') return send(JSON.stringify({ name: 'Ann' }));
      if (req.url === '/dashboard') return send(page(`<p id="name"></p><a href="/settings">Settings</a><a href="/account/plan">Plan</a><a href="/logout">Log out</a><a href="/items/1/delete">x</a>
        <button onclick="history.pushState(0, '', '/reports')">Reports</button><button onclick="localStorage.clear(); fetch('/session', { method: 'DELETE' })">Log out</button>
        <button onclick="fetch('/orders', { method: 'POST' })">Reorder</button><button onclick="location = '/items/1/remove'">Tidy</button>
        <script>const ask = query => fetch('/graphql', { method: 'POST', body: JSON.stringify({ query }) }).then(r => r.json());
          ask('query { me { name } }').then(me => { document.getElementById('name').textContent = 'Hello ' + me.name; }); ask('mutation { seen }').catch(() => {});</script>`));
      if (req.url === '/expired') return send('', { Location: '/login' }, 302);
      send(page(req.url === '/settings' ? 'Change password <input type="password">' : 'A page'));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vuxi-test-'));
  const login = (page, username = 'ann', password = 'pa55 word') => logIn({ loginUrl: base + page, username, password });
  try {
    const refused = async (attempt, message) => assert.rejects(attempt, err => {
      assert(message.test(err.message), err.message);
      assert(!err.message.includes('pa55') && err.errorType === 'login_failed' && err.image.length > 1000);
      return true;
    });
    const [session, spa] = await Promise.all([
      login('/login'), login('/two-step'),
      refused(login('/login', 'ann', 'pa55 wrong'), /didn't accept/), refused(login('/login', 'code'), /verification code/),
      refused(login('/empty'), /couldn't find/), refused(login('/gone'), /didn't open \(error 404\)/),
    ]);
    assert.strictEqual(session.url, `${base}/dashboard`);
    assert.strictEqual(spa.url, `${base}/spa`);
    assert(!JSON.stringify([session, spa]).includes('pa55'));

    requests.length = 0;
    const { urls } = await new URLDiscoveryService({ outputDir: dir, session, waitTime: 0 }).discover(session.url);
    assert.deepStrictEqual(urls.map(url => url.slice(base.length)).sort(), ['/account/plan', '/dashboard', '/reports', '/settings']);

    const { successful, failed } = await new ScreenshotService({ outputDir: dir, session }).captureAll([`${base}/dashboard`, `${base}/settings`, `${base}/expired`]);
    assert.deepStrictEqual(failed.map(({ url }) => url), [`${base}/expired`]);
    assert.deepStrictEqual([...new Set(successful.map(({ url }) => url))], [`${base}/dashboard`, `${base}/settings`]);

    const prompts = [];
    const moves = ['Reorder', 'Tidy', 'Plan'];
    const [task] = await runVisitorTasks({ url: session.url, session, outputDir: dir, previousTasks: [{ goal: 'See my plan', success: 's' }] }, {
      client: { messages: { create: async ({ messages }) => {
        prompts.push(messages[0].content[1].text);
        const label = moves.shift();
        const element = label && prompts.at(-1).match(new RegExp(`(e\\d+) .*"${label}"`))[1];
        return reply(JSON.stringify({ thought: 't', action: label ? 'click' : 'finish', element: element || '', text: '', outcome: label ? 'not_finished' : 'done', summary: 's', fix: '' }));
      } } },
    });
    assert(prompts[0].includes('logged in to') && !prompts[0].includes('"Log out"'));
    assert.deepStrictEqual(task.steps.map(({ action }) => action), [
      'Clicked “Reorder”', 'Clicked “Tidy”, which would send or change something, so we stopped there', 'Clicked “Plan”', 'Got there',
    ]);
    // Reading over POST worked; nothing was sent, changed or logged out
    const others = [...new Set(requests.filter(request => !request.startsWith('GET')))];
    assert.deepStrictEqual(others, ['POST /graphql']);
    assert(!requests.some(request => /logout|delete|remove/.test(request)));
  } finally {
    server.close();
    await fs.remove(dir);
  }
}

async function testImageStore() {
  const calls = [];
  const bucket = name => ({
    upload: async path => { calls.push([name, path]); return {}; },
    getPublicUrl: path => ({ data: { publicUrl: `public/${path}` } }),
  });
  let existing = null;
  const store = createImageStore({ storage: {
    from: bucket, getBucket: async () => ({ data: existing }), createBucket: async (name, options) => { calls.push([name, options]); return {}; },
  } }, 'https://db.example');
  await store.ensurePrivateBucket();
  existing = { public: true };
  await assert.rejects(store.ensurePrivateBucket(), /must not be public/);
  assert.strictEqual(await store.upload('job_a/1.png', '', 'image/png'), 'public/job_a/1.png');
  const url = await store.upload('job_a/1.png', '', 'image/png', true);
  assert.deepStrictEqual(calls, [['screenshots-private', { public: false }], ['screenshots', 'job_a/1.png'], ['screenshots-private', 'job_a/1.png']]);
  assert.strictEqual(store.privatePath(url, 'a'), 'job_a/1.png');
  for (const foreign of [url.replace('job_a', 'job_b'), url.replace('1.png', '..%2Fjob_b%2F1.png'), 'https://db.example/storage/v1/object/public/screenshots/job_a/1.png', undefined]) {
    assert.strictEqual(store.privatePath(foreign, 'a'), null, foreign);
  }
}

(async () => {
  await testQueue();
  testLimitOptions();
  await testPrivateAddresses();
  await testImageStore();
  // These wait on browsers and don't touch each other
  await Promise.all([testPageCapture(), testCookieConsent(), testVisitorTasks(), testLogin()]);
  await testWalkthrough();
  await testRescan();
  await testFormatter();
  await testAnalyzer();
  console.log('✅ All pipeline unit checks passed');
})().catch(err => { console.error(err); process.exit(1); });
