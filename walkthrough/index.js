const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs-extra');
const path = require('path');
const sharp = require('sharp');
const { ELEMENT_MAP_SUFFIX } = require('../screenshot/element-map');
const { requestJSON, object } = require('../llm-analysis/request-json');

const MAX_STEPS = 5;
const SLICE_HEIGHT = 1000;
const MAX_BOX_HEIGHT = 900; // one screen: a taller box points at nothing in particular
// shortcut: problems below 12,000px are not located, raise if long pages turn out to matter
const MAX_SLICES = 12;

const string = { type: 'string' };
const STEP = { title: string, problem: string, fix: string, slice: { type: 'integer' }, element: string };
const STEPS_SCHEMA = object({ steps: { type: 'array', items: object(STEP) } });
// When the site was scanned before, the problems found then are checked again
const RESCAN_SCHEMA = object({
  previous: { type: 'array', items: object({ id: string, status: { type: 'string', enum: ['fixed', 'still_there', 'unclear'] }, reason: string }) },
  steps: { type: 'array', items: object({ ...STEP, previous_id: string }) },
});

const getRescanPrompt = previous => `

This page was checked before. These problems were found then:
<previous_problems>
${previous.map(item => `${item.id}. ${item.title}: ${item.problem}\nSuggested fix: ${item.fix}`).join('\n')}
</previous_problems>

Also return:
- previous: every one of them, with a status and a reason of at most 15 words. "fixed" only if the slices show that it no longer applies. "still_there" if you can see it. Otherwise "unclear", as for problems on a phone or in an opened menu.
- previous_id, for each step: the id of the previous problem it is the same as, or "none".`;

const getPrompt = (page, previous) => `You are preparing a short visual walkthrough of the problems on a web page, for the site's owner.

URL: ${page.url}

<issues>
${page.key_issues.map((item, i) => `${i + 1}. ${item.issue}\nFix: ${item.how_to_fix}`).join('\n')}
</issues>

The page's screenshot follows, cut into slices from top to bottom. After each slice is a list of the elements that start in it: id, tag, position within the slice, text.

Return up to ${MAX_STEPS} steps, most important first. For each:
- title: the problem in at most 8 words.
- problem: one plain sentence, at most 25 words, on what is wrong and why it matters to a visitor.
- fix: one specific instruction, at most 25 words. Quote replacement text where that helps.
- element: the id of the smallest element that shows the whole problem, or "none".
- slice: the number of the slice where the problem is seen, or 0 if it isn't in one place.

Rules:
- The issues were written from a shrunken screenshot. Leave out any that these slices show to be wrong.
- These slices show the desktop page. Keep issues found on a phone, with element "none" and slice 0, and say "on a phone" in the problem.
- If something is missing from the page, use element "none", and slice 0 unless there is one obvious place it belongs.
- Only choose an element if you can see the problem on it. A wrong element is worse than "none".
- If something is buried, hard to notice or in the wrong order, choose that thing itself, not the area around it.
- Merge issues that are about the same thing. Do not add new ones.
- Plain text, no jargon, no severity labels.${previous.length ? getRescanPrompt(previous) : ''}`;

function toSteps(rawSteps, elements, imageHeight, sliceCount) {
  return rawSteps.slice(0, MAX_STEPS).map(({ title, problem, fix, slice, element, previous_id }) => {
    const found = elements.find(item => item.id === element);
    const box = found ? { x: found.x, y: found.y, w: found.w, h: Math.min(found.h, imageHeight - found.y) } : null;
    const inSlice = slice >= 1 && slice <= sliceCount;
    // top: where to scroll to. null means the problem is about the page as a whole.
    const step = { title, problem, fix, box, top: box ? box.y : inSlice ? (slice - 1) * SLICE_HEIGHT : null };
    // What the element says now, where that is one piece of text
    if (found?.text && /^(h[1-6]|p|a|button|label)$/.test(found.tag)) step.text = found.text;
    if (previous_id && previous_id !== 'none') step.previousId = previous_id;
    return step;
  });
}

async function buildWalkthrough(page, previous, screenshotsDir, client, model) {
  // shortcut: only the page's first screenshot (its default state) is used, extend if problems in opened menus matter
  const imagePath = path.join(screenshotsDir, page.screenshot);
  const { width, height } = await sharp(imagePath).metadata();
  const sliceCount = Math.min(MAX_SLICES, Math.ceil(height / SLICE_HEIGHT));

  // Uploaded screenshots have no element map: their steps point at a slice instead
  const mapPath = imagePath + ELEMENT_MAP_SUFFIX;
  const elements = (await fs.pathExists(mapPath) ? await fs.readJson(mapPath) : [])
    .filter(item => item.y < Math.min(height, sliceCount * SLICE_HEIGHT) && item.x + item.w <= width && item.h <= MAX_BOX_HEIGHT)
    .map((item, i) => ({ ...item, id: `e${i + 1}` }));

  const content = [{ type: 'text', text: getPrompt(page, previous) }];
  for (let i = 0; i < sliceCount; i++) {
    const top = i * SLICE_HEIGHT;
    const slice = await sharp(imagePath)
      .extract({ left: 0, top, width, height: Math.min(SLICE_HEIGHT, height - top) })
      .jpeg({ quality: 80 })
      .toBuffer();
    const listed = elements
      .filter(item => item.y >= top && item.y < top + SLICE_HEIGHT)
      .map(item => `${item.id} ${item.tag} x${item.x} y${item.y - top} ${item.w}x${item.h} ${JSON.stringify(item.text)}`);
    content.push(
      { type: 'text', text: `Slice ${i + 1} of ${sliceCount}:` },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: slice.toString('base64') } },
      { type: 'text', text: listed.join('\n') || 'No elements listed.' },
    );
  }

  const { steps, previous: checks = [] } = await requestJSON(client, model, content, previous.length ? RESCAN_SCHEMA : STEPS_SCHEMA);
  return { walkthrough: { image: page.screenshot, width, height, steps: toSteps(steps, elements, height, sliceCount) }, checks };
}

/**
 * Adds `walkthrough` to each page. The report is still complete without one, so a failure is only logged.
 * Returns options.previousProblems, each with a status: fixed, still_there or unclear.
 */
async function addWalkthroughs(pages, screenshotsDir, options = {}) {
  const model = options.model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6';
  const client = options.client || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 4 });
  const concurrency = 3;
  const previousProblems = (options.previousProblems || []).map((problem, i) => ({ ...problem, id: `old${i + 1}`, status: 'unclear' }));

  for (let i = 0; i < pages.length; i += concurrency) {
    await Promise.all(pages.slice(i, i + concurrency).map(async page => {
      const previous = previousProblems.filter(({ url }) => url === page.url);
      if (!page.screenshot || !(page.key_issues?.length || previous.length)) return;
      try {
        const { walkthrough, checks } = await buildWalkthrough(page, previous, screenshotsDir, client, model);
        for (const problem of previous) {
          const { status, reason } = checks.find(({ id }) => id === problem.id) || {};
          // A step about it means it is still there, whatever the status says
          problem.status = walkthrough.steps.some(({ previousId }) => previousId === problem.id) ? 'still_there' : status || 'unclear';
          if (problem.status === status) problem.reason = reason;
        }
        if (walkthrough.steps.length) page.walkthrough = walkthrough;
      } catch (error) {
        console.error(`     ❌ No walkthrough for ${page.url}: ${error.message}`);
      }
    }));
  }
  return previousProblems;
}

module.exports = { addWalkthroughs };
