// The harness in the toolbar: what it is doing, the warning line, notifications in this browser, and the
// timings of its runs.

import { harnessEvents, reconcileNotice } from '../notice.js';
import { renderBoard } from './board.js';
import { $, api, el, toast } from './dom.js';
import { formatCost, formatDuration, formatTokens, formatUsage } from './format.js';
import { TOOL_LABELS } from './pipeline-editor.js';
import { hasProjects, renderHarnessDependents } from './projects.js';
import { state } from './state.js';

// ---------------------------------------------------------------------------
// Aider harness
// ---------------------------------------------------------------------------

const HARNESS_LABELS = {
  unknown: 'checking…',
  unreachable: 'launcher unreachable',
  needs_config: 'not set up',
  waiting: 'waiting',
  idle: 'idle',
  starting: 'starting…',
  running: 'running',
};

/** One line that says what the harness is doing, plus the detail for the tooltip and log dialog. */
export function describeHarness(harness) {
  if (harness.state === 'exited') {
    if (harness.stopped) return { label: 'stopped by you', tone: 'warn' };
    if (harness.exit_code === 0) {
      if (!harness.auto_start || !(harness.todo > 0 || harness.working)) return { label: 'idle', tone: '' };
      return { label: harness.working ? `starting the next step of #${harness.working.id}…` : 'starting the next ticket…', tone: '' };
    }
    return { label: `stopped with an error (exit code ${harness.exit_code})`, tone: 'error' };
  }
  const tone = { running: 'ok', starting: 'ok', unreachable: 'error', needs_config: 'warn', waiting: 'warn' }[harness.state] ?? '';
  const work = harness.working;
  // A ticket of another project than the one on screen is not on this board: say where it is.
  const where = (ticket) => (ticket.project && ticket.project !== harness.project ? ` (in ${ticket.project})` : '');
  // Several tickets at a time: name each one a harness container is at work on, with its step.
  const atWork = (harness.workers ?? []).filter((ticket) => ticket.slot !== null);
  if (harness.state === 'running' && atWork.length > 1) {
    return { label: `running · ${atWork.map((ticket) => `#${ticket.id}${where(ticket)} step ${Math.min(ticket.step + 1, ticket.steps)}/${ticket.steps}`).join(', ')}`, tone };
  }
  if (harness.state === 'running' && work) {
    const elsewhere = where(work);
    return { label: `running · #${work.id}${elsewhere} step ${Math.min(work.step + 1, work.steps)}/${work.steps}${work.step_name ? `: ${work.step_name}` : ''}`, tone };
  }
  return { label: HARNESS_LABELS[harness.state] ?? harness.state, tone };
}

/**
 * Why tickets in To Do are not being picked up right now, in words, or '' if
 * the harness is working, will start by itself, or has nothing to do.
 */
function harnessNotice(harness) {
  // Tickets on which the agent waits for an answer are mentioned whatever else is going on.
  const asked = harness.questions ?? [];
  const names = asked.map((ticket) => `#${ticket.id}${ticket.project && ticket.project !== harness.project ? ` (in ${ticket.project})` : ''}`).join(', ');
  const questions = asked.length === 0 ? '' : `${asked.length === 1 ? 'A ticket is' : `${asked.length} tickets are`} waiting for your answer to a question: ${names}. Open ${asked.length === 1 ? 'it' : 'each'} and reply in a comment.`;
  // So are tickets the harness has put on hold.
  const held = harness.holds ?? [];
  const holds =
    held.length === 0
      ? ''
      : `${held.length === 1 ? 'A ticket is' : `${held.length} tickets are`} on hold: ${held.map((ticket) => `#${ticket.id}${ticket.project && ticket.project !== harness.project ? ` (in ${ticket.project})` : ''}`).join(', ')}. ${held.length === 1 ? held[0].reason : ''} Open ${held.length === 1 ? 'it' : 'each'} and press Resume to let it go on.`;
  // And tickets the harness leaves in To Do because they say too little (a setting).
  const thin = harness.unready ?? [];
  const unready =
    thin.length === 0
      ? ''
      : `${thin.length === 1 ? 'A ticket in To Do is' : `${thin.length} tickets in To Do are`} not taken because ${thin.length === 1 ? 'it says' : 'they say'} too little: ${thin.map((ticket) => `#${ticket.id}`).join(', ')}. Add a description and acceptance criteria, or switch the check off in Settings.`;
  // And tickets in To Do whose project has no folder any more: there is nowhere to work on them.
  const stranded = harness.no_folder ?? [];
  const noFolder =
    stranded.length === 0
      ? ''
      : `${stranded.length === 1 ? 'A ticket in To Do is' : `${stranded.length} tickets in To Do are`} not taken because the folder of ${stranded.length === 1 ? 'its' : 'their'} project is not there: ${stranded.map((ticket) => `#${ticket.id} (${ticket.project})`).join(', ')}. Bring the folder back, or move ${stranded.length === 1 ? 'the ticket' : 'them'} to another project.`;
  return [harnessTrouble(harness), questions, holds, unready, noFolder, harness.notify_error ?? ''].filter(Boolean).join(' ');
}

function harnessTrouble(harness) {
  const waiting = `${harness.todo} ticket${harness.todo === 1 ? ' is' : 's are'} waiting in To Do`;
  if (harness.state === 'needs_config') return `The Aider harness is not ready, so tickets in To Do are not picked up. ${harness.detail ?? ''}`;
  if (harness.state === 'unreachable') return `The Aider harness cannot be started. ${harness.detail ?? ''}`;
  // Nothing is wrong; it passes by itself (the daily budget, or the pause before a step is tried again).
  if (harness.state === 'waiting') return harness.detail ?? '';
  // Run after run has failed: that is said in the server's own words.
  if (harness.held_reason) return harness.held_reason;
  if (harness.held && !harness.stopped) {
    return `The Aider harness stopped with an error (exit code ${harness.exit_code}) that is not one ticket's problem, and will not start again by itself. Press Log to see what went wrong, put it right, then press Start.`;
  }
  if (harness.todo === 0 && !harness.working) return '';
  if (harness.todo === 0) {
    // Nothing in To Do, but a ticket is part-way through the pipeline.
    const rest = `ticket #${harness.working.id} is part-way through the pipeline`;
    if (harness.held) return `You stopped the Aider harness; ${rest}. Press Start to continue.`;
    if (!harness.auto_start && harness.state !== 'running' && harness.state !== 'starting') return `“Start automatically” is off; ${rest}. Press Start to run its next step.`;
    return '';
  }
  if (harness.held) return `You stopped the Aider harness; ${waiting}. Press Start to continue.`;
  if (!harness.auto_start && harness.state !== 'running' && harness.state !== 'starting') return `“Start automatically” is off; ${waiting}. Press Start to work on the next one.`;
  if (harness.state === 'idle' && harness.detail) return `The Aider harness could not be started: ${harness.detail}`;
  return '';
}

// The warning line the human has closed with its "×". Kept in this browser, so that a reload does not bring it back.
const NOTICE_DISMISSED_KEY = 'botthebuilder.notice-dismissed';
let dismissedNotice = '';
try {
  dismissedNotice = localStorage.getItem(NOTICE_DISMISSED_KEY) ?? '';
} catch {
  // Private mode, or storage switched off.
}

function rememberDismissed(message) {
  if (message === dismissedNotice) return;
  dismissedNotice = message;
  try {
    localStorage.setItem(NOTICE_DISMISSED_KEY, message);
  } catch {
    // Not remembered beyond this page, then.
  }
}

/** Closes the warning line. It stays closed until it has something else to say. */
export function dismissNotice() {
  rememberDismissed($('#harness-notice-text').textContent);
  $('#harness-notice').hidden = true;
}

// Notifications in this browser: switched on here, kept for this browser, and only possible while the board is open in a tab.
export const BROWSER_NOTIFY_KEY = 'botthebuilder.notify';
let lastHarness = null; // the harness status as last shown, to tell what is new
let harnessWorkersText = ''; // the tickets the harness has in hand, as last listed behind its toolbar button
export function browserNotifications() {
  try {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted' && localStorage.getItem(BROWSER_NOTIFY_KEY) === '1';
  } catch {
    return false;
  }
}

function renderHarness(harness) {
  const box = $('#harness');
  const notice = $('#harness-notice');
  // The step badge on cards needs the step names; redraw the board when they change.
  if (JSON.stringify(harness.pipeline ?? []) !== JSON.stringify(state.pipelineSteps)) {
    state.pipelineSteps = harness.pipeline ?? [];
    renderBoard();
  }
  // Whether there is a harness is known only now, after the projects were first listed.
  const known = state.harnessConfigured;
  state.harnessConfigured = harness.configured;
  if (known !== state.harnessConfigured) renderHarnessDependents();
  // Tell the human, if they asked for it in this browser, what has happened since the last look.
  if (browserNotifications() && harness.configured) for (const text of harnessEvents(lastHarness, harness)) new Notification('BotTheBuilder', { body: text });
  lastHarness = harness.configured ? harness : null;
  // Servers without a launcher have no harness to show, and with it nothing to set up or to lay out steps for.
  box.hidden = !harness.configured;
  $('#pipeline-group').hidden = !harness.configured;
  $('#harness-settings').hidden = !harness.configured;
  $('#settings-open').hidden = !harness.configured;
  notice.hidden = true;
  if (!harness.configured) return;
  const message = harnessNotice(harness);
  const decided = reconcileNotice(message, dismissedNotice, harness.state);
  rememberDismissed(decided.dismissed);
  $('#harness-notice-text').textContent = message;
  notice.hidden = !decided.show;
  const { label, tone } = describeHarness(harness);
  // In the toolbar: a dot in the colour of the state, and the state in a few words. The rest is behind the button.
  const stateButton = $('#harness-state');
  $('#harness-label').textContent = `${label[0].toUpperCase()}${label.slice(1)}`;
  stateButton.className = `harness-state ${tone}`;
  stateButton.title = `Harness: ${label}. Click for more.`;
  $('#harness-detail').textContent =
    [
      `${label[0].toUpperCase()}${label.slice(1)}.`,
      harness.detail,
      harness.held ? 'It will not start by itself again until you press Start.' : '',
      harness.max_parallel > 1 ? `Up to ${harness.max_parallel} tickets are worked on at the same time.` : '',
      harness.llm?.model ? `Model: ${harness.llm.model} (local server at ${harness.llm.url})` : '',
    ]
      .filter(Boolean)
      .join('\n');
  // One row per ticket the harness has in hand, above the switch. Drawn anew only when something changed,
  // so that the switch is not moved from under the pointer.
  const workers = harness.workers ?? [];
  const workersText = JSON.stringify(workers);
  if (workersText !== harnessWorkersText) {
    harnessWorkersText = workersText;
    $('#harness-group').replaceChildren(
      ...workers.map((ticket) =>
        el(
          'div',
          { className: 'form-row' },
          el(
            'span',
            { className: 'row-label', textContent: `#${ticket.id} ${ticket.title}` },
            el('small', { textContent: `${ticket.project ? `${ticket.project} · ` : ''}step ${Math.min(ticket.step + 1, ticket.steps)} of ${ticket.steps}${ticket.step_name ? `, ${ticket.step_name}` : ''}${ticket.slot === null ? ' · between two steps' : ''}` }),
          ),
        ),
      ),
      $('#harness-auto-row'),
    );
  }
  $('#harness-auto').checked = harness.auto_start;
  // Start and Stop share one place in the toolbar: the one that can be pressed now is there.
  const busy = harness.state === 'running' || harness.state === 'starting';
  $('#harness-start').hidden = busy;
  $('#harness-start').disabled = busy || harness.state === 'needs_config' || harness.state === 'unreachable';
  $('#harness-stop').hidden = !busy;
  $('#harness-stop').disabled = !busy;
}

export async function refreshHarness() {
  try {
    renderHarness(await api('GET', '/api/harness'));
  } catch {
    // The board's own poll already reports an unreachable server.
  }
}

export async function harnessAction(path, body) {
  try {
    renderHarness(await api('POST', path, body));
  } catch (err) {
    toast(err.message, 'error');
    refreshHarness();
  }
}

// --- Timings ---------------------------------------------------------------------

/** Shows, per pipeline step, how often it ran, how long it took and how its runs ended. */
export async function showStats() {
  const project = hasProjects() ? state.projects.current : undefined;
  let stats;
  try {
    stats = await api('GET', `/api/harness/stats${project === undefined ? '' : `?project=${encodeURIComponent(project)}`}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const where = project ? ` for the project "${project}"` : '';
  $('#stats-summary').textContent =
    stats.runs === 0
      ? `The harness has not finished a run${where} yet.`
      : `${stats.runs} harness run${stats.runs === 1 ? '' : 's'}${where} on ${stats.tickets} ticket${stats.tickets === 1 ? '' : 's'}, ${formatDuration(stats.seconds)} in total${formatUsage(stats, ', ')}.`;
  const cell = (value) => el('td', { textContent: String(value) });
  $('#stats-table tbody').replaceChildren(
    ...stats.steps.map((step) =>
      el(
        'tr',
        {},
        el('th', { scope: 'row', textContent: `${step.step_name || '(unnamed)'} (${step.step_kind || '?'})` }),
        cell(step.runs),
        cell(step.tickets),
        cell(formatDuration(step.seconds)),
        cell(formatDuration(step.average_seconds)),
        cell(formatDuration(step.longest_seconds)),
        cell(step.done),
        cell(step.sent_back),
        cell(step.question),
        cell(step.failed),
        cell(formatTokens(step.tokens_sent + step.tokens_received)),
        cell(step.cost_usd ? formatCost(step.cost_usd) : ''),
      ),
    ),
  );
  $('#stats-models tbody').replaceChildren(
    ...stats.models.map((model) =>
      el(
        'tr',
        {},
        el('th', { scope: 'row', textContent: [model.model || '(not recorded)', model.tool && model.tool !== 'aider' ? (TOOL_LABELS[model.tool] ?? model.tool).split(' (')[0] : ''].filter(Boolean).join(', ') }),
        cell(model.runs),
        cell(formatDuration(model.seconds)),
        cell(formatTokens(model.tokens_sent)),
        cell(formatTokens(model.tokens_received)),
        cell(model.cost_usd ? formatCost(model.cost_usd) : ''),
      ),
    ),
  );
  $('#stats-models').hidden = stats.models.length === 0;
  $('#stats-table').hidden = stats.runs === 0;
  $('#stats-dialog').showModal();
  return undefined;
}
