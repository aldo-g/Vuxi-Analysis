'use strict';

const { chromium } = require('playwright');
const fs = require('fs-extra');
const path = require('path');
const sharp = require('sharp');
const { collectElements, ELEMENT_MAP_SUFFIX } = require('./element-map');
const { dismissCookies } = require('./cookie-consent');
const { createStateFilename, userAgent } = require('./utils');
const { openSession, askedToLogIn } = require('../login');
const { proxyArgs } = require('../safe-proxy');

const MOBILE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const MAX_STATES = 6; // opened menus, tabs etc. per page: each one is an image the AI has to read
const MAX_PER_GROUP = 2; // two open FAQ answers show how the other twenty behave
const MAX_PER_MENU = 4; // but each main navigation menu holds different things
const EXPLORE_MS = 25000;
const MAX_HEIGHT = 16000; // Chromium can't draw taller images reliably

// Controls that declare they reveal something, then common toggles without that markup
const CONTROLS = [
  '[aria-expanded="false"]', '[aria-haspopup]:not([aria-haspopup="false"])', '[role="tab"][aria-selected="false"]',
  'details:not([open]) > summary', '[data-toggle]', '[data-bs-toggle]',
  // label: menus opened by a hidden checkbox
  ...['menu', 'toggle', 'accordion', 'hamburger'].map(word => `button[class*="${word}" i], label[for][class*="${word}" i]`),
].join(',');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const withoutHash = url => url.split('#')[0];

async function openPage(page, url, timeout) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  if (!response || response.status() >= 400) {
    throw new Error(`Failed to load page: HTTP ${response ? response.status() : 'unknown'}`);
  }
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  if (await dismissCookies(page)) await pause(500);

  // Scroll through once so lazy content loads, then give images a moment
  await page.evaluate(async maxHeight => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, maxHeight); y += innerHeight * 0.8) {
      scrollTo({ top: y, behavior: 'instant' });
      await wait(80);
    }
    const images = [...document.images].filter(img => !img.complete);
    await Promise.race([
      Promise.all(images.map(img => new Promise(resolve => { img.onload = img.onerror = resolve; }))),
      wait(3000),
    ]);
    scrollTo({ top: 0, behavior: 'instant' });
    await wait(200);
  }, MAX_HEIGHT);

  // Some banners only appear after a delay
  if (await dismissCookies(page)) await pause(500);
}

async function shoot(page, type, { fullPage = false } = {}) {
  const options = { type: 'png', animations: 'disabled', timeout: 20000 };
  if (fullPage) {
    const { width, height } = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      height: Math.max(document.documentElement.scrollHeight, innerHeight),
    }));
    Object.assign(options, { fullPage, clip: { x: 0, y: 0, width, height: Math.min(height, MAX_HEIGHT) } });
  }
  const buffer = await page.screenshot(options);
  return { type, buffer, timestamp: new Date().toISOString(), elements: fullPage ? await collectElements(page) : [] };
}

// The visible controls worth opening, in page order. `key` finds the same one again after a reload.
async function findControls(page) {
  const controls = [];
  const groups = new Map();
  const labels = new Map();
  for (const handle of (await page.$$(CONTROLS)).slice(0, 200)) {
    const info = await handle.evaluate(el => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8 || rect.right <= 0 || rect.left >= innerWidth) return null;
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
      if (/^(INPUT|SELECT|TEXTAREA|BODY|HTML)$/.test(el.tagName) || el.disabled) return null;
      const declared = el.hasAttribute('aria-expanded') || el.hasAttribute('aria-haspopup');
      if (el.form && el.type === 'submit' && !declared) return null;
      const label = (el.innerText || el.getAttribute('aria-label') || el.title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (/cookie|consent/i.test(label)) return null;
      const href = el.tagName === 'A' ? el.getAttribute('href') : null;
      return {
        label,
        group: `${el.tagName}.${el.getAttribute('role') || ''}.${el.getAttribute('class') || ''}`,
        menu: Boolean(el.closest('header, nav, [role="banner"], [role="navigation"]')),
        tab: el.getAttribute('role') === 'tab',
        // Clicking a real link would leave the page
        hover: Boolean(href && !/^(#|javascript:)/i.test(href)),
      };
    }).catch(() => null);
    if (!info) continue;
    const inGroup = (groups.get(info.group) || 0) + 1;
    groups.set(info.group, inGroup);
    if (inGroup > (info.menu ? MAX_PER_MENU : MAX_PER_GROUP)) continue;
    const id = `${info.group}|${info.label}`;
    labels.set(id, (labels.get(id) || 0) + 1);
    controls.push({ ...info, handle, key: `${id}|${labels.get(id)}` });
  }
  return controls;
}

const readState = handle => handle.evaluate(el => {
  const visible = node => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  return {
    control: [el.getAttribute('aria-expanded'), el.getAttribute('aria-selected'), el.parentElement?.open].join(),
    dialogs: [...document.querySelectorAll('dialog[open],[role="dialog"],[aria-modal="true"]')].filter(visible).length,
    text: document.body.innerText.length,
  };
});
const switched = (a, b) => a.control !== b.control || a.dialogs !== b.dialogs;
const differs = (a, b) => switched(a, b) || Math.abs(a.text - b.text) > 20;
// A control that reports its own state is trusted: elsewhere text may change by itself, e.g. in a carousel
const restored = (a, b) => !(a.control.replace(/,/g, '') ? switched(a, b) : differs(a, b));

const thumbnail = buffer => sharp(buffer).resize(360, 225, { fit: 'fill' }).greyscale().raw().toBuffer();
function looksSame(a, b) {
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 25) changed++;
  return changed / a.length < 0.005;
}

// Opens each control in turn and photographs the screen when something was revealed
async function explore(page, reopen, { limit, prefix = '', only = () => true }) {
  const shots = [];
  const seen = [];
  const deadline = Date.now() + EXPLORE_MS;
  const url = withoutHash(page.url());
  let controls = (await findControls(page)).filter(only);
  const keys = controls.map(control => control.key);

  for (const key of keys) {
    if (shots.length >= limit || Date.now() > deadline) break;
    const control = controls.find(item => item.key === key);
    if (!control) continue;
    const { handle, hover, tab, label } = control;
    let clean = false;
    try {
      await handle.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const before = await readState(handle);
      const act = () => hover ? handle.hover({ timeout: 1500 }) : handle.click({ timeout: 1500 });
      await act();
      await pause(500);
      if (withoutHash(page.url()) === url) {
        if (differs(before, await readState(handle))) {
          const shot = await shoot(page, `${prefix}open_${label.toLowerCase()}`);
          const small = await thumbnail(shot.buffer);
          if (!seen.some(other => looksSame(other, small))) {
            seen.push(small);
            shots.push(shot);
          }
        }
        // Put it back. A tab can stay selected: the next one replaces it
        await page.keyboard.press('Escape');
        if (hover) await page.mouse.move(0, 0);
        await pause(200);
        clean = tab || restored(before, await readState(handle));
        if (!clean && !hover) {
          await act();
          await pause(300);
          clean = restored(before, await readState(handle));
        }
        clean = clean && withoutHash(page.url()) === url;
      }
    } catch (error) {
      // Covered by something, removed, or it left the page: start again from a fresh page
      console.log(`   ↩️  Skipped "${label}": ${error.message.split('\n')[0]}`);
    }
    if (!clean) {
      await reopen();
      controls = await findControls(page);
    }
  }
  return shots;
}

/**
 * Captures a page as visitors see it: the full page on desktop, what its menus, tabs and dialogs reveal,
 * and the full page and menu on a phone.
 */
class PageCapture {
  constructor(outputDir, options = {}) {
    this.viewport = { width: options.width || 1440, height: options.height || 900 };
    this.timeout = options.timeout || 45000;
    this.interactive = options.enableInteractiveCapture !== false;
    this.maxStates = Math.min(options.maxInteractions ?? MAX_STATES, options.maxScreenshotsPerPage ?? MAX_STATES, MAX_STATES);
    this.session = options.session; // set when the site was logged in to
    this.screenshotsDir = path.join(outputDir, 'desktop');
    this.launching = null;
    fs.ensureDirSync(this.screenshotsDir);
  }

  // Pages are captured concurrently, so they share one launch
  browser() {
    this.launching ??= proxyArgs().then(proxy => chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', ...proxy],
    }));
    return this.launching;
  }

  async close() {
    const browser = await this.launching?.catch(() => null);
    this.launching = null;
    await browser?.close().catch(() => {});
  }

  async captureDevice(url, contextOptions, { baseline, ...exploring }) {
    const browser = await this.browser();
    const options = {
      ...contextOptions,
      userAgent: userAgent(browser, contextOptions.isMobile),
      reducedMotion: 'reduce',
      colorScheme: 'light',
    };
    const context = await (this.session ? openSession(browser, this.session, options) : browser.newContext(options));
    try {
      const page = await context.newPage();
      context.on('page', popup => popup.close().catch(() => {}));
      const reopen = async () => {
        await openPage(page, url, this.timeout);
        if (this.session && await askedToLogIn(page, url)) throw new Error('The site asked to log in again');
      };
      await reopen();
      const shots = [await shoot(page, baseline, { fullPage: true })];
      if (this.interactive && exploring.limit > 0) {
        // The page itself is already captured, so trouble here costs only the extra states
        await explore(page, reopen, exploring).then(
          states => shots.push(...states),
          error => console.warn(`   ⚠️  Stopped opening things on ${url}: ${error.message.split('\n')[0]}`),
        );
      }
      return shots;
    } finally {
      await context.close().catch(() => {});
    }
  }

  async captureUrl(url, index) {
    const startTime = Date.now();
    const [desktop, mobile] = await Promise.allSettled([
      this.captureDevice(url, { viewport: this.viewport }, { baseline: 'baseline', limit: this.maxStates }),
      this.captureDevice(url, MOBILE, {
        baseline: 'mobile', prefix: 'mobile_', limit: 1,
        only: ({ label, group }) => /menu|nav|hamburger|burger/i.test(`${label} ${group}`),
      }),
    ]);
    if (desktop.status === 'rejected') throw desktop.reason;
    if (mobile.status === 'rejected') console.warn(`   ⚠️  No mobile view of ${url}: ${mobile.reason.message.split('\n')[0]}`);

    const shots = [...desktop.value, ...(mobile.value || [])];
    const results = await Promise.all(shots.map(async ({ type, ...shot }, i) => {
      const filename = createStateFilename(url, index, i, type);
      const outputPath = path.join(this.screenshotsDir, filename);
      await fs.writeFile(outputPath, shot.buffer);
      await fs.writeJson(outputPath + ELEMENT_MAP_SUFFIX, shot.elements);
      return {
        url, filename, outputPath, ...shot,
        path: `desktop/${filename}`,
      };
    }));
    console.log(`📸 [${index}] ${url} - ${results.length} screenshots (${Date.now() - startTime}ms)`);
    return results;
  }
}

module.exports = { PageCapture, openPage };
