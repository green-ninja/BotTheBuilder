// The harness settings the human edits in the board: their defaults, the check of a change, what they add to the
// environment of a harness container, and the budgets. Also the two parts of the harness control (see
// harness-control.js) that are about settings: reading what is stored, and showing and changing it.
import { llmBase } from './clients.js';
import {
  DELIVERIES,
  MAX_BUDGET_USD,
  MAX_DIFF_PARTS,
  MAX_PROMPT_CHARS,
  MAX_RETRY_LIMIT,
  MAX_TOKENS,
  MIN_PROMPT_CHARS,
  MODEL_NAME,
  NOTIFY_EVENTS,
  TOOLS,
} from './constants.js';
import { PROJECT_FIELDS, loadProjectSettings } from './pipeline-config.js';
import { HttpError, singleLine } from './validation.js';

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
  // Whether a ticket may be started while tickets it waits for are in Review: on top of their work, which is not
  // on the base branch yet. Read by db/items.js, where it decides which tickets are blocked.
  build_on_review: false,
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
  if (body.build_on_review !== undefined) {
    if (typeof body.build_on_review !== 'boolean') throw new HttpError(422, 'build_on_review must be true or false');
    next.build_on_review = body.build_on_review;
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
 * Reads the stored harness settings. `defaultLlmUrl` is the address of the local LLM server that is used until
 * the human sets one.
 */
export function createHarnessConfig({ db, defaultLlmUrl }) {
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

  // The project the board shows and new tickets go to: a repository name, or '' for none.
  const currentProject = () => loadConfig().repo;

  return { loadConfig, configFor, sharedProjectSettings, currentProject };
}

/**
 * The settings and the projects as the human sees and changes them. `loadConfig` and `currentProject` are
 * createHarnessConfig's; the rest is the supervisor's (see harness-supervisor.js): what it knows of the launcher
 * and of the local LLM server, and how it is told that the settings or the project folders have changed.
 */
export function createHarnessSettings({ db, launcher, loadConfig, currentProject, assertConfigured, reachable, refresh, checkLlm, llmView, launcherStatus, clearRefusal, heardFolders }) {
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
      max_parallel_limit: launcherStatus().max_slots ?? 1, // how many harness containers the launcher runs at most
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
      build_on_review: config.build_on_review,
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
      env_names: launcherStatus().env_names ?? [], // names the host's .env already provides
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
    db.setSetting('harness_config', JSON.stringify(mergeHarnessConfig(loadConfig(), body, { repos: known, slots: launcherStatus().max_slots ?? 1 })));
    clearRefusal();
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
      if (Array.isArray(made?.repos)) heardFolders(made.repos); // the new folder is known at once, not at the next tick
    } catch (err) {
      if (err.refused) throw new HttpError(409, err.message);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    db.setSetting('harness_config', JSON.stringify({ ...loadConfig(), repo: name }));
    clearRefusal();
    return getConfig();
  }

  return { getConfig, setConfig, createRepo, projects, assertProject };
}
