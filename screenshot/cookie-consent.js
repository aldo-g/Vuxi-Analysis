'use strict';

// Runs inside the page (page.evaluate, or embedded by source in enhancer.js), so it must stay self-contained.
// Accepts a cookie banner, or removes it if it has no accept button we recognise.
// shortcut: English labels, no iframe or shadow DOM banners; extend when real sites need it.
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
  const inBanner = el => {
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

module.exports = { dismissCookieConsent };
