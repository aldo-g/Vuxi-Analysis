const Anthropic = require('@anthropic-ai/sdk');
const { requestJSON, object } = require('../llm-analysis/request-json');

const MAX_PROBLEMS = 5;
const string = { type: 'string' };
const SCHEMA = object({
  problems: { type: 'array', items: object({ id: string, same_as: { type: 'array', items: string }, title: string, problem: string, fix: string, new_text: string }) },
});

const getPrompt = (candidates, { organizationName, primaryGoal, targetAudience }) => `Choose the ${MAX_PROBLEMS} problems the owner of this website should fix first.

Organization: ${organizationName}
${primaryGoal ? `The site's main goal: ${primaryGoal}\n` : ''}${targetAudience ? `Visitors: ${targetAudience}\n` : ''}
<problems>
${candidates.map(c => `${c.id} [${c.where}] ${c.title}
Problem: ${c.problem}
Fix: ${c.fix || 'none given'}${c.text ? `\nText there now: ${JSON.stringify(c.text)}` : ''}`).join('\n\n')}
</problems>

Return up to ${MAX_PROBLEMS}, most important first: those that most stop visitors from doing what the site is for. For each:
- id: the problem's id. If several are the same problem, use the clearest one and put the ids of the others in same_as.
- title: the problem in at most 8 words.
- problem: one plain sentence, at most 25 words, on what is wrong and what it costs the owner.
- fix: one instruction, at most 30 words, specific enough for a developer to carry out without asking.
- new_text: the exact words to put in place of "Text there now", if the fix is to reword it. Otherwise "". Never invent facts such as prices, numbers or names.

Rules:
- Something a visitor tried and could not do outranks an opinion about design.
- Use only what is listed. Plain text, no jargon, no severity labels.`;

/** The problems to lead the report with. Each says where it was seen: a page's walkthrough step, or a visitor task. */
async function pickTopProblems(pages, visitorTasks, about, options = {}) {
  const candidates = [
    ...visitorTasks.flatMap((task, i) => task.outcome === 'stuck' ? [{
      where: 'a visitor tried this', title: `Could not: ${task.goal}`, problem: task.summary, fix: task.fix,
      source: { task: i, url: task.steps.at(-1).url },
    }] : []),
    ...pages.flatMap(page => (page.walkthrough?.steps || []).map((step, i) => ({
      where: page.title, title: step.title, problem: step.problem, fix: step.fix, text: step.text,
      source: { step: i, url: page.url },
    }))),
  ].map((candidate, i) => ({ ...candidate, id: `p${i + 1}` }));
  if (!candidates.length) return [];

  try {
    const model = options.model || process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6';
    const client = options.client || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 4 });
    const { problems } = await requestJSON(client, model, getPrompt(candidates, about), SCHEMA);
    const find = id => candidates.find(candidate => candidate.id === id);
    const used = new Set();
    return problems.filter(({ id }) => find(id) && !used.has(id) && used.add(id)).slice(0, MAX_PROBLEMS)
      .map(({ id, same_as, title, problem, fix, new_text }) => {
        const { source, text } = find(id);
        const others = same_as.map(other => find(other)?.source.url).filter(url => url && url !== source.url);
        return {
          title, problem, fix, source, also_on: [...new Set(others)],
          // The current text comes from the page itself, never from the model
          rewording: text && new_text && new_text !== text ? { from: text, to: new_text } : null,
        };
      });
  } catch (error) {
    console.error(`     ❌ No top problems: ${error.message}`);
    return [];
  }
}

module.exports = { pickTopProblems };
