// HTTP layer: routes, validation, agent auth and the workflow rules.
// Storage and the atomic state changes live in db.js.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import express from 'express';
import { openDb } from './db.js';
import { CHECK_KINDS, stageOf, stagesOf } from './public/pipeline.js';
import { readyProblems } from './public/ready.js';
import { BOARD_COOKIE, COOKIE_LABEL, SAFE_METHODS, bearerOf, cookieValue, resolveBoardKey, resolveToken, sha256, unlockLink } from './server/auth.js';
import { detectLlm, githubClient, launcherClient, llmBase, postNotification } from './server/clients.js';
import {
  ATTACHMENT_CSP,
  AUTO_START_GAP_MS,
  BREAKER_RUNS,
  CONFIG_EXIT,
  CSP,
  DAY_MS,
  DELIVERIES,
  DOCS_CSP,
  GITHUB_POLL_MS,
  HARNESS_TICK_MS,
  LLM_CHECK_MS,
  MAX_BUDGET_USD,
  MAX_DIFF_PARTS,
  MAX_IMAGE_BYTES,
  MAX_JSON_BYTES,
  MAX_PROMPT_CHARS,
  MAX_RETRY_LIMIT,
  MAX_SCREENSHOT_BYTES,
  MAX_TEXT,
  MAX_TITLE,
  MAX_TOKENS,
  MAX_VIDEO_BYTES,
  MIN_PROMPT_CHARS,
  MODEL_NAME,
  NOTIFY_EVENTS,
  RETRY_DELAYS_MS,
  ROOT,
  RUN_LOG_CHARS,
  RUN_LOG_LINES,
  TOOLS,
  TRANSIENT_EXIT,
  WATCHDOG_GRACE_MS,
  WATCHDOG_LIMITS,
} from './server/constants.js';
import { PROJECT_FIELDS, loadPipeline, loadProjectSettings, startStep } from './server/pipeline-config.js';
import { agentRoutes } from './server/routes-agent.js';
import { humanRoutes } from './server/routes-human.js';
import { HttpError, bodyOf, singleLine } from './server/validation.js';

// What the files in server/ export for others (the tests, the scripts): server.js stays the one place to import from.
export { cookieValue, resolveBoardKey, resolveToken, unlockLink } from './server/auth.js';
export { detectLlm, githubClient, launcherClient, postNotification } from './server/clients.js';
export { NOTIFY_EVENTS, TOOLS } from './server/constants.js';
export { importRows, parseCsv } from './server/csv.js';
export {
  DEFAULT_MAX_RETURNS,
  DEFAULT_PIPELINE,
  loadPipeline,
  loadProjectSettings,
  runStats,
  sendBackTarget,
  startStep,
  validateGeneralPrompt,
  validateMaxReturns,
  validatePipeline,
  validateQuestions,
} from './server/pipeline-config.js';
export { notesText } from './server/routes-human.js';
export { planTickets, reviewPayload, sniffMedia, withoutTickets } from './server/validation.js';
export { AGENT_TRANSITIONS, checkTransition } from './server/workflow.js';

// ---------------------------------------------------------------------------
// Harness control
// ---------------------------------------------------------------------------

/**
 * What the harness needs in its environment about images attached to
 * tickets. `images` is the setting: 'off' never gives them to the model;
 * 'auto' gives them to a hosted model (Aider knows which of those can see)
 * and to a local model the server reports as able to see; 'on' gives them to
 * a local model regardless. HARNESS_VISION makes the harness tell Aider that
 * the model accepts images, which Aider cannot know of a local model.
 */
export function imageEnv(images, llm) {
  if (images === 'off') return {};
  if (!llm?.model) return { HARNESS_IMAGES: '1' };
  return images === 'on' || llm.vision ? { HARNESS_IMAGES: '1', HARNESS_VISION: '1' } : {};
}

/** What Aider needs in its environment to use a detected local LLM server. */
export function llmEnv(llm, address, variables = {}) {
  if (!llm?.model) return {};
  // A local server has its own sampling settings, chosen for the model it serves.
  // Aider would override them with temperature 0, which sends some reasoning
  // models into endless repetition; this tells the harness to leave them alone.
  const sampling = { HARNESS_SERVER_SAMPLING: '1' };
  // HARNESS_MODEL_PREFIX: what Aider needs in front of a model name of this server, for a pipeline step that names its own model.
  if (llm.kind === 'ollama') return { OLLAMA_API_BASE: llmBase(address), AIDER_MODEL: `ollama_chat/${llm.model}`, HARNESS_MODEL_PREFIX: 'ollama_chat/', ...sampling };
  // OpenAI-compatible servers usually ignore the key, but Aider insists on one being set.
  return { OPENAI_API_BASE: `${llmBase(address)}/v1`, OPENAI_API_KEY: variables.OPENAI_API_KEY ?? 'local', AIDER_MODEL: `openai/${llm.model}`, HARNESS_MODEL_PREFIX: 'openai/', ...sampling };
}

// The harness settings the human edits in the board. Stored as JSON in the
// settings table under `harness_config`.
const HARNESS_DEFAULTS = {
  repo: '', // name of a repository in the launcher's projects folder
  llm_url: '', // address of a local LLM server; when set, its model is used and `model` is ignored
  llm_model: '', // a model of that server; empty = the first one it reports
  model: '',
  tool: 'aider', // the coding tool for pipeline steps that name none: aider, claude or custom (see TOOLS)
  base_branch: '',
  read_files: 'docs/CONVENTIONS.md',
  aider_args: '',
  timeout_minutes: 60,
  max_parallel: 1, // how many tickets the harness works on at the same time, each in a container of its own
  // Budgets; 0 means no limit. Per ticket: what one ticket may use from the moment it is taken until it is
  // handed over. Per day: what all harness runs together may use within any 24 hours.
  budget_ticket_usd: 0,
  budget_ticket_tokens: 0,
  budget_day_usd: 0,
  budget_day_tokens: 0,
  // How finished work is delivered. merge: moving a ticket to Done merges its branch in the local repository.
  // pr: when a ticket is submitted for review its branch is pushed to GitHub and a pull request is opened.
  delivery: 'merge',
  github_token: '', // a GitHub token that may push and open pull requests; a credential, never returned
  pr_ci_reject: false, // whether a pull request whose checks fail sends its ticket back to the agent by itself
  dep_cache: false, // whether harness containers get their project's download cache (a Docker volume per project)
  // Long tickets. history_chars: when the conversation on a ticket is longer than this, its older part is given to
  // the model as a summary (0: never). diff_chars: how much of a ticket's diff a report step reads at once.
  // diff_parts: a longer diff is read in up to this many parts of that size (0: it is cut off instead).
  history_chars: 30000,
  diff_chars: 20000,
  diff_parts: 8,
  require_ready: false, // whether the harness leaves To Do tickets alone that say too little (see readyProblems)
  retry_limit: 2, // how often a step is tried again by itself after a passing failure of the model provider
  notify_url: '', // where a message is POSTed when something needs the human; a credential, never returned
  notify_events: NOTIFY_EVENTS, // which events are worth a message
  merge_on_done: true, // moving a ticket to Done merges its branch into the base branch
  images: 'auto', // whether images attached to tickets are given to the model: auto, on or off (see imageEnv)
  variables: {}, // provider keys and endpoints, and any other AIDER_* option
};
const VARIABLE_NAME = /^(?:(?:AIDER|ANTHROPIC|CLAUDE_CODE)_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_API_(?:KEY|BASE|VERSION))$/;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/;
const MAX_VARIABLES = 30;

/** Applies a PATCH body to the stored harness settings and returns the new settings. */
export function mergeHarnessConfig(current, body, { repos, slots = 1 }) {
  const next = { ...current, variables: { ...current.variables } };
  if (body.repo !== undefined) {
    if (body.repo !== '' && !repos.includes(body.repo)) {
      throw new HttpError(422, 'repo must be the name of a project: one of the git repositories in the projects folder (or empty)');
    }
    next.repo = body.repo;
  }
  if (body.llm_url !== undefined) {
    const address = singleLine(body.llm_url, 'llm_url', 500);
    const parsed = address ? URL.parse(address) : null;
    if (address && (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)) {
      throw new HttpError(422, 'llm_url must be an http or https address without user name or password, for example http://localhost:8080');
    }
    next.llm_url = address;
  }
  if (body.llm_model !== undefined) next.llm_model = singleLine(body.llm_model, 'llm_model', 300);
  if (body.model !== undefined) next.model = singleLine(body.model, 'model', 200, MODEL_NAME);
  if (body.tool !== undefined) {
    if (!TOOLS.includes(body.tool)) throw new HttpError(422, `tool must be one of: ${TOOLS.join(', ')}`);
    next.tool = body.tool;
  }
  if (body.base_branch !== undefined) next.base_branch = singleLine(body.base_branch, 'base_branch', 200, /^[\w./-]*$/);
  if (body.read_files !== undefined) next.read_files = singleLine(body.read_files, 'read_files', 1000);
  if (body.aider_args !== undefined) next.aider_args = singleLine(body.aider_args, 'aider_args', 2000);
  if (body.timeout_minutes !== undefined) {
    if (!Number.isInteger(body.timeout_minutes) || body.timeout_minutes < 1 || body.timeout_minutes > 1440) {
      throw new HttpError(422, 'timeout_minutes must be a whole number between 1 and 1440');
    }
    next.timeout_minutes = body.timeout_minutes;
  }
  if (body.max_parallel !== undefined) {
    // `slots` is how many harness containers the launcher runs at most (HARNESS_MAX_PARALLEL on the host).
    if (!Number.isInteger(body.max_parallel) || body.max_parallel < 1 || body.max_parallel > slots) {
      throw new HttpError(422, `max_parallel must be a whole number from 1 to ${slots}: this installation runs at most ${slots} harness container${slots === 1 ? '' : 's'} at a time (HARNESS_MAX_PARALLEL in .env)`);
    }
    next.max_parallel = body.max_parallel;
  }
  if (body.delivery !== undefined) {
    if (!DELIVERIES.includes(body.delivery)) throw new HttpError(422, 'delivery must be "merge" (merge the branch locally) or "pr" (open a pull request on GitHub)');
    next.delivery = body.delivery;
  }
  if (body.github_token !== undefined) {
    const value = body.github_token === null ? '' : singleLine(body.github_token, 'github_token', 512);
    if (value && !/^[\x21-\x7e]+$/.test(value)) throw new HttpError(422, 'github_token contains characters a token cannot have');
    next.github_token = value;
  }
  if (body.pr_ci_reject !== undefined) {
    if (typeof body.pr_ci_reject !== 'boolean') throw new HttpError(422, 'pr_ci_reject must be true or false');
    next.pr_ci_reject = body.pr_ci_reject;
  }
  if (body.dep_cache !== undefined) {
    if (typeof body.dep_cache !== 'boolean') throw new HttpError(422, 'dep_cache must be true or false');
    next.dep_cache = body.dep_cache;
  }
  if (body.history_chars !== undefined) {
    const ok = Number.isInteger(body.history_chars) && (body.history_chars === 0 || (body.history_chars >= MIN_PROMPT_CHARS && body.history_chars <= MAX_PROMPT_CHARS));
    if (!ok) throw new HttpError(422, `history_chars must be 0 (never summarise) or a whole number of characters from ${MIN_PROMPT_CHARS} to ${MAX_PROMPT_CHARS}`);
    next.history_chars = body.history_chars;
  }
  if (body.diff_chars !== undefined) {
    if (!Number.isInteger(body.diff_chars) || body.diff_chars < MIN_PROMPT_CHARS || body.diff_chars > MAX_PROMPT_CHARS) throw new HttpError(422, `diff_chars must be a whole number of characters from ${MIN_PROMPT_CHARS} to ${MAX_PROMPT_CHARS}`);
    next.diff_chars = body.diff_chars;
  }
  if (body.diff_parts !== undefined) {
    if (!Number.isInteger(body.diff_parts) || body.diff_parts < 0 || body.diff_parts > MAX_DIFF_PARTS) throw new HttpError(422, `diff_parts must be a whole number from 0 (cut a long diff off) to ${MAX_DIFF_PARTS}`);
    next.diff_parts = body.diff_parts;
  }
  if (body.require_ready !== undefined) {
    if (typeof body.require_ready !== 'boolean') throw new HttpError(422, 'require_ready must be true or false');
    next.require_ready = body.require_ready;
  }
  if (body.retry_limit !== undefined) {
    if (!Number.isInteger(body.retry_limit) || body.retry_limit < 0 || body.retry_limit > MAX_RETRY_LIMIT) throw new HttpError(422, `retry_limit must be a whole number from 0 (never try again by itself) to ${MAX_RETRY_LIMIT}`);
    next.retry_limit = body.retry_limit;
  }
  if (body.notify_url !== undefined) {
    const address = body.notify_url === null ? '' : singleLine(body.notify_url, 'notify_url', 2000);
    const parsed = address ? URL.parse(address) : null;
    if (address && (!parsed || !['http:', 'https:'].includes(parsed.protocol))) throw new HttpError(422, 'notify_url must be an http or https address (or empty, for no notifications)');
    next.notify_url = address;
  }
  if (body.notify_events !== undefined) {
    if (!Array.isArray(body.notify_events) || body.notify_events.some((event) => !NOTIFY_EVENTS.includes(event))) throw new HttpError(422, `notify_events must be a list of: ${NOTIFY_EVENTS.join(', ')}`);
    next.notify_events = NOTIFY_EVENTS.filter((event) => body.notify_events.includes(event));
  }
  for (const name of ['budget_ticket_usd', 'budget_day_usd']) {
    if (body[name] === undefined) continue;
    if (typeof body[name] !== 'number' || !Number.isFinite(body[name]) || body[name] < 0 || body[name] > MAX_BUDGET_USD) throw new HttpError(422, `${name} must be an amount in US dollars from 0 (no limit) to ${MAX_BUDGET_USD}`);
    next[name] = body[name];
  }
  for (const name of ['budget_ticket_tokens', 'budget_day_tokens']) {
    if (body[name] === undefined) continue;
    if (!Number.isInteger(body[name]) || body[name] < 0 || body[name] > MAX_TOKENS) throw new HttpError(422, `${name} must be a whole number of tokens, 0 for no limit`);
    next[name] = body[name];
  }
  if (body.merge_on_done !== undefined) {
    if (typeof body.merge_on_done !== 'boolean') throw new HttpError(422, 'merge_on_done must be true or false');
    next.merge_on_done = body.merge_on_done;
  }
  if (body.images !== undefined) {
    if (!['auto', 'on', 'off'].includes(body.images)) throw new HttpError(422, 'images must be "auto", "on" or "off"');
    next.images = body.images;
  }
  if (body.variables !== undefined) {
    if (!body.variables || typeof body.variables !== 'object' || Array.isArray(body.variables)) {
      throw new HttpError(422, 'variables must be an object of NAME: value (null removes a variable)');
    }
    for (const [name, value] of Object.entries(body.variables)) {
      if (!VARIABLE_NAME.test(name)) {
        throw new HttpError(422, `${name.slice(0, 80)} is not an allowed variable name. Allowed: AIDER_..., ANTHROPIC_..., CLAUDE_CODE_... and names ending in _API_KEY, _API_BASE or _API_VERSION`);
      }
      if (value === null) delete next.variables[name];
      else if (typeof value !== 'string' || value === '') throw new HttpError(422, `${name} needs a value (or null to remove it)`);
      else next.variables[name] = singleLine(value, name, 10_000);
    }
    if (Object.keys(next.variables).length > MAX_VARIABLES) throw new HttpError(422, `at most ${MAX_VARIABLES} variables`);
  }
  return next;
}

const usd = (amount) => `$${amount.toFixed(2)}`;
const tokenCount = (tokens) => `${tokens >= 1000 ? `${Math.round(tokens / 1000).toLocaleString('en')}k` : tokens} tokens`;

/**
 * Whether `spent` ({ tokens_sent, tokens_received, cost_usd }) has reached a
 * budget: "what was spent of what is allowed", in words, or null. A limit of
 * 0 is no limit. Money is checked first; tokens count what was sent and
 * received together.
 */
export function overBudget(spent, usdLimit, tokenLimit) {
  const tokens = spent.tokens_sent + spent.tokens_received;
  if (usdLimit > 0 && spent.cost_usd >= usdLimit) return `${usd(spent.cost_usd)} of ${usd(usdLimit)}`;
  if (tokenLimit > 0 && tokens >= tokenLimit) return `${tokenCount(tokens)} of ${tokenCount(tokenLimit)}`;
  return null;
}

/** The description of the pull request that publishes an item's work. */
function pullBody(item) {
  return [
    item.description.trim(),
    item.acceptance_criteria.trim() ? `**Acceptance criteria**\n\n${item.acceptance_criteria.trim()}` : '',
    item.github_issue ? `Closes #${item.github_issue}` : '',
    `_Opened by BotTheBuilder for ticket #${item.id}._`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The environment the stored settings add to the harness container. */
export function harnessEnv(config) {
  return {
    ...config.variables,
    ...(config.model ? { AIDER_MODEL: config.model } : {}),
    ...(config.tool && config.tool !== 'aider' ? { HARNESS_TOOL: config.tool } : {}),
    ...(config.base_branch ? { HARNESS_BASE_BRANCH: config.base_branch } : {}),
    ...(config.read_files ? { HARNESS_READ: config.read_files } : {}),
    ...(config.aider_args ? { HARNESS_AIDER_ARGS: config.aider_args } : {}),
    HARNESS_TIMEOUT_MINUTES: String(config.timeout_minutes),
    HARNESS_HISTORY_CHARS: String(config.history_chars),
    HARNESS_DIFF_CHARS: String(config.diff_chars),
    HARNESS_DIFF_PARTS: String(config.diff_parts),
  };
}

/**
 * Supervises the Aider harness containers through the launcher. `tick()`
 * refreshes their state and, with auto-start on, starts one for every ticket
 * there is room for: the next pipeline step of a ticket that is under way, or
 * a ticket from To Do. A harness container does one pipeline step of one
 * ticket and exits, so working through To Do is this loop starting a fresh
 * container per step. By default one ticket is worked on at a time; the
 * setting `max_parallel` allows several, each in a container of its own (a
 * "slot" of the launcher). It also keeps the harness settings the human edits
 * in the board and hands them to the launcher at each start. Without a
 * launcher (`launcher` is undefined) the feature is off and the actions
 * answer 409.
 */
export function createHarnessControl({ db, token, launcher, now = Date.now, detect = detectLlm, localhostAlias = '', defaultLlmUrl = '', notifier = postNotification, githubApi = 'https://api.github.com' }) {
  let last = { state: 'unknown' }; // the launcher's answer; until the first tick has asked, nothing is known
  const lastStart = new Map(); // slot -> when a harness was last started in it
  let refusal = null; // why the launcher refused the last start; cleared by new settings or a manual start
  let llm = null; // the local LLM server as last detected, or null if none is configured
  let llmCheckedAt = -Infinity;

  // "localhost" in an address the human typed means this computer. Inside a
  // container that is a different name (host.docker.internal with Docker).
  const fromContainer = (url) => (localhostAlias ? url.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?=[:/]|$)/i, `$1${localhostAlias}`) : url);

  const launched = new Map(); // "ticket id:step" -> { key, slot }: what the last automatic start for it was meant to work on (see workKey)
  let stalled = null; // set when a harness run ended cleanly but nothing moved forward
  const acknowledged = new Map(); // slot -> the failed run in it that needs no attention any more: its ticket was set aside, or the human pressed Start
  let breakerSeen = 0; // the newest failed run the human has answered by pressing Start (see breaker)
  let notifyError = null; // why the last notification could not be sent
  let saidStopped = false; // whether the human has been told that the harness is held
  let primed = false; // whether the containers left over from before this process started have been looked at
  let folders = null; // the names of the project folders the launcher lists, as last heard; null while nothing is known

  // --- One thing at a time ----------------------------------------------------

  // A tick, a Start and a Stop all ask the launcher, record the runs that ended and start containers, and wait
  // for the launcher (and for GitHub) in between. Two of them under way at once would both see the same ended
  // run and both settle it (a retry counted twice, a comment posted twice), and would overwrite each other's
  // picture of the containers. So each waits until the one before it is through.
  let turn = Promise.resolve(); // settles when everything that was asked for so far is done
  let inFlight = 0; // how many pieces of work are under way or waiting for their turn
  function inTurn(work) {
    inFlight += 1;
    const done = turn.then(work).finally(() => {
      inFlight -= 1;
    });
    turn = done.catch(() => {}); // an error is for whoever asked; the next in line runs all the same
    return done;
  }

  // --- The harness containers ("slots") ---------------------------------------

  const reachable = () => !['unknown', 'unreachable'].includes(last.state);
  // Every slot the launcher has. A launcher that knows only one container reports no list: it is the one slot.
  const slots = () => (!reachable() ? [] : Array.isArray(last.slots) ? last.slots : [{ ...last, slot: 0 }]);
  const active = (slot) => slot.state === 'running' || slot.state === 'starting';
  const failed = (slot) => slot.state === 'exited' && slot.exit_code !== 0;
  const signature = (slot) => `${slot.started_at ?? ''}|${slot.finished_at ?? ''}|${slot.exit_code}`;
  // A harness that stopped with an error, or that the human stopped, keeps
  // everything stopped until the human presses Start. This keeps a failing
  // ticket from being retried (and paid for) in a loop.
  const holding = (slot) => failed(slot) && acknowledged.get(slot.slot) !== signature(slot);
  /**
   * A failure is normally one ticket's problem: the ticket is set aside and
   * the others go on. But when run after run fails, on whatever ticket,
   * something else is wrong (the model, a key, the setup), and going on would
   * only spend more on it. The last few runs having all failed for good holds
   * everything until the human presses Start. Failures that may pass are not
   * counted; they have their own way of waiting.
   */
  function breaker() {
    const recent = db.lastEndedRuns(BREAKER_RUNS);
    const tripped = recent.length === BREAKER_RUNS && recent[0].id > breakerSeen && recent.every((run) => run.outcome === 'failed' && run.exit_code !== TRANSIENT_EXIT);
    return tripped ? `The last ${BREAKER_RUNS} harness runs all failed, so nothing more is started. Look at the tickets that are on hold and at the settings (model, API key), then press Start.` : null;
  }
  const held = () => slots().some(holding) || breaker() !== null;
  // How many tickets may be worked on at the same time: the setting, within what the launcher can run.
  const maxParallel = () => Math.max(1, Math.min(loadConfig().max_parallel, last.max_slots ?? (slots().length || 1)));
  // The slot the outside world is told about when it asks for "the" harness:
  // one that is at work, else one that needs attention, else the one that finished last.
  function focus() {
    const all = slots();
    const ended = all.filter((slot) => slot.state === 'exited').sort((a, b) => String(b.finished_at ?? '').localeCompare(String(a.finished_at ?? '')));
    return all.find((slot) => slot.state === 'running') ?? all.find((slot) => slot.state === 'starting') ?? all.find(holding) ?? ended[0] ?? all[0];
  }

  // --- The work ---------------------------------------------------------------

  const autoStart = () => db.getSetting('harness_auto_start') !== '0';
  // A ticket that waits for another ticket to be Done is not taken. Nor, if the human wants it so, is one that
  // says too little to be done well.
  const thin = (item) => loadConfig().require_ready && readyProblems(item).length > 0;
  const ready = (item) => item.blockers_open.length === 0 && !thin(item);
  // How many To Do tickets could be taken now.
  const waiting = () => db.listItems({ status: 'To Do' }).filter((item) => ready(item) && runnable(item)).length;
  // The tickets the harness is in the middle of: In Progress and claimed by the
  // harness's agent name. Between two pipeline steps no container runs, and
  // this is what tells the supervisor that there is still work to continue.
  // A ticket that waits for the human's answer to a question is set aside until the answer is there.
  // The same goes for a ticket on hold, until the human resumes it.
  const workers = () => (last.agent ? db.listItems({ status: 'In Progress' }).filter((item) => item.claimed_by === last.agent && !item.question_at && !item.hold_reason) : []);
  // The tickets that are on hold, in all projects.
  const holds = () => db.listItems({ status: 'In Progress' }).filter((item) => item.hold_reason).map((item) => ({ id: item.id, title: item.title, project: item.project, kind: item.hold_kind, reason: item.hold_reason }));
  // The tickets on which an agent is waiting for the human's answer.
  const questions = () => db.listItems({ status: 'In Progress' }).filter((item) => item.question_at).map((item) => ({ id: item.id, title: item.title, project: item.project }));
  // A ticket is worked on in its own project's folder, so that folder has to be there: among the repositories
  // the launcher lists. A ticket without a project can be worked on if a repository is pinned on the host for such
  // tickets. A ticket that has no folder is left out, and the others go on; without this check its start would be
  // refused by the launcher, which stops everything, and the same ticket would be tried again after every Start.
  // Nothing is ruled out while the launcher has not been heard, nor when it lists no folder at all: then the
  // projects folder itself is missing, which is not one ticket's trouble, and the launcher's refusal says so.
  const runnable = (item) => (item.project === '' ? !reachable() || Boolean(last.default_repo) : !folders || folders.length === 0 || folders.includes(item.project));
  // Why such a ticket is not worked on, in a sentence for the human.
  const noFolder = (item) => (item.project === '' ? 'It belongs to no project, so there is no folder to work on it in.' : `Its project "${item.project}" has no folder in the projects folder (any more).`);
  // The To Do tickets that would be taken if they had a folder, in all projects.
  const stranded = () => db.listItems({ status: 'To Do' }).filter((item) => ready(item) && !runnable(item));
  const strandedView = () => stranded().map((item) => ({ id: item.id, title: item.title, project: item.project, reason: `${noFolder(item)} ${item.project === '' ? 'Open it and choose its project.' : 'Put the folder back, or open the ticket and choose another project.'}` }));
  // The tickets a harness container is at work on right now (or is being started for).
  const busy = () => new Set([...db.openRuns().map((run) => run.item_id), ...slots().filter(active).map((slot) => slot.ticket).filter(Boolean)]);
  /**
   * The work that could be started now, across all projects, in the order it
   * should be: first the tickets the harness is in the middle of (their next
   * step), then the most urgent To Do tickets that have a folder, as many as
   * there is room for. Tickets a container is working on are left out.
   */
  function queue() {
    const taken = busy();
    const runs = db.openRuns();
    const underWay = workers();
    const todo = db.listItems({ status: 'To Do', byPriority: true }).filter((item) => ready(item) && runnable(item));
    // A To Do ticket whose container is starting has not been claimed yet, but its place is taken.
    const room = maxParallel() - underWay.length - todo.filter((item) => taken.has(item.id)).length;
    // Of a ticket under way: every step of the stage it is on that has not reported and has no container yet.
    // Steps that run side by side are so many pieces of work, each for a container of its own.
    const steps = underWay.flatMap((item) => {
      const mine = runs.filter((run) => run.item_id === item.id);
      const stage = stageSteps(item);
      // A container that is up for the ticket without a recorded run, or a run of a stage the ticket has left
      // that is still ending: the ticket is left alone until that is over.
      if ((taken.has(item.id) && mine.length === 0) || mine.some((run) => !stage.includes(run.step))) return [];
      return stage.filter((step) => item.stage_done[step] === undefined && !mine.some((run) => run.step === step)).map((step) => ({ item, step }));
    });
    return [...steps, ...todo.filter((item) => !taken.has(item.id)).slice(0, Math.max(0, room)).map((item) => ({ item, step: null }))];
  }
  /** The steps of the stage a ticket under way is on. Past the last step only the hand-over is left, which counts as one. */
  function stageSteps(item) {
    const { steps } = loadPipeline(db, item.project);
    const current = item.pipeline_step ?? 0;
    return stagesOf(steps)[stageOf(steps, current)]?.steps ?? [current];
  }
  // What a piece of work is called in `launched`. `step` is null for a ticket that has not been taken yet.
  const unit = (item, step) => `${item.id}:${step ?? ''}`;
  // Identifies a piece of work. If a harness run ends cleanly and this has not
  // changed, that run achieved nothing and must not be repeated blindly.
  // The newest comment is part of it, so that a ticket whose question the human has answered counts as new work.
  const workKey = (item, step = null) => (item.status === 'In Progress' ? `${item.id}:${step ?? item.pipeline_step ?? 0}:${item.pipeline_returns}:${db.lastCommentId(item.id)}` : `todo:${item.id}:${item.updated_at}`);
  // The slots a new container can be started in: nothing is running there, and what ran there has been recorded.
  function freeSlots({ manual = false } = {}) {
    const recording = new Set([...db.openRuns().map((run) => run.slot), ...db.runningPlans().map((plan) => plan.slot)]);
    return slots().filter((slot) => !active(slot) && !recording.has(slot.slot) && (manual || now() - (lastStart.get(slot.slot) ?? -Infinity) >= AUTO_START_GAP_MS));
  }
  /**
   * Which piece of work to start in which slot: the work at the front of the queue,
   * for as many containers as may still be started, each in a slot that is
   * free. An automatic start leaves a slot alone for a few seconds after the
   * last start in it.
   */
  function assignments({ manual = false } = {}) {
    const free = freeSlots({ manual });
    const capacity = Math.max(0, maxParallel() - slots().filter(active).length);
    return queue()
      .slice(0, Math.min(capacity, free.length))
      .map((work, index) => ({ ...work, slot: free[index].slot }));
  }

  function loadConfig() {
    try {
      const stored = JSON.parse(db.getSetting('harness_config') ?? '{}');
      return { ...HARNESS_DEFAULTS, llm_url: defaultLlmUrl, ...stored, variables: { ...stored.variables } };
    } catch {
      return { ...HARNESS_DEFAULTS, llm_url: defaultLlmUrl, variables: {} };
    }
  }

  /** The settings that apply to tickets of `project`: the shared ones, with what the project sets differently on top. */
  function configFor(project) {
    const config = loadConfig();
    const own = loadProjectSettings(db, project);
    for (const name of PROJECT_FIELDS) if (own[name] !== null) config[name] = own[name];
    return config;
  }
  /** The shared values of the settings a project can override, for the settings dialog. */
  function sharedProjectSettings() {
    const config = loadConfig();
    return Object.fromEntries(PROJECT_FIELDS.map((name) => [name, config[name]]));
  }

  /**
   * Detects the local LLM server from the settings: is it up, what kind is it,
   * which model will be used. The result is reused for a few seconds unless
   * `force` is set. `llm.problem` says why it cannot be used, if so.
   */
  async function checkLlm({ force = false } = {}) {
    const { llm_url: url, llm_model: wanted } = loadConfig();
    if (!url) {
      llm = null;
      return;
    }
    if (!force && llm?.url === url && llm.wanted === wanted && now() - llmCheckedAt < LLM_CHECK_MS) return;
    const found = await detect(fromContainer(url));
    llmCheckedAt = now();
    let problem = null;
    if (!found.ok) problem = `The local LLM server at ${url} does not answer (${found.error}). Start it, or change the address in Settings.`;
    else if (found.models.length === 0) problem = `The local LLM server at ${url} is running but offers no model.`;
    else if (wanted && !found.models.includes(wanted)) problem = `The local LLM server at ${url} does not offer the model "${wanted}". Choose another one in Settings.`;
    const model = problem ? null : wanted || found.models[0];
    // vision: whether the server says the chosen model accepts images.
    llm = { url, wanted, ok: found.ok, kind: found.kind, models: found.models, model, vision: Boolean(model) && (found.vision ?? []).includes(model), problem };
  }

  // The project the board shows and new tickets go to: a repository name, or '' for none.
  const currentProject = () => loadConfig().repo;
  // Tickets are waiting, but none of them has a folder to be worked on in.
  function homeless() {
    const left = stranded();
    if (left.length === 0 || waiting() > 0 || workers().length > 0) return null;
    if (left.every((item) => item.project === '')) return 'The tickets in To Do do not belong to a project, so there is no folder to work on them in. Open each one and choose its project.';
    const names = left.map((item) => `#${item.id} (${item.project === '' ? 'no project' : `project "${item.project}"`})`).join(', ');
    return `The tickets in To Do cannot be worked on, because there is no folder for them in the projects folder (any more): ${names}. Put the folder back, or open each ticket and choose its project.`;
  }
  // What keeps a free harness from being started: a start the launcher refused,
  // a run that got nowhere, tickets without a project, or a local LLM server
  // that cannot be used right now.
  const missing = () => refusal ?? stalled ?? homeless() ?? llm?.problem ?? null;
  /**
   * The step of a ticket failed because the model provider had trouble, and
   * the time to try again has not come. Provider trouble is everybody's, so
   * nothing is started meanwhile, for any ticket.
   */
  function cooling() {
    const until = db.listItems({ status: 'In Progress' }).map((item) => item.retry_at).filter((at) => at && Date.parse(at) > now()).sort().at(-1);
    return until ? `The model provider had trouble, so the harness is waiting before it tries again, until ${until.slice(11, 16)} UTC. Press Start to try at once.` : null;
  }
  // What makes the harness wait although nothing is wrong with the setup. Both pass by themselves.
  const pause = () => dayBudget() ?? cooling();

  /** Why nothing more may be started today, if the budget for 24 hours is used up; else null. */
  function dayBudget() {
    const config = loadConfig();
    if (!(config.budget_day_usd > 0) && !(config.budget_day_tokens > 0)) return null;
    const over = overBudget(db.spendSince(new Date(now() - DAY_MS).toISOString()), config.budget_day_usd, config.budget_day_tokens);
    return over ? `The budget for 24 hours is used up: the harness runs of the last 24 hours used ${over}. Work goes on by itself as those runs get older than 24 hours; to go on now, raise the budget in Settings.` : null;
  }

  /**
   * After a run of an item has ended: if the item has used up its budget, it
   * is put on hold. The budget is for the work since the item was taken, and
   * every Resume by the human allows the same amount once more.
   */
  function checkTicketBudget(itemId) {
    const item = db.getItem(itemId);
    if (!item || item.status !== 'In Progress' || item.hold_reason) return;
    const config = loadConfig();
    const times = 1 + item.budget_grants;
    const over = overBudget(db.itemSpend(itemId).round, config.budget_ticket_usd * times, config.budget_ticket_tokens * times);
    if (!over) return;
    const held = db.holdItem(itemId, 'budget', `Its budget is used up: ${over}.`, {
      comment: `**On hold: the budget of this ticket is used up** (${over} since it was taken).\n\nThe harness has set the ticket aside and goes on with other tickets. Press **Resume** in the ticket to let it have the same budget once more, or move the ticket yourself. The budget per ticket is set in the harness settings.`,
    });
    if (held) notify('hold', item, `Ticket #${item.id} is on hold. Its budget is used up: ${over}.`);
  }

  /**
   * Tells the human, through the address in the settings, that something
   * needs them. `event` is one of NOTIFY_EVENTS. Never throws and is not
   * waited for: a notification that cannot be sent must not hold up work.
   */
  function notify(event, item, message) {
    const config = loadConfig();
    if (!config.notify_url || !config.notify_events.includes(event)) return Promise.resolve(false);
    const ticket = item ? { id: item.id, title: item.title, project: item.project } : null;
    // `text` is what chat services read from such a message; the other fields are for anything that wants to tell events apart.
    const payload = { event, title: 'BotTheBuilder', message, text: `BotTheBuilder: ${message}`, ticket };
    return Promise.resolve()
      .then(() => notifier(config.notify_url, payload))
      .then(() => {
        notifyError = null;
        return true;
      })
      .catch((err) => {
        notifyError = `The last notification could not be sent: ${err.cause?.code ?? err.message}`;
        return false;
      });
  }

  /** Sends a notification now, whatever events are switched on, and says whether it arrived. */
  async function testNotification() {
    const config = loadConfig();
    if (!config.notify_url) throw new HttpError(409, 'No notification address is set. Enter one in the settings and save first.');
    try {
      await notifier(config.notify_url, { event: 'test', title: 'BotTheBuilder', message: 'This is a test. Notifications from your board arrive here.', text: 'BotTheBuilder: This is a test. Notifications from your board arrive here.', ticket: null });
      notifyError = null;
    } catch (err) {
      throw new HttpError(502, `The notification could not be sent: ${err.cause?.code ?? err.message}`);
    }
    return { sent: true };
  }

  /**
   * After a run has ended and been recorded: decides what its failure means.
   * A failure that may pass (the model provider had trouble) is tried again
   * after a pause, a limited number of times. Any other failure of a ticket
   * the harness holds, and a run that ended cleanly without moving its ticket
   * on, sets that ticket aside (on hold) so that the others can go on. What
   * cannot be pinned on a ticket (a configuration problem, a stop by the
   * human, a container that did not come up) holds everything, as `held`.
   */
  function settle(run, slot, outcome) {
    const item = db.getItem(run.item_id);
    const mine = item && item.status === 'In Progress' && item.claimed_by === last.agent && !item.hold_reason;
    // A harness that could not reach the board gives up, after minutes of trying, in the way that says "this may
    // pass". If it had not taken its ticket yet, there is nothing to retry or to put on hold: the ticket is still
    // in To Do and is started like any other, and the container that gave up needs nobody's attention. (Its own
    // minutes of waiting are the pause between two tries.)
    if (!mine && item?.status === 'To Do' && slot?.state === 'exited' && slot.exit_code === TRANSIENT_EXIT) {
      acknowledged.set(slot.slot, signature(slot));
      // Starting it once more is not "the same work again without progress": the first try never reached the board.
      forget(item.id);
      return;
    }
    if (!mine || slot?.state !== 'exited' || slot.exit_code === CONFIG_EXIT) return;
    const { steps } = loadPipeline(db, item.project);
    const step = `step ${run.step + 1}${steps[run.step] ? ` (${steps[run.step].name})` : ''}`;
    let done = false;
    if (outcome === 'failed' && slot.exit_code === TRANSIENT_EXIT && item.retries < loadConfig().retry_limit) {
      done = db.scheduleRetry(item.id, new Date(now() + RETRY_DELAYS_MS[Math.min(item.retries, RETRY_DELAYS_MS.length - 1)]).toISOString());
    } else if (outcome === 'failed' || outcome === 'no_progress') {
      let reason = `Its ${step} failed. The last comment on the ticket says why.`;
      if (outcome === 'no_progress') reason = `The harness run for its ${step} ended without making progress. The log of that run may say why.`;
      else if (slot.exit_code === TRANSIENT_EXIT) reason = `Its ${step} was tried ${item.retries + 1} times and kept failing for a reason that usually passes: the model provider had trouble, or the board did not answer. The log of the last run says which.`;
      done = db.holdItem(item.id, outcome === 'failed' ? 'failed' : 'stalled', reason);
      if (done) notify('hold', item, `Ticket #${item.id} is on hold. ${reason}`);
    }
    // The run is dealt with: its container needs nobody's attention, and its slot can be used again.
    if (done && failed(slot)) acknowledged.set(slot.slot, signature(slot));
  }

  /** The budgets and what has been used of the daily one, for display. */
  function budgetView() {
    const config = loadConfig();
    const { runs, ...spent } = db.spendSince(new Date(now() - DAY_MS).toISOString());
    return { ticket_usd: config.budget_ticket_usd, ticket_tokens: config.budget_ticket_tokens, day_usd: config.budget_day_usd, day_tokens: config.budget_day_tokens, day_spent: spent };
  }

  /** A ticket the harness is in the middle of, with its pipeline step, for display. */
  function workerView(item) {
    const { steps } = loadPipeline(db, item.project);
    const step = item.pipeline_step ?? 0;
    const run = db.openRuns().find((entry) => entry.item_id === item.id);
    // slot: the harness container that is at work on it right now, or null between two steps.
    // beside: the steps that run side by side with it, when the ticket is on several at once; reported: those of them that are done.
    const stage = stageSteps(item);
    return { id: item.id, title: item.title, project: item.project, step, steps: steps.length, step_name: steps[step]?.name ?? null, returns: item.pipeline_returns, slot: run ? run.slot : null, ...(stage.length > 1 ? { beside: stage, reported: stage.filter((index) => item.stage_done[index] !== undefined) } : {}) };
  }
  // The steps of the project the board shows, which is whose cards carry the step badge.
  const pipelineView = () => loadPipeline(db, currentProject()).steps.map((step) => ({ name: step.name, kind: step.kind, ...(step.parallel ? { parallel: true } : {}) }));
  // The local LLM as the outside world may see it.
  const llmView = () => (llm ? { url: llm.url, ok: llm.ok, kind: llm.kind, model: llm.model, models: llm.models, vision: llm.vision, error: llm.problem } : null);

  function view() {
    if (!launcher) return { configured: false, state: 'not_configured', auto_start: autoStart(), held: false, todo: waiting(), pipeline: pipelineView(), questions: questions(), holds: holds(), no_folder: [] };
    // What is said about "the" harness is said about one of its containers; the launcher's list is not passed on.
    const { slots: all, max_slots: maxSlots, ...shared } = last;
    const { slot: shown, ticket, ...state } = focus() ?? {};
    const idle = reachable() && !slots().some(active) && !held();
    const blocked = idle ? missing() : null;
    // Waiting for something that passes by itself: the daily budget, or the pause before a retry.
    const paused = idle && !blocked ? pause() : null;
    const working = workers().map(workerView);
    return {
      configured: true,
      auto_start: autoStart(),
      held: held(),
      todo: waiting(),
      ...shared,
      ...state,
      ...(blocked ? { state: 'needs_config', detail: blocked } : {}),
      ...(paused ? { state: 'waiting', detail: paused } : {}),
      // Why everything is held, when it is not one container's failure: run after run has failed.
      held_reason: breaker(),
      project: currentProject(),
      llm: llmView(),
      max_parallel: loadConfig().max_parallel,
      // The ticket the harness is on. With several at a time: the one a container is running for, and all of them under `workers`.
      working: working.find((entry) => entry.slot !== null) ?? working[0] ?? null,
      workers: working,
      pipeline: pipelineView(),
      questions: questions(),
      holds: holds(),
      // The To Do tickets the harness leaves alone because they say too little (only with the setting require_ready).
      unready: db
        .listItems({ status: 'To Do' })
        .filter(thin)
        .map((item) => ({ id: item.id, title: item.title, project: item.project })),
      // The To Do tickets the harness leaves alone because there is no folder to work on them in, each with the reason.
      no_folder: strandedView(),
      // The goals that are waiting to be, or are being, broken down into tickets.
      planning: db
        .listPlans()
        .filter((plan) => ['pending', 'running'].includes(plan.status))
        .map((plan) => ({ id: plan.id, project: plan.project, status: plan.status })),
      // The tickets that wait for the human's review, in all projects.
      reviews: db.listItems({ status: 'Review' }).map((item) => ({ id: item.id, title: item.title, project: item.project })),
      // The tickets whose step failed in a passing way and is tried again by itself, with when.
      retrying: db
        .listItems({ status: 'In Progress' })
        .filter((item) => item.retry_at && Date.parse(item.retry_at) > now() && !item.hold_reason)
        .map((item) => ({ id: item.id, title: item.title, project: item.project, retry_at: item.retry_at, retries: item.retries })),
      budget: budgetView(),
      notify_error: notifyError,
    };
  }

  function assertConfigured() {
    if (!launcher) throw new HttpError(409, 'The harness is not available: this server runs without a launcher (LAUNCHER_URL is not set). Start BotTheBuilder with docker compose to use it.');
  }

  async function refresh() {
    try {
      last = await launcher.status();
    } catch (err) {
      last = { state: 'unreachable', detail: `The harness launcher did not answer: ${err.message}` };
    }
    // A slot that no longer shows a failed run has nothing left to acknowledge.
    for (const slot of slots()) if (!failed(slot)) acknowledged.delete(slot.slot);
    if (reachable() && !primed) {
      primed = true;
      settled();
    }
  }

  /** Asks the launcher which project folders there are. If it cannot say, what was heard before stands. */
  async function checkFolders() {
    if (!reachable()) return;
    try {
      const { repos } = await launcher.repos();
      if (Array.isArray(repos)) folders = repos;
    } catch {
      // The next tick asks again.
    }
  }

  /**
   * A ticket the harness is in the middle of whose folder is gone cannot go
   * on, and would keep its place among the tickets under way for ever. It is
   * put on hold, with the reason, so that the others go on; the human
   * resumes it when the folder is back.
   */
  function holdStranded() {
    const atWork = busy();
    for (const item of workers()) {
      if (runnable(item) || atWork.has(item.id)) continue;
      const reason = `${noFolder(item)} ${item.project === '' ? 'Choose a project for it' : 'Put the folder back'}, then press Resume.`;
      if (db.holdItem(item.id, 'folder', reason)) notify('hold', item, `Ticket #${item.id} is on hold. ${reason}`);
    }
  }

  /**
   * Once, after this process has started: a harness container that failed
   * before the restart is no reason to hold everything if its failure was
   * dealt with back then, which the records show: the run it did is recorded
   * as failed with the same exit code, and its ticket is not waiting to be
   * continued (it is on hold, has a retry scheduled, or has left the harness).
   * Anything else is held as usual: a container without such a record, one
   * that was stopped or killed, and a configuration problem.
   */
  function settled() {
    for (const slot of slots()) {
      if (!failed(slot) || slot.stopped || ![1, TRANSIENT_EXIT].includes(slot.exit_code)) continue;
      const run = db.lastRunInSlot(slot.slot);
      if (!run || run.ended_at === null || run.outcome !== 'failed' || run.exit_code !== slot.exit_code) continue;
      const item = db.getItem(run.item_id);
      const waiting = item && item.status === 'In Progress' && item.claimed_by === last.agent && !item.hold_reason && item.retries === 0;
      if (!waiting) acknowledged.set(slot.slot, signature(slot));
    }
  }

  /** Notes that a harness container was started for `item` in `slot`, for step `at` (null: the step the ticket is on, or starts at): one row per run, completed by recordRuns. */
  function openRun(item, slot, at = null) {
    const { steps } = loadPipeline(db, item.project);
    const underWay = item.status === 'In Progress';
    const step = at ?? (underWay ? (item.pipeline_step ?? 0) : startStep(steps, item.resume_step));
    if (db.openRuns().some((run) => run.item_id === item.id && run.step === step)) return; // a container that is running already has its row
    db.startRun({
      item_id: item.id,
      project: item.project,
      step,
      step_name: steps[step]?.name ?? '',
      step_kind: steps[step]?.kind ?? '',
      returns: underWay ? item.pipeline_returns : 0,
      // Who does this run: the harness's agent name, with which coding tool, and the model it is given.
      // The item may name its own tool and model (a replay does), else the step may; a test step uses neither.
      agent: last.agent ?? '',
      tool: CHECK_KINDS.includes(steps[step]?.kind) ? '' : item.run_tool || steps[step]?.tool || configFor(item.project).tool,
      model: CHECK_KINDS.includes(steps[step]?.kind) ? '' : item.run_model || steps[step]?.model || (llm?.model ?? configFor(item.project).model),
      slot,
      started_at: new Date(now()).toISOString(),
    });
  }

  /**
   * How the run that just ended in `slot` turned out. A stop or an error says
   * so itself. Otherwise it is what the agent reported during the run (noted
   * by the step, question and review routes); only if it reported nothing is
   * the run judged by where its ticket stands now.
   */
  function runOutcome(run, item, slot) {
    if (slot?.state !== 'exited') return 'failed'; // the container never came up
    if (slot.stopped) return 'stopped';
    if (slot.exit_code !== 0) return 'failed';
    if (run.outcome) return run.outcome;
    if (!item || item.status !== 'In Progress') return item?.status === 'Review' ? 'done' : 'gone';
    if (item.question_at) return 'question';
    // One of several steps side by side: it has reported, and the ticket waits for the others.
    if (item.stage_done[run.step] !== undefined) return item.stage_done[run.step] === 'send_back' ? 'sent_back' : 'done';
    if (item.pipeline_returns > run.returns) return 'sent_back';
    if ((item.pipeline_step ?? 0) > run.step) return 'done';
    return 'no_progress';
  }

  /**
   * For every run whose container has ended: stores how it ended and what it
   * printed. This has to happen before the next container is started in that
   * slot, because starting one removes the previous container and its output.
   */
  async function recordRuns() {
    if (!reachable()) return;
    for (const run of db.openRuns()) {
      const slot = slots().find((entry) => entry.slot === run.slot);
      if (slot && !['exited', 'idle'].includes(slot.state)) continue; // still at work
      let log = slot?.detail ? `The harness could not be started: ${slot.detail}` : null;
      if (slot?.state === 'exited') {
        try {
          log = (await launcher.logs(RUN_LOG_LINES, slot.slot)).slice(-RUN_LOG_CHARS);
        } catch {
          // The run is recorded without its output.
        }
      }
      const finished = Date.parse(slot?.finished_at ?? '');
      const ended = Number.isNaN(finished) || finished < Date.parse(run.started_at) ? now() : finished;
      const outcome = runOutcome(run, db.getItem(run.item_id), slot);
      db.finishRun(run.id, {
        ended_at: new Date(ended).toISOString(),
        exit_code: slot?.state === 'exited' ? slot.exit_code : null,
        outcome,
        log,
      });
      settle(run, slot, outcome);
      checkTicketBudget(run.item_id);
    }
  }

  /**
   * The time limit of a step is kept by harness.py, inside the container. If
   * that script itself hangs (or the container does before the script gets
   * anywhere), nothing in there ends it: the slot would stay "running" and
   * the ticket In Progress for ever, with no word to the human. So a
   * container that has been up far longer than a step can take (see
   * WATCHDOG_LIMITS) is dealt with from outside: its ticket is put on hold
   * with the reason, and the container is stopped.
   *
   * The launcher can only stop all containers at once. So the stop waits
   * until every container that is up is one that hangs; until then the hung
   * one keeps its slot, and its ticket is on hold already.
   */
  async function watchdog() {
    if (!reachable()) return;
    const minutes = loadConfig().timeout_minutes;
    const allowed = minutes * 60_000 * WATCHDOG_LIMITS + WATCHDOG_GRACE_MS;
    const waited = Math.round(allowed / 60_000);
    const hangs = (work) => {
      const slot = slots().find((entry) => entry.slot === work.slot);
      return Boolean(slot) && active(slot) && now() - Date.parse(work.started_at) > allowed;
    };
    const runs = db.openRuns().filter(hangs);
    const plans = db.runningPlans().filter(hangs);
    if (runs.length + plans.length === 0) return;
    const hung = new Set([...runs, ...plans].map((work) => work.slot));
    for (const run of runs) {
      const item = db.getItem(run.item_id);
      const step = `step ${run.step + 1}${run.step_name ? ` (${run.step_name})` : ''}`;
      const reason = `The harness container for its ${step} was still running after ${waited} minutes, although a step has ${minutes}: it hung.`;
      const comment =
        `**On hold: the harness container for ${step} did not come to an end**\n\n` +
        `It was still running after ${waited} minutes. The time limit of a step is ${minutes} minutes (in the harness settings), and no working step takes ${WATCHDOG_LIMITS} times that. ` +
        'The container was stopped. ' +
        'The log of the run, under Runs, may show where it hung. Press **Resume** in the ticket to have the step run again.';
      // Only a ticket that is In Progress can be put on hold; one whose container never took it stays in To Do (see below).
      if (item && db.holdItem(item.id, 'timeout', reason, { comment })) notify('hold', item, `Ticket #${item.id} is on hold. ${reason}`);
    }
    // Only the containers that hang are stopped: what the others are working on goes on.
    try {
      for (const slot of hung) last = await launcher.stop(slot);
    } catch {
      return; // the next tick tries again
    }
    for (const plan of plans) db.finishPlan(plan.id, { error: `The planning run was still going after ${waited} minutes, although the time limit is ${minutes} minutes: it hung, and was stopped. Press "Try Again" to have the tickets written again.` });
    await recordRuns(); // as stopped, with what the containers printed
    // These containers were stopped by the harness itself, for a reason that has been dealt with: they hold up nothing.
    for (const slot of slots()) if (hung.has(slot.slot) && failed(slot)) acknowledged.set(slot.slot, signature(slot));
    // A container that hung before it had taken its ticket leaves that ticket in To Do. Starting another one for
    // it would most likely hang in the same place, so that is for the human to decide.
    const untaken = runs.map((run) => db.getItem(run.item_id)).find((item) => item?.status === 'To Do');
    if (untaken) stalled = `The harness container for ticket #${untaken.id} was still running after ${waited} minutes without having taken the ticket, and was stopped. Check the Log, then press Start to try again.`;
  }

  /**
   * Starts a harness container for one ticket, in that ticket's project folder, in the slot given. `step` names the
   * step it is to do where the ticket is on several at once (HARNESS_STEP); otherwise the harness finds it itself.
   */
  async function launch(item, slot, step = null) {
    const config = configFor(item.project);
    lastStart.set(slot, now());
    acknowledged.delete(slot);
    try {
      const beside = step !== null && stageSteps(item).length > 1;
      const env = { ...harnessEnv(config), ...llmEnv(llm, fromContainer(config.llm_url), config.variables), ...imageEnv(config.images, llm), HARNESS_TICKET: String(item.id), ...(beside ? { HARNESS_STEP: String(step) } : {}) };
      // With the setting on, the container gets its project's download cache, so that tests need not fetch every package again.
      last = await launcher.start({ agentToken: token, repo: item.project || undefined, env, slot, ...(config.dep_cache ? { cache: true } : {}) });
      refusal = null;
      openRun(item, slot, step);
    } catch (err) {
      if (!err.refused) {
        last = { state: 'unreachable', detail: `The harness launcher did not answer: ${err.message}` };
        return;
      }
      // If the ticket's folder went away between the look at the folders and this start, that is why: the ticket
      // is left out from now on, and nothing is held up for the others.
      await checkFolders();
      if (runnable(item)) refusal = err.message;
      else launched.delete(unit(item, step)); // nothing was started for it: when its folder is back, taking it is not "the same work again"
    }
  }

  /**
   * Starts a harness container that writes the tickets for a plan: it reads
   * the plan's project and hands in a proposal (see HARNESS_PLAN in
   * harness.py). A start the launcher refuses fails the plan, with the reason.
   */
  async function launchPlan(plan, slot) {
    const config = configFor(plan.project);
    lastStart.set(slot, now());
    acknowledged.delete(slot);
    try {
      const env = { ...harnessEnv(config), ...llmEnv(llm, fromContainer(config.llm_url), config.variables), HARNESS_PLAN: String(plan.id) };
      last = await launcher.start({ agentToken: token, repo: plan.project || undefined, env, slot });
      db.startPlan(plan.id, slot, new Date(now()).toISOString());
    } catch (err) {
      if (!err.refused) {
        last = { state: 'unreachable', detail: `The harness launcher did not answer: ${err.message}` };
        return;
      }
      db.startPlan(plan.id, slot, new Date(now()).toISOString());
      db.finishPlan(plan.id, { error: `The planning run could not be started: ${err.message}` });
    }
  }

  /**
   * A plan whose container has ended without handing in a proposal has
   * failed. (A container that hands one in ends the plan itself, through the
   * agent API.) A planning run is never a reason to hold the harness, unless
   * it ended on a configuration problem.
   */
  async function recordPlans() {
    if (!reachable()) return;
    for (const plan of db.runningPlans()) {
      const slot = slots().find((entry) => entry.slot === plan.slot);
      if (slot && active(slot)) continue;
      let why = `The planning run could not be started${slot?.detail ? `: ${slot.detail}` : '.'}`;
      if (slot?.state === 'exited') {
        why = `The planning run ended without a result (exit code ${slot.exit_code}).`;
        try {
          const tail = (await launcher.logs(40, slot.slot)).trim().split('\n').slice(-10).join('\n');
          if (tail) why += `\n\nThe last it printed:\n${tail}`;
        } catch {
          // The reason has to do without the output.
        }
      }
      db.finishPlan(plan.id, { error: why.slice(0, 6000) });
      if (slot && failed(slot) && slot.exit_code !== CONFIG_EXIT) acknowledged.set(slot.slot, signature(slot));
    }
  }

  /** Starts the harness for each of `planned` ({ item, step, slot }), until the launcher refuses or cannot be reached. */
  async function launchAll(planned, { remember }) {
    for (const { item, step, slot } of planned) {
      if (remember) launched.set(unit(item, step), { key: workKey(item, step), slot });
      await launch(item, slot, step);
      if (refusal || !reachable()) break;
    }
  }

  /**
   * The regular look at the harness. If the last one is still under way (the launcher or GitHub is slow), or a
   * Start or Stop is, this one is left out instead of queueing up behind it: the next is due in a moment anyway.
   */
  async function tick() {
    if (!launcher || inFlight > 0) return view();
    return inTurn(tickNow);
  }

  async function tickNow() {
    await refresh();
    await checkFolders();
    await recordRuns();
    holdStranded();
    await watchdog();
    await recordPlans();
    await syncPulls();
    await checkLlm();
    // A goal the human wants broken down into tickets comes first: they asked for it and are waiting. It takes a
    // container like a ticket does, and is started whether or not auto-start is on.
    const plan = db.nextPlan();
    if (plan && reachable() && !held() && !dayBudget() && maxParallel() > slots().filter(active).length && freeSlots()[0]) {
      await checkLlm({ force: true });
      if (!llm?.problem) await launchPlan(plan, freeSlots()[0].slot);
    }
    // Work to do: tickets in To Do (of any project), or the next pipeline step of a ticket the harness is on.
    // The human is told once when the harness holds everything for a reason other than their own Stop.
    const stuck = held() && !slots().some((slot) => holding(slot) && slot.stopped);
    if (stuck && !saidStopped) {
      const culprit = slots().find(holding);
      notify('stopped', null, breaker() ?? `The harness stopped with an error (exit code ${culprit?.exit_code}) and will not start again by itself. Check the board, then press Start.`);
    }
    saidStopped = stuck;
    const planned = reachable() && !held() && !missing() && !pause() && autoStart() ? assignments() : [];
    if (planned.length === 0) return view();
    for (const { item, step } of planned) {
      const before = launched.get(unit(item, step));
      const then = before?.key === workKey(item, step) ? slots().find((slot) => slot.slot === before.slot) : null;
      if (then && (then.state === 'exited' || then.detail)) {
        // The previous start was for exactly this work and nothing advanced:
        // either the run ended without an error but did nothing, or the
        // container could not be started at all. Repeating it would loop.
        stalled =
          then.state === 'exited'
            ? 'The last harness run ended without making progress on its ticket. Check the Log, then press Start to try again.'
            : `The harness could not be started: ${then.detail} Fix the cause, then press Start.`;
        return view();
      }
    }
    // About to spend a model run on it: make sure the local LLM is really there right now.
    await checkLlm({ force: true });
    if (!missing()) await launchAll(assignments(), { remember: true });
    return view();
  }

  async function start() {
    assertConfigured();
    return inTurn(startNow);
  }

  async function startNow() {
    refusal = null;
    stalled = null;
    launched.clear();
    await refresh();
    await checkFolders();
    await recordRuns();
    holdStranded();
    if (reachable()) {
      await checkLlm({ force: true });
      if (llm?.problem) throw new HttpError(409, llm.problem);
      const atWork = slots().some(active);
      if (!atWork && !held() && missing()) throw new HttpError(409, missing());
      // The budget for 24 hours is a limit the human set; Start does not go past it.
      const spent = dayBudget();
      if (spent) throw new HttpError(409, spent);
      if (!atWork && queue().length === 0) {
        const set = holds().length;
        const aside = set ? ` ${set === 1 ? 'One ticket is' : `${set} tickets are`} on hold: open ${set === 1 ? 'it' : 'each'} and press Resume to have the harness go on with it.` : '';
        throw new HttpError(409, `There is no ticket to work on: nothing is in To Do, and no ticket is part-way through the pipeline.${aside}`);
      }
      // Pressing Start is the human's answer to every harness that stopped: they are no reason to hold back any more.
      // The same goes for a row of failed runs, and for the pause before a retry.
      for (const slot of slots()) if (failed(slot)) acknowledged.set(slot.slot, signature(slot));
      breakerSeen = db.lastEndedRuns(1)[0]?.id ?? 0;
      db.clearRetryTimes();
      // Harness containers that are running are left alone; this starts what there is room for beside them.
      await launchAll(assignments({ manual: true }), { remember: false });
    }
    if (last.state === 'unreachable') throw new HttpError(502, last.detail);
    if (refusal) throw new HttpError(409, refusal);
    return view();
  }

  async function stop() {
    assertConfigured();
    return inTurn(async () => {
      try {
        last = await launcher.stop();
      } catch (err) {
        throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
      }
      await recordRuns();
      return view();
    });
  }

  /** What a harness container printed: the one in `slot`, or the one the status line is about. */
  async function logs(tail, slot = focus()?.slot ?? 0) {
    assertConfigured();
    try {
      return await launcher.logs(tail, slot);
    } catch (err) {
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  function setAutoStart(enabled) {
    if (typeof enabled !== 'boolean') throw new HttpError(422, 'enabled is required and must be true or false');
    db.setSetting('harness_auto_start', enabled ? '1' : '0');
    return view();
  }

  async function available() {
    try {
      return await launcher.repos();
    } catch (err) {
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  /** The settings as shown to the human. Secret values are never included, only that they are set. */
  async function getConfig() {
    assertConfigured();
    const config = loadConfig();
    const { repos, projects_dir, default_repo } = await available();
    if (!reachable()) await refresh(); // the launcher says how many harness containers it can run
    await checkLlm({ force: true });
    return {
      repo: config.repo,
      llm_url: config.llm_url,
      llm_model: config.llm_model,
      llm: llmView(),
      model: config.model,
      tool: config.tool,
      base_branch: config.base_branch,
      read_files: config.read_files,
      aider_args: config.aider_args,
      timeout_minutes: config.timeout_minutes,
      max_parallel: config.max_parallel,
      max_parallel_limit: last.max_slots ?? 1, // how many harness containers the launcher runs at most
      budget_ticket_usd: config.budget_ticket_usd,
      budget_ticket_tokens: config.budget_ticket_tokens,
      budget_day_usd: config.budget_day_usd,
      budget_day_tokens: config.budget_day_tokens,
      delivery: config.delivery,
      // The token is a credential: only whether one is stored is told.
      github_token_set: Boolean(config.github_token),
      pr_ci_reject: config.pr_ci_reject,
      dep_cache: config.dep_cache,
      history_chars: config.history_chars,
      diff_chars: config.diff_chars,
      diff_parts: config.diff_parts,
      require_ready: config.require_ready,
      retry_limit: config.retry_limit,
      // The address itself is a credential (whoever has it can post there): only whether one is set is told.
      notify_url_set: Boolean(config.notify_url),
      notify_events: config.notify_events,
      merge_on_done: config.merge_on_done,
      images: config.images,
      variables: Object.keys(config.variables)
        .sort()
        .map((name) => (SECRET_NAME.test(name) ? { name, secret: true, value: null } : { name, secret: false, value: config.variables[name] })),
      repos,
      projects_dir,
      default_repo,
      env_names: last.env_names ?? [], // names the host's .env already provides
    };
  }

  /** Every project there is: the repository folders, plus names that tickets still carry although the folder is gone. */
  async function projects() {
    let folders = [];
    let dir = null;
    if (launcher) {
      try {
        ({ repos: folders, projects_dir: dir } = await launcher.repos());
      } catch {
        // Without the launcher the projects known from tickets are still listed.
      }
    }
    const counts = db.projectCounts();
    const suggested = db.suggestionCounts();
    const proposed = db.lessonCounts();
    const names = [...new Set([...folders, ...Object.keys(counts)])].filter((name) => name !== '' || counts['']).sort((a, b) => a.localeCompare(b, 'en'));
    return {
      current: currentProject(),
      projects_dir: dir,
      projects: names.map((name) => ({ name, exists: folders.includes(name), tickets: counts[name]?.total ?? 0, open: counts[name]?.open ?? 0, suggestions: suggested[name] ?? 0, lessons: proposed[name] ?? 0 })),
    };
  }

  /** Throws a 422 unless `name` is '' or a project that exists. */
  async function assertProject(name) {
    if (name === '' || (await projects()).projects.some((project) => project.name === name)) return;
    throw new HttpError(422, `"${name}" is not a project. Projects are the git repositories in the projects folder.`);
  }

  async function setConfig(body) {
    assertConfigured();
    await available(); // 502 if the launcher cannot be reached
    const known = (await projects()).projects.map((project) => project.name);
    if (body.max_parallel !== undefined && !reachable()) await refresh(); // the launcher says how many it can run
    db.setSetting('harness_config', JSON.stringify(mergeHarnessConfig(loadConfig(), body, { repos: known, slots: last.max_slots ?? 1 })));
    refusal = null;
    return getConfig();
  }

  /**
   * Has the launcher create a new git repository in the projects folder and
   * makes it the current project, since that is why the human created it.
   * Returns the settings.
   */
  async function createRepo(body) {
    assertConfigured();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      throw new HttpError(422, 'name is required: 1 to 64 letters, digits, dots, hyphens or underscores, starting with a letter or digit');
    }
    try {
      const made = await launcher.createRepo(name);
      if (Array.isArray(made?.repos)) folders = made.repos; // the new folder is known at once, not at the next tick
    } catch (err) {
      if (err.refused) throw new HttpError(409, err.message);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    db.setSetting('harness_config', JSON.stringify({ ...loadConfig(), repo: name }));
    refusal = null;
    return getConfig();
  }

  // --- GitHub: pull requests, their checks and reviews, and issues --------------

  let pullsCheckedAt = -Infinity;
  // How the work of a project's tickets is delivered: 'merge' or 'pr'.
  const deliveryFor = (project) => configFor(project).delivery;

  function hub() {
    const stored = loadConfig().github_token;
    if (!stored) throw new HttpError(409, 'No GitHub token is stored. Add one in the harness settings (it needs to be allowed to push and to open pull requests).');
    return githubClient({ api: githubApi, token: stored });
  }
  // Something GitHub refused or could not do is passed on in its own words.
  const fromGitHub = (err, what) => (err instanceof HttpError ? err : new HttpError(502, `${what}: ${err.message}`));

  /**
   * Publishes an item's work: has the launcher push the item's branch to the
   * repository's remote on GitHub and opens a pull request for it, or finds
   * the one that is open for that branch already (after a rejection the same
   * pull request simply gets the new commits). Returns the item.
   */
  async function publish(item) {
    assertConfigured();
    const api = hub();
    let pushed;
    try {
      pushed = await launcher.pushTicket({ repo: item.project || undefined, ticket: item.id, base: configFor(item.project).base_branch, token: loadConfig().github_token });
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The branch of ticket #${item.id} could not be pushed to GitHub: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    if (!pushed.pushed) throw new HttpError(409, `Ticket #${item.id} has no branch in the repository, so there is nothing to open a pull request for.`);
    try {
      const head = `${pushed.remote.split('/')[0]}:${pushed.branch}`;
      const open = await api.call('GET', `/repos/${pushed.remote}/pulls?state=open&head=${encodeURIComponent(head)}`);
      const pull = open[0] ?? (await api.call('POST', `/repos/${pushed.remote}/pulls`, { title: item.title, head: pushed.branch, base: pushed.base, body: pullBody(item) }));
      const comment = open[0] ? `Pushed the new commits to pull request #${pull.number}: ${pull.html_url}` : `Opened pull request #${pull.number}: ${pull.html_url}`;
      return db.setPull(item.id, { number: pull.number, url: pull.html_url, repo: pushed.remote, state: 'open', ci: null, note: null, commit: pushed.commit }, { comment });
    } catch (err) {
      throw fromGitHub(err, 'The pull request could not be opened');
    }
  }

  /**
   * After an item was submitted for review: if its project delivers by pull
   * request, publishes it. Not waited for by the caller; a failure is said
   * on the item, where the human finds a button to try again.
   */
  function publishLater(item) {
    if (!launcher || deliveryFor(item.project) !== 'pr') return Promise.resolve(null);
    return publish(item).catch((err) => db.setPull(item.id, { note: err.message }, { comment: `No pull request was opened for this ticket: ${err.message}\n\nPut the cause right and press "Open pull request" in the ticket.` }));
  }

  /** Merges an item's open pull request on GitHub. Throws a 409 with GitHub's reason if it cannot be merged. */
  async function mergePull(item) {
    try {
      await hub().call('PUT', `/repos/${item.pull.repo}/pulls/${item.pull.number}/merge`, { merge_method: 'merge' });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, `Pull request #${item.pull.number} could not be merged on GitHub: ${err.message}`);
    }
    return db.setPull(item.id, { state: 'merged' });
  }

  /**
   * Sends an item in Review back to the agent because of what happened on
   * GitHub; the next round starts at the first code step. The item was in
   * Review when GitHub was asked, which took a while: if the human has moved
   * it since, their move stands. What GitHub said is then added as a comment
   * for whoever works on the item next, unless the item is Done.
   */
  function sendBack(item, text, noted) {
    const { steps } = loadPipeline(db, item.project);
    const code = steps.findIndex((step) => step.kind === 'code');
    // Seen is seen, moved or not: the same review or commit does not send the item back at a later time.
    db.setPull(item.id, noted);
    const moved = db.moveItem(item.id, 'To Do', { actor: 'github', comment: text, resumeStep: code > 0 ? code : null, from: 'Review' });
    if (moved === false && db.getItem(item.id).status !== 'Done') db.addComment(item.id, 'github', text);
  }

  /** Brings one item up to date with its pull request: merged or closed, how the checks stand, and whether changes were requested. */
  async function syncPull(item) {
    const api = hub();
    const { repo, number } = item.pull;
    const pull = await api.call('GET', `/repos/${repo}/pulls/${number}`);
    if (pull.merged) {
      db.setPull(item.id, { state: 'merged', note: null });
      // Only an item that is still in Review is done by this. One the human has moved since GitHub was asked stays
      // where they put it (if that is Done, their own move has said so already).
      if (db.moveItem(item.id, 'Done', { actor: 'BotTheBuilder', from: 'Review' })) {
        db.markMerged(item.id, 'BotTheBuilder', `Pull request #${number} was merged on GitHub, so this ticket is done. Pull \`${pull.base?.ref ?? 'the base branch'}\` to have the work in your folder.`);
      }
      return;
    }
    if (pull.state === 'closed') {
      db.setPull(item.id, { state: 'closed', note: 'The pull request was closed on GitHub without being merged.' }, { comment: `Pull request #${number} was closed on GitHub without being merged. Reject the ticket to have it reworked (a new pull request is opened then), or archive it.` });
      return;
    }
    const commit = pull.head?.sha ?? '';
    const runs = (await api.call('GET', `/repos/${repo}/commits/${commit}/check-runs?per_page=100`)).check_runs ?? [];
    const failing = runs.filter((run) => run.status === 'completed' && ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(run.conclusion));
    let ci = 'passing';
    if (runs.length === 0) ci = 'none';
    else if (failing.length > 0) ci = 'failing';
    else if (runs.some((run) => run.status !== 'completed')) ci = 'pending';
    db.setPull(item.id, { ci, commit, note: failing.length > 0 ? `Failing checks: ${failing.map((run) => run.name).join(', ')}` : null });
    // A reviewer who requests changes on GitHub rejects the ticket: their words become the rejection.
    const reviews = await api.call('GET', `/repos/${repo}/pulls/${number}/reviews?per_page=100`);
    const asked = reviews.filter((review) => review.state === 'CHANGES_REQUESTED' && review.id > (item.pull.review ?? 0)).at(-1);
    if (asked) {
      const lines = (await api.call('GET', `/repos/${repo}/pulls/${number}/comments?per_page=100`)).filter((entry) => entry.pull_request_review_id === asked.id);
      const inline = lines.map((entry) => `- \`${entry.path}${entry.line ? `:${entry.line}` : ''}\`: ${entry.body}`).join('\n');
      const text = [`Changes were requested on GitHub by ${asked.user?.login ?? 'a reviewer'} in pull request #${number} (${item.pull.url}):`, asked.body?.trim() ?? '', inline].filter(Boolean).join('\n\n');
      sendBack(item, text, { review: asked.id });
      return;
    }
    // Failing checks send the ticket back too, if the human wants that, once for each commit.
    if (ci === 'failing' && loadConfig().pr_ci_reject && item.pull.rejected !== commit) {
      const list = failing.map((run) => `- ${run.name}${run.html_url ? ` (${run.html_url})` : ''}${run.output?.summary ? `: ${String(run.output.summary).slice(0, 500)}` : ''}`).join('\n');
      sendBack(item, `The checks of pull request #${number} (${item.pull.url}) failed on GitHub:\n\n${list}\n\nFix the code so that they pass.`, { rejected: commit });
    }
  }

  /** Every minute or so: asks GitHub about the open pull requests of the items in Review. Trouble with one is noted on it and does not stop the others. */
  async function syncPulls({ force = false } = {}) {
    if (!loadConfig().github_token || (!force && now() - pullsCheckedAt < GITHUB_POLL_MS)) return;
    pullsCheckedAt = now();
    for (const item of db.itemsWithOpenPulls().slice(0, 20)) {
      try {
        await syncPull(item);
      } catch (err) {
        db.setPull(item.id, { note: `GitHub could not be asked about the pull request: ${err.message}` });
      }
    }
  }

  /**
   * Creates a Backlog item for every open issue of the project's repository
   * on GitHub that has none yet. Returns { remote, items, skipped }.
   */
  async function importIssues(project) {
    assertConfigured();
    const api = hub();
    let remote;
    try {
      ({ remote } = await launcher.pushTicket({ repo: project }));
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The issues of "${project}" cannot be imported: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    let issues;
    try {
      issues = (await api.call('GET', `/repos/${remote}/issues?state=open&per_page=100`)).filter((issue) => !issue.pull_request);
    } catch (err) {
      throw fromGitHub(err, 'The issues could not be read');
    }
    const known = db.issueNumbers(project);
    const fresh = issues.filter((issue) => !known.has(issue.number));
    const items = db.createItems(
      fresh.map((issue) => ({ title: String(issue.title).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) || `Issue #${issue.number}`, description: `${String(issue.body ?? '').slice(0, MAX_TEXT - 300).trim()}\n\n(GitHub issue #${issue.number}: ${issue.html_url})`.trim(), project, github_issue: issue.number })),
    );
    return { remote, items, skipped: issues.length - fresh.length };
  }

  /** Whether moving a ticket to Done should merge its branch (needs a launcher, and the setting on). */
  const mergesOnDone = () => Boolean(launcher) && loadConfig().merge_on_done;

  /**
   * Delivers a ticket's work: has the launcher merge the ticket's branch into
   * the base branch of the repository it was worked on in. Returns
   * { merged, branch, base, repo }. If it cannot be merged, throws a 409 that
   * says why; nothing in the repository has changed then.
   */
  async function deliver(item) {
    assertConfigured();
    const config = configFor(item.project);
    const repo = item.project; // a ticket's branch is in its own project's repository
    try {
      const result = await launcher.mergeTicket({ repo: repo || undefined, ticket: item.id, base: config.base_branch });
      return { ...result, repo: repo || last.default_repo || '' };
    } catch (err) {
      if (err.refused) throw Object.assign(new HttpError(409, `The branch of ticket #${item.id} could not be merged: ${err.message}`), { conflict: err.conflict === true });
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  /**
   * What a ticket's branch changes compared with the base branch of its
   * project's repository: { found, branch, base, files, patch, truncated,
   * repo }. Nothing is changed by asking.
   */
  async function changes(item) {
    assertConfigured();
    const repo = item.project;
    try {
      const result = await launcher.diffTicket({ repo: repo || undefined, ticket: item.id, base: configFor(repo).base_branch });
      return { ...result, repo: repo || last.default_repo || '' };
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The changes of ticket #${item.id} could not be read: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  // The human has resumed an item: whatever its last run did, the next one is wanted and is not "the same work again".
  const forget = (itemId) => [...launched.keys()].filter((key) => key.startsWith(`${itemId}:`)).forEach((key) => launched.delete(key));

  // Asked for from outside (after a pull request was opened), the look at GitHub takes its turn like a tick: both
  // act on what they find.
  const syncPullsInTurn = (options) => inTurn(() => syncPulls(options));

  return { publish, publishLater, mergePull, syncPulls: syncPullsInTurn, importIssues, deliveryFor, notify, testNotification, forget, view, tick, start, stop, logs, setAutoStart, getConfig, setConfig, createRepo, currentProject, projects, assertProject, sharedProjectSettings, mergesOnDone, deliver, changes };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function createApp({ db, token, harness = createHarnessControl({ db, token }), boardKey = null }) {
  const app = express();
  const expectedKey = boardKey ? sha256(boardKey) : null;
  // Compared as hashes, so that the comparison takes the same time whatever was presented.
  const matches = (value, expected) => typeof value === 'string' && value !== '' && expected !== null && timingSafeEqual(sha256(value), expected);
  const isKey = (value) => matches(value, expectedKey);
  const unlocked = boardKey ? createHmac('sha256', boardKey).update(COOKIE_LABEL).digest('hex') : null;
  const expectedCookie = unlocked ? sha256(unlocked) : null;
  const isCookie = (value) => matches(value, expectedCookie);
  // A year: the human unlocks a browser once.
  const keyCookie = () => `${BOARD_COOKIE}=${unlocked}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`;
  const forAgent = (req) => req.path.startsWith('/agent/') || req.path === '/agent'; // paths as seen under /api
  app.disable('x-powered-by');

  function existingItem(req) {
    if (!/^[1-9]\d{0,14}$/.test(req.params.id)) throw new HttpError(400, 'Item id must be a positive integer');
    const item = db.getItem(Number(req.params.id));
    if (!item) throw new HttpError(404, `Item #${req.params.id} not found`);
    return item;
  }

  /** Sends an attachment, whole or the byte range asked for (browsers need ranges to play and seek in a video). */
  function sendAttachment(req, res) {
    const item = existingItem(req);
    const file = /^[1-9]\d{0,14}$/.test(req.params.attachment) ? db.getAttachment(item.id, Number(req.params.attachment)) : undefined;
    if (!file) throw new HttpError(404, `Item #${item.id} has no attachment ${req.params.attachment.slice(0, 20)}`);
    res.set({
      'Content-Type': file.mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Content-Security-Policy': ATTACHMENT_CSP,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400', // an attachment never changes; it can only be removed
    });
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') ?? '');
    if (range && (range[1] || range[2])) {
      const last = file.size - 1;
      const start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), last) : last;
      if (start > end || start > last) return res.status(416).set('Content-Range', `bytes */${file.size}`).end();
      return res.status(206).set('Content-Range', `bytes ${start}-${end}/${file.size}`).end(file.data.subarray(start, end + 1));
    }
    return res.end(file.data);
  }

  app.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use(express.json({ limit: MAX_JSON_BYTES }));

  // --- System -------------------------------------------------------------

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/openapi.json', (req, res) => {
    res.sendFile('openapi.json', { root: ROOT });
  });

  app.get('/docs', (req, res) => {
    res.set('Content-Security-Policy', DOCS_CSP).sendFile('public/docs.html', { root: ROOT });
  });

  // --- The lock on the human's side ---------------------------------------------

  // Only the board's own page may change anything through the human's side of the API. The cookie alone does not
  // say that: it is SameSite, and a "site" ignores the port, so a page served from another port of this computer
  // (an app an agent built, opened in the same browser) would send its requests with the cookie. And with the
  // lock off there is no cookie to begin with. So a request that changes something is refused when the browser
  // says that another page sent it. A request that carries neither header is no browser's (curl, a script): it
  // is let through here and has to show the key like any other.
  app.use('/api', (req, res, next) => {
    if (SAFE_METHODS.includes(req.method) || forAgent(req)) return next();
    // Sec-Fetch-Site is the browser's own word on it ("none": the human typed the address or used a bookmark).
    // Origin names the page; it has to be this server as the browser addressed it, port included.
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    const host = String(req.get('host') ?? '').toLowerCase();
    const otherSite = site !== undefined && !['same-origin', 'none'].includes(site.toLowerCase());
    const otherOrigin = origin !== undefined && URL.parse(origin)?.host.toLowerCase() !== host;
    if (!otherSite && !otherOrigin) return next();
    const from = origin && origin !== 'null' ? `a page of ${origin.slice(0, 200)}` : 'another page';
    throw new HttpError(403, `This request was sent by ${from}, not by the board's own page, so it was refused. Only the board itself (${req.protocol}://${req.get('host') ?? 'this server'}) may change anything through this API from a browser.`);
  });

  // The link from the server's log unlocks the browser it is opened in: the key becomes a cookie and leaves the address.
  app.get('/', (req, res, next) => {
    if (!isKey(req.query.key)) return next();
    return res.set('Set-Cookie', keyCookie()).redirect(302, '/');
  });

  // Typed into the board instead: the same cookie, if the key is right.
  app.post('/api/unlock', (req, res) => {
    if (expectedKey === null) return res.json({ locked: false });
    if (!isKey(bodyOf(req).key)) throw Object.assign(new HttpError(401, 'That is not the board key. It is printed when the server starts: see "docker compose logs botthebuilder".'), { locked: true });
    return res.set('Set-Cookie', keyCookie()).json({ locked: false });
  });

  // Everything under /api that is not the agent's needs the key: as the cookie the board has, or in a header for scripts.
  app.use('/api', (req, res, next) => {
    if (expectedKey === null || forAgent(req)) return next();
    const cookie = cookieValue(req.get('cookie'), BOARD_COOKIE);
    // Earlier versions put the key itself into the cookie. A browser that was unlocked then stays unlocked, and is given the new cookie.
    if (!isCookie(cookie) && isKey(cookie)) res.set('Set-Cookie', keyCookie());
    if (isCookie(cookie) || isKey(cookie) || isKey(req.get('x-board-key')) || isKey(bearerOf(req))) return next();
    throw Object.assign(new HttpError(401, 'This board is locked. Open the link that the server printed when it started (see "docker compose logs botthebuilder"), or send the board key in the header X-Board-Key.'), { locked: true });
  });

  // --- The routes: the human's (behind the lock above), then the agent's (bearer token) ---

  humanRoutes(app, { db, harness, existingItem, sendAttachment });
  agentRoutes(app, { db, token, harness, existingItem, sendAttachment });

  // --- Static UI, 404 and errors ----------------------------------------------

  app.use(express.static(join(ROOT, 'public')));

  app.use((req, res) => {
    res.status(404).json({ error: `Not found: ${req.method} ${req.path}` });
  });

  // Express recognises error handlers by their four parameters.
  app.use((err, req, res, next) => {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    // Errors raised on purpose carry a message meant for the caller. Anything
    // else that ends up as a 5xx is a bug: log it and say nothing specific.
    const unexpected = status >= 500 && !(err instanceof HttpError);
    if (unexpected) console.error(err);
    let message = err.message;
    if (unexpected) message = 'Internal server error';
    else if (err.type === 'entity.parse.failed') message = 'Request body is not valid JSON';
    else if (err.type === 'entity.too.large') {
      // Three parsers have a limit, and the error says whose it was: an attachment, a screenshot, or a JSON body.
      if (err.limit === MAX_VIDEO_BYTES) message = `The file is too large: at most ${MAX_VIDEO_BYTES / 1024 / 1024} MB for a video and ${MAX_IMAGE_BYTES / 1024 / 1024} MB for an image.`;
      else if (err.limit === MAX_SCREENSHOT_BYTES) message = `The screenshot is too large: at most ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB.`;
      else message = `The request body is too large: at most ${MAX_JSON_BYTES / 1024 / 1024} MB of JSON.`;
    }
    // conflict: true marks a merge refused because of conflicts, which the board offers to hand back to the agent.
    // locked: true marks an answer that only the board key changes, so that the board can ask for it.
    res.status(status).json({ error: message, ...(err.conflict === true ? { conflict: true } : {}), ...(err.locked === true ? { locked: true } : {}) });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Startup (only when run directly: `node server.js` / `npm start`)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8000);
  const dbPath = process.env.DB_PATH || './data.db';
  const db = openDb(dbPath);
  const { token, source } = resolveToken(db, process.env.AGENT_TOKEN);
  const board = resolveBoardKey(db, process.env.BOARD_KEY);
  const launcherUrl = process.env.LAUNCHER_URL;
  const harness = createHarnessControl({
    db,
    token,
    launcher: launcherUrl ? launcherClient(launcherUrl) : undefined,
    localhostAlias: process.env.LOCALHOST_ALIAS || '',
    defaultLlmUrl: process.env.LLM_URL || '',
    // Where the GitHub API is, for those whose GitHub is not github.com.
    githubApi: process.env.GITHUB_API_URL || undefined,
  });
  if (launcherUrl) {
    setInterval(() => harness.tick().catch((err) => console.error(err)), HARNESS_TICK_MS).unref();
  }

  const server = createApp({ db, token, harness, boardKey: board.key }).listen(port, host, (err) => {
    if (err) throw err;
    console.log(`BotTheBuilder listening on http://${host}:${port} (database: ${dbPath})`);
    if (source === 'env') console.log('Agent token: using AGENT_TOKEN from the environment');
    else console.log(`Agent token (${source === 'generated' ? 'newly generated and ' : ''}stored in the database): ${token}`);
    console.log(launcherUrl ? `Harness launcher: ${launcherUrl}` : 'Harness launcher: not configured (LAUNCHER_URL is not set)');
    if (board.key === null) console.log('Board key: off (BOARD_KEY=off). Anything that can reach this server can act as the human.');
    else {
      // Printed on every start, like the agent token: the log is where the human finds it again.
      console.log(`Board key (${board.source === 'env' ? 'from BOARD_KEY' : 'stored in the database'}): ${board.key}`);
      console.log(`Open the board with this link once per browser: ${unlockLink(port, board.key)}`);
    }
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      server.closeAllConnections();
    });
  }
}
