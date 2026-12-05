// The supervisor of the harness containers: the regular look at them (tick), what is started for which ticket
// and when, recording the runs that ended, retries, budgets, holds, the watchdog, notifications, and the status
// the board shows. The largest part of the harness control (see harness-control.js); it keeps all of its state.
import { CHECK_KINDS, stageOf, stagesOf } from '../public/pipeline.js';
import { readyProblems } from '../public/ready.js';
import {
  AUTO_START_GAP_MS,
  BREAKER_RUNS,
  CONFIG_EXIT,
  DAY_MS,
  LLM_CHECK_MS,
  RETRY_DELAYS_MS,
  RUN_LOG_CHARS,
  RUN_LOG_LINES,
  TRANSIENT_EXIT,
  WATCHDOG_GRACE_MS,
  WATCHDOG_LIMITS,
} from './constants.js';
import { harnessEnv, imageEnv, llmEnv, overBudget } from './harness-settings.js';
import { loadPipeline, startStep } from './pipeline-config.js';
import { HttpError } from './validation.js';

/**
 * Supervises the harness containers through the launcher (see createHarnessControl in harness-control.js, which
 * puts the parts together). `loadConfig`, `configFor` and `currentProject` are createHarnessConfig's
 * (harness-settings.js); `syncPulls` is the look at GitHub, which the delivery does (harness-delivery.js).
 */
export function createSupervisor({ db, token, launcher, now, detect, localhostAlias, notifier, loadConfig, configFor, currentProject, assertConfigured, syncPulls }) {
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

  // The human has resumed an item: whatever its last run did, the next one is wanted and is not "the same work again".
  const forget = (itemId) => [...launched.keys()].filter((key) => key.startsWith(`${itemId}:`)).forEach((key) => launched.delete(key));

  return {
    notify,
    testNotification,
    forget,
    view,
    tick,
    start,
    stop,
    logs,
    setAutoStart,
    // For the other parts of the harness control: what they need of the state that is kept here.
    inTurn,
    reachable,
    refresh,
    checkLlm,
    llmView,
    launcherStatus: () => last, // the launcher's last answer
    // New settings may have put right what the launcher refused.
    clearRefusal() {
      refusal = null;
    },
    // The launcher has said which project folders there are.
    heardFolders(list) {
      folders = list;
    },
  };
}
