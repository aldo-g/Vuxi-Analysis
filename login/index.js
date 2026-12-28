const { chromium } = require('playwright');
const { dismissCookies } = require('../screenshot/cookie-consent');
const { userAgent } = require('../screenshot/utils');
const { proxyArgs } = require('../safe-proxy');

// Labels and addresses that would end the login or change something
const LEAVES = /(^|[^a-z])(log|sign)[-_ ]?(out|off)/i;
const LEAVES_CAMEL_CASE = /[a-z](Log|Sign)[oO]ut/;
const CHANGES = /(^|[^a-z])(delete|remove|destroy|cancel|deactivate|disable|terminate|unsubscribe|revoke)(?!l?e?d)/i;
const isRiskyLabel = label => LEAVES.test(label) || LEAVES_CAMEL_CASE.test(label) || CHANGES.test(label);
function isRiskyUrl(url) {
  const { pathname, search } = new URL(url);
  return isRiskyLabel(pathname + search);
}

// GraphQL sites also load their content with POST, so those are let through when they only read
function isRead(request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return true;
  if (request.method() !== 'POST' || !/^(xhr|fetch)$/.test(request.resourceType())) return false;
  try {
    const operations = [request.postDataJSON()].flat();
    return operations.length > 0 && operations.every(({ query }) =>
      /^\s*(query\b|fragment\b|\{)/.test(query) && !/\b(mutation|subscription)\b/.test(query));
  } catch {
    return false;
  }
}

function isRisky(request) {
  if (request.isNavigationRequest()) return isRiskyUrl(request.url());
  // A search part such as "?removed=false" is normal when loading data
  return /^(xhr|fetch)$/.test(request.resourceType()) && isRiskyLabel(new URL(request.url()).pathname);
}

/** A browser context that is logged in, but can't change anything in the account or log out. */
async function openSession(browser, session, options = {}) {
  const context = await browser.newContext({
    userAgent: userAgent(browser),
    ...options,
    storageState: session.storageState,
    serviceWorkers: 'block', // their requests would not pass through the filter below
  });
  await context.routeWebSocket(/.*/, socket => socket.close());
  await context.route('**/*', route => {
    const request = route.request();
    if (isRead(request) && !isRisky(request)) return route.fallback();
    return route.abort(request.isNavigationRequest() ? 'aborted' : 'failed');
  });
  return context;
}

const passwordField = page => page.locator('input[type="password"]:visible').first();

/** True if a page sent us to a login form instead. A form on the page itself may be for changing the password. */
async function askedToLogIn(page, url) {
  const path = address => new URL(address).pathname.replace(/\/$/, '');
  return path(page.url()) !== path(url) && passwordField(page).isVisible();
}

const settle = page => page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

// The best match for a username field: beside the password if that is showing, otherwise anywhere
async function findUsername(page) {
  const handle = await page.evaluateHandle(() => {
    const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getBoundingClientRect().width > 8 && !el.disabled;
    const password = [...document.querySelectorAll('input[type="password"]')].find(visible);
    const named = el => `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''}`;
    const score = el => /username|email/.test(el.autocomplete) ? 3 : el.type === 'email' ? 2 : /user|e-?mail|login|identifier|account/i.test(named(el)) ? 1 : 0;
    const fields = [...(password?.form ?? document).querySelectorAll('input')].filter(el =>
      /^(text|email|tel)$/.test(el.type) && visible(el) && !/search/i.test(named(el)) &&
      (!password || el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (password) fields.reverse(); // the nearest one wins a tie
    const [best] = fields.sort((a, b) => score(b) - score(a));
    return best && (password || score(best)) ? best : null;
  });
  return handle.asElement();
}

async function submit(field) {
  const button = (await field.evaluateHandle(el => {
    const label = button => (button.innerText || button.value || button.getAttribute('aria-label') || '').trim();
    const buttons = [...(el.form ?? document).querySelectorAll('button,input[type="submit"],[role="button"]')].filter(button =>
      button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      (el.form || el.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING));
    return buttons.find(button => /^(log ?in|sign ?in|log ?on|continue|next|submit)\b(?! (with|using))/i.test(label(button))) ??
      (el.form && buttons.find(button => button.type === 'submit' && !/show|hide|forgot|reset|with/i.test(label(button)))) ?? null;
  })).asElement();
  if (button) await button.click({ timeout: 5000 }).catch(() => field.press('Enter'));
  else await field.press('Enter');
}

const asksForCode = page => page.evaluate(() => {
  const inputs = [...document.querySelectorAll('input')].filter(el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  return inputs.filter(el => el.maxLength === 1).length >= 4 || inputs.some(el => el.autocomplete === 'one-time-code' ||
    /\b(otp|totp|mfa|2fa)\b|one.?time|(verif|secur|auth)\w*.?code/i.test(`${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''}`));
});

class LoginError extends Error {
  errorType = 'login_failed';
}

async function fillIn(page, { loginUrl, username, password }) {
  const response = await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!response || response.status() >= 400) throw new LoginError(`The login page didn't open (error ${response?.status() ?? 'unknown'}). Please check its address.`);
  await settle(page);
  await dismissCookies(page);

  const field = passwordField(page);
  const user = await findUsername(page);
  if (!user) throw new LoginError('We couldn\'t find a username and password form on the login page. Please check its address.');
  await user.fill(username, { timeout: 5000 });
  if (!await field.isVisible()) {
    // Some sites ask for the username first
    await submit(user);
    await field.waitFor({ timeout: 15000 }).catch(() => {
      throw new LoginError('The site didn\'t ask for a password after the username. It may use another way to log in, or not know this username.');
    });
    await settle(page);
  }
  await field.fill(password, { timeout: 5000 });
  await submit(await field.elementHandle());

  await field.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  await settle(page); // a refused login may load the form again
  if (await asksForCode(page)) {
    throw new LoginError('The site asked for a verification code, which we can\'t receive. Turn off two-step login (MFA) on the test account, then try again.');
  }
  const samePage = new URL(page.url()).pathname === new URL(loginUrl).pathname;
  if (await field.isVisible() || (samePage && await findUsername(page))) {
    const captcha = page.frames().some(frame => /recaptcha|hcaptcha|challenges\.cloudflare/.test(frame.url()));
    throw new LoginError(captcha
      ? 'The site didn\'t let us log in. It checks for robots, which may have stopped us. Please also check the username and password.'
      : 'The site didn\'t accept this username and password.');
  }
}

/**
 * Logs in once with a plain username and password. Returns the page it leads to and the browser state that
 * keeps us logged in: the password itself isn't needed again.
 * A LoginError says what went wrong in words for the user, with a picture of the screen in `image`.
 * shortcut: no login forms inside frames, no login kept in one tab only (sessionStorage); extend when real sites need it.
 */
async function logIn(login) {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', ...await proxyArgs()],
  });
  let page;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, userAgent: userAgent(browser), reducedMotion: 'reduce', colorScheme: 'light' });
    page = await context.newPage();
    await fillIn(page, login);
    const url = page.url();
    const storageState = await context.storageState({ indexedDB: true }).catch(() => context.storageState());

    // Every later page opens in a fresh browser, so check that the login carries over
    page = await (await openSession(browser, { storageState }, { viewport: { width: 1440, height: 900 } })).newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await settle(page);
    if (await passwordField(page).isVisible()) throw new LoginError('We logged in, but the site asked us to log in again on the next page, so we can\'t scan it this way.');
    return { url, storageState };
  } catch (error) {
    // Browser errors can quote what was typed, so they are never passed on or logged
    const known = error instanceof LoginError ? error : new LoginError('Something went wrong while logging in. Please check the login page address and try again.');
    if (known !== error) console.warn(`🔑 Login failed: ${error.name}`);
    known.image = await page?.screenshot({ type: 'png', animations: 'disabled', timeout: 10000 }).catch(() => null);
    throw known;
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { logIn, openSession, askedToLogIn, isRead, isRisky, isRiskyLabel, isRiskyUrl };
