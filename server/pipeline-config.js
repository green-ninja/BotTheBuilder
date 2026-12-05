// The pipeline (the steps every ticket goes through) and what one project sets differently from the shared
// settings: the default, the checks of what the human submits, loading and saving. Also the figures per pipeline
// step (runStats). The shape of a pipeline (stages, where a ticket goes from each) is in public/pipeline.js.
import { sendBackTarget, shapeProblems, stageOf, stagesOf } from '../public/pipeline.js';
import { DELIVERIES, MAX_SHOT_URLS, MODEL_NAME, TOOLS } from './constants.js';
import { HttpError, requiredText, singleLine } from './validation.js';

const MAX_PIPELINE_STEPS = 12;
// analyse: the model reads and writes a report. code: the model changes the code.
// test: no model; a command is run, and if it fails the ticket goes back to the code step before it.
// screenshot: no model either; the app is started and pictures of its pages are attached to the ticket.
const STEP_KINDS = ['analyse', 'code', 'test', 'screenshot'];
// CHECK_KINDS (test, screenshot: no model; what they find wrong is for a code step to put right) and the shape of
// a pipeline (which steps run side by side, where a ticket goes from each) are in public/pipeline.js.
const MAX_COMMAND = 500;

// The step a ticket returns to when a step is not satisfied: see `sendBackTarget` in public/pipeline.js.
export { sendBackTarget };

/**
 * The steps every ticket goes through, used until the human defines their
 * own. Each step runs in its own fresh harness container; what a step
 * produces is posted on the ticket, which is how later steps learn of it.
 */
export const DEFAULT_PIPELINE = [
  {
    name: 'Plan',
    kind: 'analyse',
    prompt:
      'Read the ticket and write an implementation plan. Do not write code.\n' +
      'Cover: what will change and why; which existing files and functions are affected; new files with their paths; data or API changes; tests to add; documentation to update; risks and open questions together with the answer you will assume.\n' +
      'Be concrete and name real files from this repository.',
  },
  {
    name: 'Check the plan against the codebase',
    kind: 'analyse',
    prompt:
      'The previous step wrote an implementation plan (see the conversation). Check it against the actual codebase.\n' +
      'Do the files, functions and patterns it relies on really exist? Does every change sit in the right place for this project\'s structure and conventions? Would it duplicate something that already exists? Is anything missing?\n' +
      'Correct the plan where needed, then output the complete final plan that the next step will implement. Do not write code.\n' +
      'Requirement of this step: a final plan that fits the codebase. If the plan is so wrong or incomplete that it has to be written again from scratch, send the ticket back and say what the new plan must cover.',
  },
  {
    name: 'Write the code',
    kind: 'code',
    prompt:
      'Implement the ticket by following the final plan from the previous steps. Meet every acceptance criterion.\n' +
      'Add or update tests where the project has tests, and update every documentation file the change affects.\n' +
      'Requirement of this step: the plan can be implemented as written. If it cannot (it contradicts the codebase or the ticket, or leaves out something essential), do not guess: change nothing, send the ticket back and say what the plan must settle.',
  },
  {
    name: 'Review the code',
    kind: 'analyse',
    prompt:
      'Review the changes on this ticket\'s branch (the diff is included below) as a strict senior reviewer. Do not change any code.\n' +
      'Check: correctness; each acceptance criterion; edge cases and error handling; security; tests; documentation; the project\'s conventions; leftover debug code.\n' +
      'Output a numbered list of concrete findings, the most important first and at most ten. For each: the file, what is wrong, how to fix it, and a severity (must fix, should fix, or nit). Report only real problems you can point to in the diff; do not list what is fine, and do not speculate about things that might be missing. If there is nothing to fix, say "No findings."\n' +
      'Requirement of this step: there is an implementation worth reviewing. Findings that can be fixed are work for the next step, so list them and finish. Send the ticket back only if the implementation is missing or misses the point of the ticket so badly that it must be written again.',
  },
  {
    name: 'Fix the review findings',
    kind: 'code',
    prompt:
      'Fix what is still open: every "must fix" and "should fix" finding of the code review and, if quality assurance sent the ticket back to this step, everything its report says is not satisfied. Do not make unrelated changes.\n' +
      'If there is nothing to fix, change nothing.\n' +
      'Requirement of this step: the findings can be acted on. If one is too unclear or plainly wrong to act on, send the ticket back and say which and why.',
  },
  {
    name: 'Quality assurance',
    kind: 'analyse',
    prompt:
      'Do the final quality check of the changes on this ticket\'s branch (the diff is included below). Do not change any code.\n' +
      'Go through the acceptance criteria one by one and state for each whether the code satisfies it, with the evidence. Check that new behaviour is covered by tests and that the documentation was updated.\n' +
      'Requirement of this step: every acceptance criterion is satisfied, with tests and documentation in place. If anything is not, send the ticket back and list exactly what has to be fixed.',
  },
];

// How often a ticket may be sent back a step before the pipeline moves on regardless.
export const DEFAULT_MAX_RETURNS = 3;
const MAX_RETURNS_LIMIT = 20;

/** Checks the send-back limit the human submitted. */
export function validateMaxReturns(value) {
  if (value === undefined) return DEFAULT_MAX_RETURNS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_RETURNS_LIMIT) {
    throw new HttpError(422, `max_returns must be a whole number from 0 (never send back) to ${MAX_RETURNS_LIMIT}`);
  }
  return value;
}

const MAX_GENERAL_PROMPT = 8000;

/**
 * Checks the general instructions of a pipeline: text that every model step
 * is given in front of its own instructions. Empty if left out.
 */
export function validateGeneralPrompt(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > MAX_GENERAL_PROMPT) throw new HttpError(422, `general_prompt must be text of at most ${MAX_GENERAL_PROMPT} characters`);
  return value.trim();
}

/** Checks the switch that lets steps ask the human a question. On unless switched off. */
export function validateQuestions(value) {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new HttpError(422, 'questions must be true (steps may ask the human a question) or false');
  return value;
}

/** Checks a pipeline the human submitted and returns it in stored form. */
export function validatePipeline(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_PIPELINE_STEPS) {
    throw new HttpError(422, `steps must be a list of 1 to ${MAX_PIPELINE_STEPS} steps`);
  }
  const checked = steps.map((step, i) => {
    const where = `step ${i + 1}`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new HttpError(422, `${where} must be an object with name, kind and prompt (or command, for a test step; or url, for a screenshot step)`);
    if (!STEP_KINDS.includes(step.kind)) throw new HttpError(422, `${where}: kind must be "analyse" (writes a report), "code" (changes the code), "test" (runs a command) or "screenshot" (takes pictures of the running app)`);
    const name = singleLine(requiredText(step.name, `${where}: name`, 80), `${where}: name`, 80);
    // The shape: whether the step runs side by side with the one before it, and where the ticket goes from its stage.
    const shape = {};
    if (step.parallel !== undefined && step.parallel !== null && step.parallel !== false) {
      if (step.parallel !== true) throw new HttpError(422, `${where}: parallel must be true (the step runs side by side with the step before it) or left out`);
      shape.parallel = true;
    }
    if (step.on_done !== undefined && step.on_done !== null) {
      if (step.on_done !== 'end' && !Number.isInteger(step.on_done)) throw new HttpError(422, `${where}: on_done must be the index of the step the ticket goes on to when this one is satisfied, or "end"`);
      shape.on_done = step.on_done;
    }
    if (step.on_send_back !== undefined && step.on_send_back !== null) {
      if (!Number.isInteger(step.on_send_back)) throw new HttpError(422, `${where}: on_send_back must be the index of the step the ticket goes to when this one is not satisfied`);
      shape.on_send_back = step.on_send_back;
    }
    if (step.kind === 'test') return { name, kind: 'test', command: singleLine(requiredText(step.command, `${where}: command`, MAX_COMMAND), `${where}: command`, MAX_COMMAND), ...shape };
    if (step.kind === 'screenshot') {
      // The pages to take pictures of are pages of the app the step starts, inside the harness container: nothing else.
      const urls = singleLine(requiredText(step.url, `${where}: url`, 1000), `${where}: url`, 1000).split(/[\s,]+/).filter(Boolean);
      const local = (url) => ['localhost', '127.0.0.1'].includes(URL.parse(url)?.hostname) && URL.parse(url).protocol === 'http:';
      if (urls.length > MAX_SHOT_URLS || !urls.every(local)) throw new HttpError(422, `${where}: url must be 1 to ${MAX_SHOT_URLS} addresses of the app as it runs in the harness container, each starting with http://localhost, for example http://localhost:3000/`);
      const command = step.command === undefined || step.command === null ? '' : singleLine(step.command, `${where}: command`, MAX_COMMAND);
      return { name, kind: 'screenshot', url: urls.join(' '), ...(command ? { command } : {}), ...shape };
    }
    // A model step may name its own model and its own coding tool; left out, the harness settings apply.
    const own = {};
    const model = step.model === undefined || step.model === null ? '' : singleLine(step.model, `${where}: model`, 200, MODEL_NAME);
    if (model) own.model = model;
    if (step.tool !== undefined && step.tool !== null && step.tool !== '') {
      if (!TOOLS.includes(step.tool)) throw new HttpError(422, `${where}: tool must be one of: ${TOOLS.join(', ')} (or left out, to use the one from the harness settings)`);
      own.tool = step.tool;
    }
    return { name, kind: step.kind, prompt: requiredText(step.prompt, `${where}: prompt`, 8000), ...own, ...shape };
  });
  const wrong = shapeProblems(checked).find((problem) => !problem.warning);
  if (wrong) throw new HttpError(422, wrong.message);
  // A target is stored as the first step of the stage it lies in, and not at all where it is what happens anyway.
  const stages = stagesOf(checked);
  const first = (index) => stages[stageOf(checked, index)].first;
  return checked.map((step, i) => {
    const { on_done: done, on_send_back: back, ...rest } = step;
    const next = stages[stageOf(checked, i) + 1]?.first;
    return {
      ...rest,
      ...(done === 'end' && next !== undefined ? { on_done: 'end' } : {}),
      ...(Number.isInteger(done) && first(done) !== next ? { on_done: first(done) } : {}),
      ...(Number.isInteger(back) ? { on_send_back: first(back) } : {}),
    };
  });
}

/**
 * The step a ticket starts at when it is taken: the one the human chose when sending it back (`resume`), else the
 * first. Always the first step of a stage, and within the pipeline as it is now.
 */
export function startStep(steps, resume) {
  const index = Math.min(Math.max(resume ?? 0, 0), steps.length - 1);
  return stagesOf(steps)[stageOf(steps, index)]?.first ?? 0;
}

// What a project may set differently from the shared harness settings.
export const PROJECT_FIELDS = ['base_branch', 'read_files', 'aider_args', 'delivery'];

/**
 * What one project sets differently from the shared settings: its own base
 * branch, context files, Aider arguments and pipeline. null means "as
 * shared". Stored together for all projects as JSON under `project_config`.
 */
export function loadProjectSettings(db, project) {
  let own = {};
  try {
    const all = JSON.parse(db.getSetting('project_config') || '{}');
    if (all && typeof all === 'object' && Object.hasOwn(all, project) && all[project] && typeof all[project] === 'object') own = all[project];
  } catch {
    // Unreadable setting: the project has nothing of its own.
  }
  const settings = Object.fromEntries(PROJECT_FIELDS.map((name) => [name, typeof own[name] === 'string' ? own[name] : null]));
  const steps = own.pipeline?.steps;
  settings.pipeline = Array.isArray(steps) && steps.length > 0 ? { steps, max_returns: own.pipeline.max_returns ?? DEFAULT_MAX_RETURNS, questions: own.pipeline.questions ?? true, general_prompt: own.pipeline.general_prompt ?? '' } : null;
  return settings;
}

/** Applies a PATCH body to a project's own settings (null = as shared) and stores the result. */
export function saveProjectSettings(db, project, body) {
  const next = loadProjectSettings(db, project);
  const limits = { base_branch: [200, /^[\w./-]*$/], read_files: [1000], aider_args: [2000] };
  for (const name of PROJECT_FIELDS) {
    if (body[name] === undefined) continue;
    if (name === 'delivery' && body.delivery !== null && !DELIVERIES.includes(body.delivery)) throw new HttpError(422, 'delivery must be "merge", "pr" or null (as in the shared settings)');
    next[name] = body[name] === null ? null : name === 'delivery' ? body.delivery : singleLine(body[name], name, ...limits[name]);
  }
  if (body.pipeline !== undefined) {
    const pipeline = body.pipeline;
    if (pipeline !== null && (typeof pipeline !== 'object' || Array.isArray(pipeline))) throw new HttpError(422, 'pipeline must be an object with steps and max_returns, or null to use the shared pipeline');
    next.pipeline = pipeline === null ? null : { steps: validatePipeline(pipeline.steps), max_returns: validateMaxReturns(pipeline.max_returns), questions: validateQuestions(pipeline.questions), general_prompt: validateGeneralPrompt(pipeline.general_prompt) };
  }
  let all = {};
  try {
    all = JSON.parse(db.getSetting('project_config') || '{}') ?? {};
  } catch {
    // Start again from nothing.
  }
  const kept = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== null));
  if (Object.keys(kept).length > 0) all[project] = kept;
  else delete all[project];
  db.setSetting('project_config', JSON.stringify(all));
  return loadProjectSettings(db, project);
}

/**
 * The pipeline in force for the tickets of `project`: the project's own if
 * it has one, else the shared one the human saved, else the default.
 */
export function loadPipeline(db, project = '') {
  const own = project ? loadProjectSettings(db, project).pipeline : null;
  if (own) return { ...own, is_default: false };
  try {
    const stored = JSON.parse(db.getSetting('harness_pipeline') || 'null');
    // Version 1.6 stored just the list of steps.
    const steps = Array.isArray(stored) ? stored : stored?.steps;
    if (Array.isArray(steps) && steps.length > 0) {
      return { steps, max_returns: stored.max_returns ?? DEFAULT_MAX_RETURNS, questions: stored.questions ?? true, general_prompt: stored.general_prompt ?? '', is_default: false };
    }
  } catch {
    // Unreadable setting: fall back to the default.
  }
  return { steps: DEFAULT_PIPELINE, max_returns: DEFAULT_MAX_RETURNS, questions: true, general_prompt: '', is_default: true };
}

/**
 * Sums up harness runs per pipeline step: how often the step ran, for how
 * many tickets, how long, and how its runs ended. This is what shows which
 * steps earn their time. Steps are identified by name and kind as they were
 * when the run started; those of `steps` (the current pipeline) come first,
 * in pipeline order.
 */
export function runStats(runs, steps = []) {
  const byStep = new Map();
  const byModel = new Map();
  const total = { tokens_sent: 0, tokens_received: 0, cost_usd: 0 };
  const tickets = new Set();
  let seconds = 0;
  for (const run of runs) {
    const key = `${run.step_kind}\n${run.step_name}`;
    if (!byStep.has(key)) {
      byStep.set(key, { step_name: run.step_name, step_kind: run.step_kind, runs: 0, tickets: new Set(), seconds: 0, longest_seconds: 0, done: 0, sent_back: 0, question: 0, failed: 0, other: 0, tokens_sent: 0, tokens_received: 0, cost_usd: 0 });
    }
    const entry = byStep.get(key);
    // What the runs used is summed up three ways: per step, per model, and in all.
    if (run.model || run.tool) {
      const name = `${run.tool}\n${run.model}`;
      if (!byModel.has(name)) byModel.set(name, { model: run.model, tool: run.tool, runs: 0, seconds: 0, tokens_sent: 0, tokens_received: 0, cost_usd: 0 });
      byModel.get(name).runs += 1;
      byModel.get(name).seconds += run.seconds ?? 0;
    }
    for (const sum of [entry, total, byModel.get(`${run.tool}\n${run.model}`)].filter(Boolean)) {
      sum.tokens_sent += run.tokens_sent ?? 0;
      sum.tokens_received += run.tokens_received ?? 0;
      sum.cost_usd += run.cost_usd ?? 0;
    }
    entry.runs += 1;
    entry.tickets.add(run.item_id);
    entry.seconds += run.seconds ?? 0;
    entry.longest_seconds = Math.max(entry.longest_seconds, run.seconds ?? 0);
    entry[['done', 'sent_back', 'question', 'failed'].includes(run.outcome) ? run.outcome : 'other'] += 1;
    tickets.add(run.item_id);
    seconds += run.seconds ?? 0;
  }
  const place = (entry) => {
    const index = steps.findIndex((step) => step.name === entry.step_name && step.kind === entry.step_kind);
    return index === -1 ? steps.length : index;
  };
  return {
    runs: runs.length,
    tickets: tickets.size,
    seconds,
    ...total,
    models: [...byModel.values()].sort((a, b) => b.cost_usd - a.cost_usd || b.tokens_sent + b.tokens_received - (a.tokens_sent + a.tokens_received) || a.model.localeCompare(b.model, 'en')),
    steps: [...byStep.values()]
      .sort((a, b) => place(a) - place(b) || a.step_name.localeCompare(b.step_name, 'en'))
      .map((entry) => ({ ...entry, tickets: entry.tickets.size, average_seconds: Math.round(entry.seconds / entry.runs) })),
  };
}
