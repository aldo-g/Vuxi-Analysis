// Positions and text of the visible elements in a full-page screenshot, saved next to the image
// so the walkthrough can point at real elements.
const ELEMENT_MAP_SUFFIX = '.elements.json';

async function collectElements(page) {
  try {
    return await page.evaluate(() => {
      const selector = 'h1,h2,h3,h4,h5,h6,p,a,button,input,select,textarea,label,li,img,video,iframe,' +
        'table,td,form,nav,header,footer,section,main,article,aside,ul,ol,figure,div,[role="button"],[role="tab"]';
      const pageWidth = document.documentElement.clientWidth;
      const seen = new Set();
      const elements = [];
      for (const el of document.querySelectorAll(selector)) {
        const rect = el.getBoundingClientRect();
        const x = Math.max(0, Math.round(rect.left + window.scrollX));
        const y = Math.max(0, Math.round(rect.top + window.scrollY));
        const w = Math.min(pageWidth - x, Math.round(rect.width));
        const h = Math.round(rect.height);
        if (w < 8 || h < 8 || rect.right <= 0) continue;
        // Plain containers matter only as a group of things
        if (/^(DIV|TD)$/.test(el.tagName) && !el.hasAttribute('role') && (h < 40 || el.children.length < 2)) continue;
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        // Never a field's value: only what labels it
        const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('placeholder') || '')
          .replace(/\s+/g, ' ').trim().slice(0, 80);
        const key = [x, y, w, h].join('|'); // nested wrappers often share one box
        if (seen.has(key)) continue;
        seen.add(key);
        elements.push({ tag: el.tagName.toLowerCase(), text, x, y, w, h });
        if (elements.length === 800) break;
      }
      return elements;
    });
  } catch (error) {
    console.warn(`   ⚠️  Could not record element positions: ${error.message}`);
    return [];
  }
}

module.exports = { collectElements, ELEMENT_MAP_SUFFIX };
