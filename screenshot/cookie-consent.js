'use strict';

// Runs inside the page (page.evaluate), so it must stay self-contained.
// Accepts a cookie banner, or removes it if it has no accept button we recognise.
// shortcut: English labels, no shadow DOM banners; extend when real sites need it.
function dismissCookieConsent() {
  const named = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[class*="cky-" i],[id*="onetrust" i]';
  const aboutCookies = /\b(cookies?|consent|gdpr)\b/i;
  const acceptLabel = /^(yes )?(i )?(accept|agree|allow|ok|okay|got it)( (and|&) (close|continue|proceed))?( (to )?(all|additional|analytics|optional))?( (the )?(use of )?cookies)?$/;
  const visible = el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  // Holding the page's own content means it is a wrapper, not a banner
  const isBanner = el => el !== document.body && el !== document.documentElement && !el.querySelector('main, h1, nav');
  // A small frame that talks about cookies is a banner as a whole
  const cookieFrame = window !== window.top && document.body.innerText.length < 3000 && aboutCookies.test(document.body.innerText);
  const inBanner = el => {
    if (cookieFrame) return true;
    for (let box = el.parentElement; box && isBanner(box); box = box.parentElement) {
      if (box.matches(named) || (box.textContent.length < 3000 && aboutCookies.test(box.textContent))) return true;
    }
    return false;
  };

  for (const el of document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')) {
    const label = (el.innerText || el.value || el.getAttribute('aria-label') || '')
      .toLowerCase().replace(/[^a-z&\s]/g, ' ').replace(/\s+/g, ' ').trim();
    // A link that goes somewhere is never an accept button
    const href = el.tagName === 'A' ? el.getAttribute('href') : null;
    if (href && !/^(#|javascript:)/i.test(href.trim())) continue;
    if (acceptLabel.test(label) && visible(el) && (/cookies$/.test(label) || inBanner(el))) {
      el.click();
      return true;
    }
  }

  let removed = false;
  for (const el of document.querySelectorAll(`${named},[role="dialog"],[aria-modal="true"]`)) {
    const { position, zIndex } = getComputedStyle(el);
    const floats = position === 'fixed' || position === 'sticky' || (position === 'absolute' && Number(zIndex) > 100);
    if (floats && isBanner(el) && visible(el) && aboutCookies.test(el.textContent)) {
      el.remove();
      removed = true;
    }
  }
  return removed;
}

// The page's own banner, then banners that consent services load in a separate frame
async function dismissCookies(page) {
  let dismissed = await page.evaluate(dismissCookieConsent);
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const element = await frame.frameElement();
      if (!await element.isVisible()) continue;
      const aboutCookies = await frame.evaluate(() => document.body.innerText.length < 3000 && /\b(cookies?|consent|gdpr)\b/i.test(document.body.innerText));
      if (!aboutCookies) continue;
      if (await frame.evaluate(dismissCookieConsent)) {
        dismissed = true;
        continue;
      }
      // No accept button we recognise: take the frame away if it floats over the page
      dismissed = await element.evaluate(el => {
        for (let box = el; box && box !== document.body && !box.querySelector('main, h1, nav'); box = box.parentElement) {
          if (/^(fixed|sticky)$/.test(getComputedStyle(box).position)) {
            box.remove();
            return true;
          }
        }
        return false;
      }) || dismissed;
    } catch {
      // The frame went away or never loaded
    }
  }
  return dismissed;
}

module.exports = { dismissCookieConsent, dismissCookies };
