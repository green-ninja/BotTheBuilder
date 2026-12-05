// Board UI. All ticket text is put on the page with textContent (never
// innerHTML), because titles, comments and file names may come from an agent.

import { matchesFilters } from './filters.js';
import { placeAt, placeUnder } from './floating.js';
import { addStep, arrowPath, arrows, automaticBack, canShare, findStep, fromColumns, moveStep, removeStep, setExit, shapeProblems, stageExits, stepGaps, storedStep, toColumns, updateStep } from './pipeline.js';
import { closeOnOutsideClick } from './dismiss.js';
import { OTHER_MODEL, modelChoices } from './models.js';
import { harnessEvents, reconcileNotice } from './notice.js';
import { SHORTCUTS, keyLabels, nextCard, shortcutFor } from './shortcuts.js';
import { INSPECTOR, SIDEBAR, draggedLayout, keyedLayout, projectEntries, storedLayout } from './sidebar.js';
import { STATUSES, applyFilters, archiveDone, board, buildBoard, clearFilters, filterForm, moveDialog, moveForm, offerConflictFix, renderBoard, renderBoardTitle, requestMove } from './app/board.js';
import { loadChanges, showDiff } from './app/changes.js';
import { importDialog, importForm, openImport, submitImport } from './app/csv-import.js';
import { $, api, askForKey, askText, confirmAlert, el, icon, toast } from './app/dom.js';
import { formatCost, formatDuration, formatTime, formatTokens, formatUsage } from './app/format.js';
import { addFiles, closePanel, commentForm, itemForm, leavePanel, mayLeaveTicket, openItem, openNewItem, panel, panelTabs, panelUnsaved, parseTicketNumbers, refreshPanel, runTitle, setInspectorWidth, showPanelTab, uploadFile } from './app/inspector.js';
import { state } from './app/state.js';

const POLL_MS = 3000;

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
function describeHarness(harness) {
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
function dismissNotice() {
  rememberDismissed($('#harness-notice-text').textContent);
  $('#harness-notice').hidden = true;
}

// Notifications in this browser: switched on here, kept for this browser, and only possible while the board is open in a tab.
const BROWSER_NOTIFY_KEY = 'botthebuilder.notify';
let lastHarness = null; // the harness status as last shown, to tell what is new
let harnessWorkersText = ''; // the tickets the harness has in hand, as last listed behind its toolbar button
function browserNotifications() {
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

async function refreshHarness() {
  try {
    renderHarness(await api('GET', '/api/harness'));
  } catch {
    // The board's own poll already reports an unreachable server.
  }
}

async function harnessAction(path, body) {
  try {
    renderHarness(await api('POST', path, body));
  } catch (err) {
    toast(err.message, 'error');
    refreshHarness();
  }
}

// --- Pipeline editor -----------------------------------------------------------

// The coding tools a model step can be done with, as the server names them.
export const TOOL_LABELS = {
  aider: 'Aider (the model proposes the changes in one go)',
  claude: 'Claude Code (works on its own: reads, runs commands, tries again)',
  custom: 'The agent command of this machine (HARNESS_AGENT_CMD)',
};

const pipelineView = $('#pipeline-view');
// The editor's draft: the pipeline as columns (one per stage; see toColumns in pipeline.js), and what applies to every step.
let pipelineColumns = [];
let pipelineMaxReturns = 0; // the send-back limit
let pipelineQuestions = true; // whether steps may ask the human a question
let pipelineGeneral = ''; // the general instructions that go in front of every step's own
let pipelineSelected = null; // the id of the step whose settings are shown; null: the settings for all steps
let pipelineSavedText = ''; // the draft as it was last loaded or saved, to tell whether there are changes
let pipelineDragged = null; // the id of the step that is being dragged
// What the editor needs to offer a choice of models: the harness settings, and the models earlier runs were done with.
let pipelineContext = { config: null, models: [] };

const KIND_LABELS = { analyse: 'Report', code: 'Code', test: 'Test', screenshot: 'Screenshot' };
const KIND_ICONS = { analyse: 'report', code: 'code', test: 'test', screenshot: 'camera' };
const KIND_CHOICES = [
  ['analyse', 'Report: reads and writes an answer'],
  ['code', 'Code: changes the code'],
  ['test', 'Test: runs a command, no model'],
  ['screenshot', 'Screenshot: starts the app and takes pictures of it, no model'],
];

function pipelineError(message) {
  const box = $('#pipeline-error');
  box.textContent = message ?? '';
  box.hidden = !message;
}

/** The draft as the list of steps that is saved. */
const draftSteps = () => fromColumns(pipelineColumns).map(storedStep);
const pipelineText = () => JSON.stringify({ steps: draftSteps(), max_returns: pipelineMaxReturns, questions: pipelineQuestions, general_prompt: pipelineGeneral });
const pipelineChanged = () => !pipelineView.hidden && pipelineText() !== pipelineSavedText;
/** What a column is called where another column points at it: the number of its first step and the names of its steps. */
function columnLabel(number) {
  const before = pipelineColumns.slice(0, number).reduce((sum, column) => sum + column.steps.length, 0);
  return `${before + 1} · ${pipelineColumns[number].steps.map((step) => step.name.trim() || '(no name yet)').join(' + ')}`;
}

/** An element of the drawing of arrows. */
function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

/** The models that were used with a coding tool before: in the other steps of the draft, and in earlier harness runs. */
function modelsUsedWith(tool, exceptId) {
  const settingsTool = pipelineContext.config?.tool || 'aider';
  const inSteps = pipelineColumns.flatMap((column) => column.steps).filter((step) => step.id !== exceptId && step.model && (step.tool || settingsTool) === tool).map((step) => step.model);
  const inRuns = pipelineContext.models.filter((entry) => (entry.tool || 'aider') === tool).map((entry) => entry.model);
  return [...inSteps, ...inRuns];
}

/**
 * The part of a step's settings that says what does the step: the coding
 * tool, and the model, as a list of what can be meant here (the models of the
 * local LLM server, or the short names the tool knows) with "As in Settings"
 * first and "Another model" last, and a line that explains the choice.
 * `change(fields)` takes what was chosen.
 */
function stepModelFields(step, change) {
  const settingsTool = pipelineContext.config?.tool || 'aider';
  const tool = el('select', { name: 'tool' }, el('option', { value: '', textContent: `As in Settings: ${(TOOL_LABELS[settingsTool] ?? settingsTool).split(' (')[0]}` }), ...Object.entries(TOOL_LABELS).map(([value, textContent]) => el('option', { value, textContent })));
  tool.value = step.tool ?? '';
  const choices = modelChoices(step, pipelineContext.config, modelsUsedWith(step.tool || settingsTool, step.id));
  const typed = Boolean(step.model) && !choices.names.includes(step.model);
  const model = el(
    'select',
    { name: 'model_choice' },
    el('option', { value: '', textContent: choices.inherited ? `As in Settings: ${choices.inherited}` : 'As in Settings' }),
    ...choices.groups.map((group) => el('optgroup', { label: group.label }, ...group.models.map((entry) => el('option', { value: entry.name, textContent: entry.note ? `${entry.name} (${entry.note})` : entry.name })))),
    el('option', { value: OTHER_MODEL, textContent: 'Another model…' }),
  );
  model.value = typed || (step.other && !step.model) ? OTHER_MODEL : (step.model ?? '');
  const other = el('input', { name: 'model_other', value: typed ? step.model : '', maxLength: 200, placeholder: 'the model\'s name, exactly as the coding tool expects it', autocomplete: 'off', spellcheck: false, hidden: model.value !== OTHER_MODEL });
  other.setAttribute('aria-label', 'Name of the model for this step');
  // Names differ from tool to tool, so another tool starts again from "As in Settings".
  tool.addEventListener('change', () => change({ tool: tool.value, model: '', other: false }));
  // "Another model" was chosen: the field for the name stays open also while it is still empty (`other` is not saved).
  model.addEventListener('change', () => change({ model: model.value === OTHER_MODEL ? '' : model.value, other: model.value === OTHER_MODEL }, model.value === OTHER_MODEL ? 'model_other' : null));
  // What was typed may be something to warn about (a name the LLM server does not offer, say).
  other.addEventListener('change', () => change({ model: other.value.trim(), other: true }));
  return formGroup(
    stackRow('Coding tool for this step', tool),
    stackRow('Model for this step', model, other, el('p', { className: 'hint', textContent: choices.hint }), ...(choices.warning ? [el('p', { className: 'form-error', textContent: choices.warning })] : [])),
  );
}

// The pieces of a grouped form, for what is built here and not written in index.html.
/** A row with its name at the left and its control at the right; `small` is a line under the name. */
function formRow(label, control, small = '') {
  return el('label', { className: 'form-row' }, el('span', { className: 'row-label', textContent: label }, ...(small ? [el('small', { textContent: small })] : [])), control);
}

/** A row whose control takes the whole width, under its name. What follows the control explains it. */
function stackRow(label, ...content) {
  return el('label', { className: 'form-row stack' }, el('span', { className: 'row-label', textContent: label }), ...content);
}

function formGroup(...rows) {
  return el('div', { className: 'form-group' }, ...rows);
}

/** The second line of a step's block: what does it, or what it runs. */
function blockDetail(step) {
  if (step.kind === 'test') return step.command?.trim() || '(no command yet)';
  if (step.kind === 'screenshot') return step.url?.trim() || '(no page yet)';
  const tool = step.tool ? (TOOL_LABELS[step.tool] ?? step.tool).split(' (')[0] : null;
  return [tool, step.model || null].filter(Boolean).join(' · ') || 'tool and model as in Settings';
}

/** Draws the steps as blocks from left to right, in columns, with the places a step can be added or dropped. */
function renderPipelineFlow() {
  const flow = $('#pipeline-flow');
  const total = pipelineColumns.reduce((sum, column) => sum + column.steps.length, 0);
  const wrong = new Set(shapeProblems(fromColumns(pipelineColumns)).filter((problem) => !problem.warning).map((problem) => problem.step));
  let index = 0;
  const gap = (at) => {
    const node = el('div', { className: 'pipe-gap' }, el('button', { type: 'button', className: 'pipe-add', textContent: '+', title: 'Add a step here', ariaLabel: `Add a step ${at === pipelineColumns.length ? 'at the end' : `in front of step ${columnLabel(at)}`}`, onclick: () => addPipelineStep({ at }) }));
    // A step dropped here gets a place of its own.
    node.addEventListener('dragover', (event) => {
      if (!pipelineDragged) return;
      event.preventDefault();
      node.classList.add('drop');
    });
    node.addEventListener('dragleave', () => node.classList.remove('drop'));
    node.addEventListener('drop', (event) => {
      event.preventDefault();
      movePipelineStep(pipelineDragged, { at });
    });
    return node;
  };
  const block = (step) => {
    const number = index;
    index += 1;
    const gaps = stepGaps(step);
    const node = el(
      'div',
      {
        className: `pipe-block kind-${step.kind}${step.id === pipelineSelected ? ' selected' : ''}${gaps.length > 0 || wrong.has(number) ? ' wrong' : ''}`,
        draggable: true,
        tabIndex: 0,
        role: 'button',
        ariaPressed: String(step.id === pipelineSelected),
        title: gaps.length > 0 ? `This step still needs ${gaps.join(' and ')}. Click to fill it in.` : 'Click to change this step. Drag it to move it.',
      },
      // What kind of step it is: a symbol on the kind's colour.
      el('span', { className: 'pipe-glyph', title: `${KIND_LABELS[step.kind]} step` }, icon(KIND_ICONS[step.kind] ?? 'report')),
      el('span', { className: 'pipe-number', textContent: String(number + 1) }),
      el('span', { className: 'pipe-name', textContent: step.name.trim() || '(no name yet)' }),
      el('span', { className: 'pipe-detail', textContent: blockDetail(step) }),
    );
    node.dataset.step = step.id;
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      selectPipelineStep(step.id);
    });
    node.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      selectPipelineStep(step.id);
    });
    node.addEventListener('dragstart', (event) => {
      pipelineDragged = step.id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', step.name);
      node.classList.add('dragging');
    });
    node.addEventListener('dragend', () => {
      pipelineDragged = null;
      for (const marked of flow.querySelectorAll('.drop, .dragging')) marked.classList.remove('drop', 'dragging');
    });
    return node;
  };
  const columns = pipelineColumns.map((column, number) => {
    const node = el('div', { className: `pipe-column${column.steps.length > 1 ? ' beside' : ''}` }, ...column.steps.map(block));
    if (column.steps.every((step) => step.kind !== 'code')) {
      node.append(el('button', { type: 'button', className: 'pipe-add beside', textContent: '+ Beside', title: 'Add a step that runs side by side with this one', onclick: () => addPipelineStep({ column: column.id }) }));
    }
    // A step dropped onto a column runs side by side with the steps there, if they may share it.
    const fits = () => {
      const dragged = pipelineDragged && findStep(pipelineColumns, pipelineDragged);
      return dragged && dragged.column.id !== column.id && canShare(dragged.step, column.steps);
    };
    node.addEventListener('dragover', (event) => {
      if (!fits()) return;
      event.preventDefault();
      node.classList.add('drop');
    });
    node.addEventListener('dragleave', (event) => {
      if (!node.contains(event.relatedTarget)) node.classList.remove('drop');
    });
    node.addEventListener('drop', (event) => {
      event.preventDefault();
      movePipelineStep(pipelineDragged, { column: column.id });
    });
    node.dataset.column = String(number);
    return node;
  });
  const start = el('div', { className: `pipe-end start${pipelineSelected === null ? ' selected' : ''}`, tabIndex: 0, role: 'button', title: 'What applies to every step: the general instructions, how often a ticket may be sent back, and whether steps may ask you', textContent: `Start · ${total} step${total === 1 ? '' : 's'}` });
  start.addEventListener('click', (event) => {
    event.stopPropagation();
    selectPipelineStep(null);
  });
  start.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') selectPipelineStep(null);
  });
  flow.replaceChildren(start, ...columns.flatMap((column, number) => [gap(number), column]), gap(pipelineColumns.length), el('div', { className: 'pipe-end finish', textContent: 'Your Review' }));
  drawPipelineArrows();
}

/** Draws where the ticket goes from each column: over the blocks, as they are laid out now. */
function drawPipelineArrows() {
  const flow = $('#pipeline-flow');
  if (pipelineView.hidden || !flow.firstChild) return;
  flow.querySelector('.pipe-arrows')?.remove();
  const frame = flow.getBoundingClientRect();
  const place = (node) => {
    const box = node.getBoundingClientRect();
    return { left: box.left - frame.left, right: box.right - frame.left, top: box.top - frame.top, bottom: box.bottom - frame.top, mid: (box.top + box.bottom) / 2 - frame.top, centre: (box.left + box.right) / 2 - frame.left };
  };
  const columns = [...flow.querySelectorAll('.pipe-column')].map(place);
  const finish = place(flow.querySelector('.pipe-end.finish'));
  const head = (kind) => svg('marker', { id: `pipe-head-${kind}`, viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: `pipe-head ${kind}` }));
  const drawing = svg('svg', { class: 'pipe-arrows', width: String(flow.scrollWidth), height: String(flow.scrollHeight), 'aria-hidden': 'true' }, svg('defs', {}, head('done'), head('back')));
  // The line from "Start" to the first step.
  if (columns.length > 0) drawing.append(svg('path', { d: arrowPath(place(flow.querySelector('.pipe-end.start')), columns[0], 'done', true), class: 'pipe-arrow done', 'marker-end': 'url(#pipe-head-done)' }));
  for (const arrow of arrows(pipelineColumns)) {
    const to = arrow.to === 'end' ? finish : columns[arrow.to];
    const adjacent = arrow.kind === 'done' && (arrow.to === 'end' ? arrow.from === columns.length - 1 : arrow.to === arrow.from + 1);
    const where = arrow.to === 'end' ? 'your review' : `step ${columnLabel(arrow.to)}`;
    drawing.append(
      svg('path', { d: arrowPath(columns[arrow.from], to, arrow.kind, adjacent), class: `pipe-arrow ${arrow.kind}${arrow.chosen ? ' chosen' : ''}`, 'marker-end': `url(#pipe-head-${arrow.kind})` }, svg('title', {}, `${arrow.kind === 'done' ? 'When satisfied' : 'When not satisfied'}: to ${where}`)),
    );
  }
  flow.prepend(drawing);
}

/** Shows, beside the blocks, the settings of the chosen step, or those that apply to every step. */
function renderPipelineInspector(focus = null) {
  const box = $('#pipeline-inspector');
  const found = pipelineSelected === null ? null : findStep(pipelineColumns, pipelineSelected);
  const hint = (text) => el('p', { className: 'hint', textContent: text });
  if (!found) {
    const general = el('textarea', { name: 'general_prompt', rows: 6, maxLength: 8000, value: pipelineGeneral, placeholder: 'For example: You are a senior engineer on this project. Keep changes small and follow the existing style. Answer in English.' });
    general.addEventListener('input', () => {
      pipelineGeneral = general.value;
      renderPipelineStatus();
    });
    const returns = el('input', { name: 'max_returns', type: 'number', min: '0', max: '20', step: '1', required: true, value: String(pipelineMaxReturns) });
    returns.addEventListener('input', () => {
      pipelineMaxReturns = Number(returns.value);
      renderPipelineStatus();
    });
    const questions = el('input', { type: 'checkbox', className: 'switch', name: 'questions', checked: pipelineQuestions });
    questions.addEventListener('change', () => {
      pipelineQuestions = questions.checked;
      renderPipelineStatus();
    });
    box.replaceChildren(
      el('h3', { textContent: 'For every step' }),
      el('label', { className: 'field', textContent: 'General instructions for every step' }, general),
      hint("The model is given this text in every report and code step, followed by that step's own instructions. Put here what always applies, and keep the steps for what is specific to each. Test and screenshot steps do not use it."),
      formGroup(
        formRow('Send-backs per ticket', returns, 'How often a ticket may be sent back a step. 0 means never.'),
        formRow('Steps may ask me a question', questions, 'When they cannot go on without a decision.'),
      ),
      hint('A step that is not satisfied can send the ticket back to an earlier step, which then runs again. When the send-backs of a ticket are used up, it moves on anyway and arrives in Review marked "not all steps satisfied". Going on to a later step is not a send-back.'),
      hint('A ticket with a question waits for your answer, and the harness works on other tickets meanwhile.'),
      hint('Click a step to see and change its own settings.'),
    );
    return;
  }
  const { step, column, number } = found;
  const flat = fromColumns(pipelineColumns);
  const index = pipelineColumns.slice(0, number).reduce((sum, entry) => sum + entry.steps.length, 0) + found.position;
  const alone = column.steps.length === 1;
  const last = number === pipelineColumns.length - 1;
  // Typing changes the draft and the blocks, but leaves these fields alone; a choice from a list draws them anew.
  const typing = (changes) => {
    pipelineColumns = updateStep(pipelineColumns, step.id, changes);
    renderPipelineFlow();
    renderPipelineStatus();
  };
  const choose = (changes, then = null) => {
    pipelineColumns = updateStep(pipelineColumns, step.id, changes);
    renderPipeline(then);
  };
  const text = (name, value, more = {}) => {
    const node = el('input', { name, value: value ?? '', autocomplete: 'off', ...more });
    node.addEventListener('input', () => typing({ [name]: node.value }));
    return node;
  };
  const kind = el('select', { name: 'kind' }, ...KIND_CHOICES.map(([value, textContent]) => el('option', { value, textContent })));
  kind.value = step.kind;
  kind.addEventListener('change', () => {
    pipelineColumns = updateStep(pipelineColumns, step.id, { kind: kind.value });
    // A code step works alone: one that stood beside others gets a place of its own, right after them.
    if (kind.value === 'code' && !alone) {
      pipelineColumns = moveStep(pipelineColumns, step.id, { at: number + 1 });
      toast('A code step runs by itself, so it was given a place of its own.');
    }
    renderPipeline();
  });
  const own = [];
  if (step.kind === 'test') {
    own.push(
      formGroup(
        stackRow('Command', text('command', step.command, { required: true, maxLength: 500, placeholder: 'npm test, or pytest', spellcheck: false }), hint("Run in the ticket's working copy inside the harness container. If it fails, the step is not satisfied.")),
      ),
    );
  } else if (step.kind === 'screenshot') {
    own.push(
      formGroup(
        stackRow('Command that starts the app', text('command', step.command, { maxLength: 500, placeholder: 'npm start, or python3 -m http.server 8000', spellcheck: false }), hint("Run in the ticket's working copy inside the harness container. Leave empty if nothing has to be started.")),
        stackRow('Pages to take a picture of', text('url', step.url, { required: true, maxLength: 1000, placeholder: 'http://localhost:8000/ http://localhost:8000/settings.html', spellcheck: false }), hint('Up to 5 addresses, separated by spaces. The app runs inside the harness container, so they start with http://localhost.')),
      ),
    );
  } else {
    const prompt = el('textarea', { name: 'prompt', value: step.prompt ?? '', rows: 9, required: true, maxLength: 8000 });
    prompt.addEventListener('input', () => typing({ prompt: prompt.value }));
    own.push(el('label', { className: 'field', textContent: 'Instructions for this step' }, prompt), stepModelFields(step, choose));
  }

  // Where the ticket goes from here. Both exits belong to the column: to all the steps that run side by side in it.
  const exits = stageExits(flat)[number];
  const done = el('select', { name: 'on_done' }, el('option', { value: '', textContent: last ? 'Hand the ticket over for your review' : `The next step: ${columnLabel(number + 1)}` }));
  pipelineColumns.forEach((other, at) => {
    if (at > number + 1) done.append(el('option', { value: other.id, textContent: `Skip ahead to ${columnLabel(at)}` }));
  });
  if (!last) done.append(el('option', { value: 'end', textContent: 'Skip all that follows: hand the ticket over for your review' }));
  done.value = exits.doneChosen ? (column.on_done ?? '') : '';
  done.addEventListener('change', () => {
    pipelineColumns = setExit(pipelineColumns, column.id, 'on_done', done.value || null);
    renderPipeline();
  });
  const automatic = automaticBack(flat.map(({ on_send_back, ...rest }) => rest), number);
  const back = el('select', { name: 'on_send_back' }, el('option', { value: '', textContent: automatic >= 0 ? `Automatic: back to ${columnLabel(automatic)}` : 'Automatic: nowhere, there is no step before this one to go back to' }));
  pipelineColumns.forEach((other, at) => {
    if (at !== number) back.append(el('option', { value: other.id, textContent: `${at < number ? 'Back to' : 'On to'} ${columnLabel(at)}` }));
  });
  back.value = exits.backChosen ? (column.on_send_back ?? '') : '';
  back.addEventListener('change', () => {
    pipelineColumns = setExit(pipelineColumns, column.id, 'on_send_back', back.value || null);
    renderPipeline();
  });
  const unsatisfied = step.kind === 'test' ? 'the command fails' : step.kind === 'screenshot' ? 'the app does not start or a page does not answer' : 'the model ends with "not satisfied"';

  // Its place: by itself, or side by side with the steps of another column.
  const beside = el('select', { name: 'beside', disabled: step.kind === 'code' }, el('option', { value: '', textContent: 'By itself' }));
  pipelineColumns.forEach((other, at) => {
    const others = other.steps.filter((entry) => entry.id !== step.id);
    if (others.length > 0 && canShare(step, others)) beside.append(el('option', { value: other.id, textContent: `Side by side with ${others.map((entry) => entry.name.trim() || '(no name yet)').join(' + ')}` }));
    if (other.id === column.id && !alone) beside.value = other.id;
  });
  beside.addEventListener('change', () => movePipelineStep(step.id, beside.value ? { column: beside.value } : { at: number + 1 }));
  const button = (label, title, action, disabled = false, className = '') => el('button', { type: 'button', textContent: label, title, disabled, className, onclick: action });
  const only = pipelineColumns.length === 1 && alone;
  const waits = pipelineColumns.some((entry) => entry.steps.length > 1) && (pipelineContext.config?.max_parallel ?? 1) < 2;
  const name = text('name', step.name, { required: true, maxLength: 80, className: 'title-field', placeholder: 'Name of the step' });
  name.setAttribute('aria-label', 'Name of the step');

  box.replaceChildren(
    el('h3', { textContent: `Step ${index + 1} of ${flat.length}` }),
    name,
    formGroup(stackRow('Kind', kind)),
    ...own,
    el('h4', { textContent: 'Where the Ticket Goes from Here' }),
    ...(alone ? [] : [hint(`This goes for all ${column.steps.length} steps that run side by side here. The ticket moves when every one of them is done. If one or more are not satisfied, it takes the "not satisfied" way once, with what each of them found.`)]),
    formGroup(
      stackRow('When satisfied', done),
      stackRow('When not satisfied', back, hint(`Not satisfied means: ${unsatisfied}. Going back to an earlier step counts as a send-back (at most ${pipelineMaxReturns} per ticket, see "Start"); going on to a later step does not.`)),
    ),
    el('h4', { textContent: 'Its Place' }),
    formGroup(
      stackRow('This step runs', beside, hint(step.kind === 'code' ? 'A code step always runs by itself: two steps cannot change the code at the same time.' : 'Steps side by side work on the same code at the same time, each in a harness container of its own.')),
    ),
    ...(waits ? [hint('"Tickets worked on at the same time" in Settings is 1, so for now steps side by side are done one after the other. Raise it to have them run at the same time.')] : []),
    el(
      'div',
      { className: 'actions' },
      button('Move Left', 'Move this step one place to the left', () => movePipelineStep(step.id, { at: alone ? number - 1 : number }), alone && number === 0),
      button('Move Right', 'Move this step one place to the right', () => movePipelineStep(step.id, { at: alone ? number + 2 : number + 1 }), alone && last),
      el('span', { className: 'spacer' }),
      button('Remove Step', 'Remove this step from the pipeline', () => {
        pipelineColumns = removeStep(pipelineColumns, step.id);
        pipelineSelected = null;
        renderPipeline();
      }, only, 'danger'),
    ),
  );
  if (focus) box.querySelector(`[name=${focus}]`)?.focus();
}

/** Says whether there are changes to save, and what is wrong with the draft as it stands. */
function renderPipelineStatus() {
  $('#pipeline-dirty').hidden = !pipelineChanged();
  const flat = fromColumns(pipelineColumns);
  const stages = pipelineColumns.length;
  $('#pipeline-summary').textContent = `${flat.length} step${flat.length === 1 ? '' : 's'}${stages === flat.length ? '' : `, ${stages} stage${stages === 1 ? '' : 's'}`}`;
  const lines = [
    ...flat.flatMap((step, index) => (stepGaps(step).length > 0 ? [{ text: `step ${index + 1}: still needs ${stepGaps(step).join(' and ')}` }] : [])),
    ...shapeProblems(flat).map((problem) => ({ text: problem.message, warning: problem.warning })),
  ];
  $('#pipeline-problems').replaceChildren(...lines.map((line) => el('li', { className: line.warning ? 'warning' : 'problem', textContent: line.text })));
}

/** Draws the whole editor from the draft. `focus` names the field of the step's settings to put the cursor in. */
function renderPipeline(focus = null) {
  renderPipelineFlow();
  renderPipelineInspector(focus);
  renderPipelineStatus();
}

function selectPipelineStep(id) {
  pipelineSelected = id;
  renderPipeline();
}

/** Adds an empty step where `to` says (see addStep in pipeline.js) and opens its settings. */
function addPipelineStep(to) {
  const added = addStep(pipelineColumns, { name: '', kind: 'analyse', prompt: '', command: '', url: '', tool: '', model: '' }, to);
  if (!added.id) return;
  pipelineColumns = added.columns;
  pipelineSelected = added.id;
  renderPipeline('name');
}

/** Moves a step where `to` says (see moveStep in pipeline.js), and says so if it cannot go there. */
function movePipelineStep(id, to) {
  const moved = moveStep(pipelineColumns, id, to);
  if (moved === pipelineColumns && to.column !== undefined) toast('A code step runs by itself: it cannot stand side by side with other steps.', 'error');
  pipelineColumns = moved;
  pipelineDragged = null;
  renderPipeline();
}

const projectSettingsPath = (name) => `/api/projects/${encodeURIComponent(name)}/settings`;

/**
 * Fills the editor with the shared pipeline or with the one of the project it
 * was opened for. A project without a pipeline of its own shows the shared
 * steps as a starting point; saving then gives it its own copy.
 */
async function loadPipelineEditor(scope) {
  let pipeline;
  let own = false;
  if (scope === 'project') {
    const settings = await api('GET', projectSettingsPath(state.pipelineProject));
    own = settings.pipeline !== null;
    pipeline = settings.pipeline ?? settings.shared.pipeline;
  } else {
    pipeline = await api('GET', '/api/harness/pipeline');
  }
  state.pipelineScope = scope;
  pipelineColumns = toColumns(pipeline.steps);
  pipelineMaxReturns = pipeline.max_returns;
  pipelineQuestions = pipeline.questions;
  pipelineGeneral = pipeline.general_prompt;
  pipelineSelected = null;
  $('#pipeline-scope').value = scope;
  $('#pipeline-scope').options[1].textContent = `Only ${state.pipelineProject}`;
  $('#pipeline-scope-field').hidden = state.pipelineProject === '';
  $('#pipeline-reset').hidden = scope === 'project';
  $('#pipeline-unset').hidden = !own;
  $('#pipeline-scope-hint').hidden = state.pipelineProject === '';
  $('#pipeline-scope-hint').textContent =
    scope === 'shared'
      ? 'These steps apply to every project that has no pipeline of its own.'
      : own
        ? `The project "${state.pipelineProject}" has its own pipeline. Other projects are not affected by changes here.`
        : `The project "${state.pipelineProject}" uses the shared pipeline, shown here. Change it and press Save to give this project its own.`;
  pipelineView.hidden = false;
  document.body.classList.add('editing-pipeline');
  pipelineSavedText = pipelineText();
  renderPipeline();
}

/** Opens the editor in place of the board. */
async function openPipeline() {
  if (!pipelineView.hidden) return;
  pipelineError(null);
  if (!(await mayLeaveTicket())) return;
  try {
    state.pipelineProject = state.projects.current;
    // The list of models a step can choose from comes from the settings. Without them the editor still works, with less to offer.
    const [config, stats] = await Promise.all([api('GET', '/api/harness/config').catch(() => null), api('GET', '/api/harness/stats').catch(() => null)]);
    pipelineContext = { config, models: stats?.models ?? [] };
    // Open on the project's own pipeline if it has one, else on the shared one.
    const own = state.pipelineProject !== '' && (await api('GET', projectSettingsPath(state.pipelineProject))).pipeline !== null;
    if (state.open) closePanel();
    hideFloating();
    await loadPipelineEditor(own ? 'project' : 'shared');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** Asks whether changes to the pipeline that are not saved may be lost. Resolves to true if there are none, or the human says so. */
async function mayDropPipelineChanges(title) {
  return !pipelineChanged() || confirmAlert({ title, message: 'The pipeline has changes that are not saved. They will be lost.', confirm: 'Discard Changes', danger: true });
}

/** Goes back to the board. With changes that are not saved it asks first; resolves to false if the human stays. */
async function closePipeline() {
  if (pipelineView.hidden) return true;
  if (!(await mayDropPipelineChanges('Leave the pipeline without saving?'))) return false;
  pipelineView.hidden = true;
  document.body.classList.remove('editing-pipeline');
  return true;
}

/** Saves the steps (null: back to the default, or for a project back to the shared pipeline) in the scope the editor shows. */
async function savePipeline(steps) {
  pipelineError(null);
  try {
    if (state.pipelineScope === 'project') {
      await api('PATCH', projectSettingsPath(state.pipelineProject), { pipeline: steps === null ? null : { steps, max_returns: pipelineMaxReturns, questions: pipelineQuestions, general_prompt: pipelineGeneral } });
    } else {
      await api('PUT', '/api/harness/pipeline', steps === null ? { steps } : { steps, max_returns: pipelineMaxReturns, questions: pipelineQuestions, general_prompt: pipelineGeneral });
    }
    const chosen = pipelineColumns.flatMap((column) => column.steps).findIndex((step) => step.id === pipelineSelected);
    await loadPipelineEditor(state.pipelineScope);
    // The step whose settings were open stays open.
    if (steps !== null && chosen >= 0) selectPipelineStep(pipelineColumns.flatMap((column) => column.steps)[chosen]?.id ?? null);
    refreshHarness();
    return true;
  } catch (err) {
    pipelineError(err.message);
    return false;
  }
}

// --- Timings ---------------------------------------------------------------------

/** Shows, per pipeline step, how often it ran, how long it took and how its runs ended. */
async function showStats() {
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

// --- Harness settings ----------------------------------------------------------

const settingsDialog = $('#settings-dialog');
const settingsForm = $('#settings-form');
const variableForm = $('#variable-form');
const SETTINGS_FIELDS = ['delivery', 'llm_url', 'model', 'tool', 'timeout_minutes', 'base_branch', 'read_files', 'aider_args', 'budget_ticket_usd', 'budget_ticket_tokens', 'budget_day_usd', 'budget_day_tokens', 'retry_limit', 'history_chars', 'diff_chars', 'diff_parts'];
const NOTIFY_EVENTS = ['question', 'review', 'hold', 'stopped'];


/** One sentence on what was found at the local LLM address in the saved settings. */
function describeLlm(config) {
  const llm = config.llm;
  if (!llm) return { text: 'Leave empty to use a hosted model: fill in Model and add its API key below. Enter the address of a server on this computer (llama.cpp, Ollama, LM Studio…) and press Save to have its model detected.', tone: '' };
  if (llm.error) return { text: llm.error, tone: 'error' };
  const kind = llm.kind === 'ollama' ? 'an Ollama server' : 'an OpenAI-compatible server (llama.cpp, LM Studio or similar)';
  return { text: `Detected ${kind} offering ${llm.models.length} model${llm.models.length === 1 ? '' : 's'}. Aider will use: ${llm.model}`, tone: 'ok' };
}

function settingsError(message) {
  const box = $('#settings-error');
  box.textContent = message ?? '';
  box.hidden = !message;
  // It stands above the panes: bring it into view.
  if (message) settingsForm.scrollTop = 0;
}

/** Fills the settings dialog. `full` also resets the text fields (not wanted after a key change). */
function renderSettings(config, { full }) {
  $('#settings-repo-hint').textContent = config.projects_dir
    ? `These settings apply to every project. Each ticket is worked on in its own project's folder; projects are the git repositories directly inside ${config.projects_dir}, and you switch between them in the project list at the left.`
    : 'No projects folder is available to the launcher, so tickets have no folder to be worked on in. See the README.';
  if (full) for (const name of SETTINGS_FIELDS) settingsForm.elements[name].value = config[name];
  if (full) settingsForm.elements.merge_on_done.checked = config.merge_on_done;
  if (full) settingsForm.elements.require_ready.checked = config.require_ready;
  if (full) settingsForm.elements.dep_cache.checked = config.dep_cache;
  if (full) settingsForm.elements.max_parallel.value = config.max_parallel;
  settingsForm.elements.max_parallel.max = config.max_parallel_limit;
  $('#settings-parallel-hint').textContent =
    `1 means one ticket after the other. With more, each ticket gets a harness container of its own and they run side by side, up to ${config.max_parallel_limit} here ` +
    '(HARNESS_MAX_PARALLEL in .env). Every one of them uses your model at the same time: a local LLM server has to be able to serve that many requests at once, and a hosted model is billed for each.';
  if (full) settingsForm.elements.images.value = config.images;
  // What "automatic" amounts to with the model in use right now.
  $('#settings-images-status').textContent = !config.llm
    ? 'With a hosted model, Aider knows whether it accepts images and leaves them out if it does not. Videos are never passed on: Aider cannot send them.'
    : config.llm.model
      ? `Your LLM server says the model ${config.llm.model} ${config.llm.vision ? 'accepts images, so "automatic" shows them to it' : 'does not accept images, so "automatic" leaves them out'}. Videos are never passed on: Aider cannot send them.`
      : 'Whether the model accepts images is known once the LLM server answers. Videos are never passed on: Aider cannot send them.';

  $('#settings-budget-hint').textContent =
    'Per ticket: what the work on one ticket may use from the moment the harness takes it until it hands it over. A ticket that reaches it is put on hold after the step it is on; ' +
    'Resume in the ticket allows the same amount once more. Per 24 hours: what all tickets together may use; once reached, nothing new is started until earlier runs are more than 24 hours old. ' +
    'Dollars only count for models whose price the coding tool knows; for a model on your own computer use the token limits.';
  // Like a key, the GitHub token is stored but never sent back: an empty field means "leave it as it is".
  if (full) settingsForm.elements.github_token.value = '';
  if (full) settingsForm.elements.pr_ci_reject.checked = config.pr_ci_reject;
  $('#settings-github-status').textContent = config.github_token_set
    ? 'A token is stored (it is not shown again). Type another one to replace it, or a single "-" to remove it.'
    : 'No token is stored. Pull requests and the import of issues need one that may read and write the code and the pull requests of your repositories (a fine-grained token with "Contents" and "Pull requests" set to read and write, and "Issues" to read).';
  // The notification address is stored but never sent back: an empty field means "leave it as it is".
  if (full) settingsForm.elements.notify_url.value = '';
  if (full) for (const event of NOTIFY_EVENTS) settingsForm.elements[`notify_${event}`].checked = config.notify_events.includes(event);
  $('#settings-notify-status').textContent = config.notify_url_set
    ? 'An address is stored (it is not shown again). Type another one to replace it, or a single "-" to remove it. A message is a JSON POST with the fields event, title, message, text and ticket.'
    : 'No address is stored. Any service that takes a JSON POST will do; the message text is in the field "text", which chat services read. Leave empty for none.';
  $('#settings-notify-test').disabled = !config.notify_url_set;
  renderBrowserNotify();
  state.savedLlmUrl = config.llm_url;
  const llmStatus = describeLlm(config);
  $('#settings-llm-status').textContent = llmStatus.text;
  $('#settings-llm-status').className = `group-note hint ${llmStatus.tone}`;
  const models = config.llm?.models ?? [];
  const modelSelect = settingsForm.elements.llm_model;
  const modelChoice = full ? config.llm_model : modelSelect.value;
  const modelOptions = [el('option', { value: '', textContent: models.length ? `Automatic (${models[0]})` : 'Automatic (the first model the server reports)' })];
  modelOptions.push(...models.map((name) => el('option', { value: name, textContent: name })));
  if (config.llm_model && !models.includes(config.llm_model)) modelOptions.push(el('option', { value: config.llm_model, textContent: `${config.llm_model} (not offered right now)` }));
  modelSelect.replaceChildren(...modelOptions);
  modelSelect.value = modelChoice;
  $('#settings-llm-model-field').hidden = !config.llm_url;

  const list = $('#settings-variables');
  list.replaceChildren(
    ...config.variables.map((variable) => {
      const remove = el('button', { type: 'button', textContent: 'Remove' });
      remove.addEventListener('click', () => saveSettings({ variables: { [variable.name]: null } }, { full: false }));
      return el('div', { className: 'form-row' }, el('span', { className: 'row-label' }, el('code', { textContent: variable.name }), el('small', { textContent: variable.secret ? 'Stored. A stored key is never shown again.' : variable.value })), remove);
    }),
  );
  if (config.variables.length === 0) list.append(el('div', { className: 'form-row empty', textContent: 'None stored here yet.' }));
  $('#settings-env-hint').textContent = config.env_names.length ? `Also provided by the .env file on this machine: ${config.env_names.join(', ')}. Values stored here take precedence.` : '';
}

/** Shows what the current project sets differently from the settings of all projects. An empty field means "as for all". */
function renderProjectSettings(settings) {
  $('#project-settings-heading').textContent = `Only for ${settings.project}`;
  const form = $('#project-settings-form');
  for (const name of ['base_branch', 'read_files', 'aider_args']) {
    form.elements[name].value = settings[name] ?? '';
    form.elements[name].placeholder = settings.shared[name] ? `As for all projects: ${settings.shared[name]}` : 'As for all projects';
  }
  form.elements.delivery.value = settings.delivery ?? '';
}

// Settings is one window with a pane per subject, chosen from the row of symbols at its top.
const settingsTabs = [...document.querySelectorAll('#settings-tabs [role=tab]')];

function showSettingsPane(name) {
  for (const tab of settingsTabs) tab.setAttribute('aria-selected', String(tab.dataset.pane === name));
  for (const pane of settingsForm.children) if (pane.dataset.pane) pane.hidden = pane.dataset.pane !== name;
}

/** Opens Settings: on the pane named, or else on the one it was left on. */
async function openSettings(pane = null) {
  if (settingsDialog.open) return;
  hideFloating();
  settingsError(null);
  variableForm.reset();
  try {
    renderSettings(await api('GET', '/api/harness/config'), { full: true });
    // The pane of the project on screen is only there when there is one.
    const tab = $('#settings-tab-project');
    tab.hidden = state.projects.current === '';
    $('#project-settings-error').hidden = true;
    if (state.projects.current !== '') renderProjectSettings(await api('GET', projectSettingsPath(state.projects.current)));
    // It opens on the pane it was left on, as long as that one is still there.
    const chosen = settingsTabs.find((candidate) => candidate.getAttribute('aria-selected') === 'true' && !candidate.hidden);
    showSettingsPane(pane ?? chosen?.dataset.pane ?? 'general');
    settingsDialog.showModal();
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** Creates a new project (a repository folder). The server makes it the current project. */
async function createProject(event) {
  event.preventDefault();
  const form = $('#project-form');
  const name = form.elements.name.value.trim();
  const error = $('#project-error');
  error.hidden = true;
  try {
    await api('POST', '/api/harness/repos', { name });
    $('#project-dialog').close();
    if (state.open) closePanel();
    state.boardText = '';
    state.projectsText = '';
    toast(`Created the project "${name}". New tickets now go there.`);
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
  refresh();
}

/** The button that switches notifications in this browser on and off says which of the two it would do. */
function renderBrowserNotify() {
  const button = $('#settings-notify-browser');
  button.hidden = typeof Notification === 'undefined';
  if (button.hidden) return;
  button.textContent = browserNotifications() ? 'Stop Notifying Me in This Browser' : 'Notify Me in This Browser';
  button.title = 'Shows a notification on this computer while the board is open in a browser tab, also when you are looking at something else. Nothing leaves this computer for it.';
}

async function toggleBrowserNotify() {
  const on = !browserNotifications();
  try {
    if (on && (await Notification.requestPermission()) !== 'granted') return toast('The browser does not allow notifications for this page. Allow them in the browser\'s settings for this address.', 'error');
    localStorage.setItem(BROWSER_NOTIFY_KEY, on ? '1' : '0');
    if (on) new Notification('BotTheBuilder', { body: 'Notifications are on in this browser.' });
  } catch {
    toast('Notifications could not be switched on in this browser.', 'error');
  }
  return renderBrowserNotify();
}

async function saveSettings(changes, { full }) {
  settingsError(null);
  try {
    renderSettings(await api('PATCH', '/api/harness/config', changes), { full });
    refreshHarness();
    return true;
  } catch (err) {
    settingsError(err.message);
    return false;
  }
}

// The live log follows the harness by itself while its sheet is open: it is asked for again this often.
const LOG_REFRESH_MS = 1500;
let logTimer = null;
let logLoading = false; // a request for the live log is under way: the next tick waits for it

/** Whether the human has marked text in the log, to copy it. New text would take the marking away. */
function selectingInLog() {
  const selection = window.getSelection?.();
  return Boolean(selection) && !selection.isCollapsed && $('#logs-text').contains(selection.anchorNode);
}

/**
 * Puts text in the log. Freshly opened it shows its end, where the news is.
 * When it follows by itself it stays at its end if it was there, and where
 * the human has scrolled to if not.
 */
function showLogText(text, { follow = false } = {}) {
  const log = $('#logs-text');
  if (follow && log.textContent === text) return;
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  log.textContent = text;
  if (!follow || atEnd) log.scrollTop = log.scrollHeight;
}

function stopLogRefresh() {
  clearInterval(logTimer);
  logTimer = null;
}

/** Starts asking for the live log again and again, for as long as its sheet is open and the page is looked at. */
function startLogRefresh() {
  if (logTimer !== null) return;
  logTimer = setInterval(() => {
    if (!$('#logs-dialog').open || state.logSource !== null) return stopLogRefresh();
    if (!document.hidden) showHarnessLog({ auto: true });
    return undefined;
  }, LOG_REFRESH_MS);
}

/** Shows the stored output of one earlier harness run of a ticket. */
export async function showRunLog(itemId, run) {
  state.logSource = { itemId, run };
  stopLogRefresh(); // a stored log does not change
  $('#logs-slot-field').hidden = true;
  $('#logs-refresh').hidden = false;
  const dialog = $('#logs-dialog');
  if (!dialog.open) dialog.showModal();
  $('#logs-heading').textContent = `Log of #${itemId}, ${runTitle(run)}`;
  try {
    const res = await fetch(`/api/items/${itemId}/runs/${run.id}/log`);
    const text = await res.text();
    if (!res.ok) throw new Error(JSON.parse(text).error);
    $('#logs-status').textContent = `Started ${formatTime(run.started_at)}${run.seconds === null ? '' : `, ran for ${formatDuration(run.seconds)}`}. This is the stored output of that run, not the live harness.`;
    showLogText(text || 'This run printed nothing.');
  } catch (err) {
    $('#logs-status').textContent = `Could not load the log: ${err.message}`;
  }
}

/**
 * Shows the live log of the harness, and keeps it up to date from then on
 * (`auto` is one of those later looks). A later look changes nothing while
 * the human has text marked in the log, and does not move what they read.
 */
async function showHarnessLog({ auto = false } = {}) {
  const dialog = $('#logs-dialog');
  if (auto && (logLoading || state.logSource !== null || !dialog.open)) return;
  state.logSource = null;
  if (!auto) {
    if (!dialog.open) dialog.showModal();
    $('#logs-heading').textContent = 'Harness Log';
    // It refreshes by itself, so the button for that is not there.
    $('#logs-refresh').hidden = true;
    startLogRefresh();
  }
  logLoading = true;
  try {
    const harness = await api('GET', '/api/harness');
    // With several harness containers at work there are several logs: offer the choice, and keep it over a refresh.
    const atWork = (harness.workers ?? []).filter((ticket) => ticket.slot !== null);
    const select = $('#logs-slot');
    const chosen = atWork.some((ticket) => String(ticket.slot) === select.value) ? select.value : '';
    const choices = atWork.map((ticket) => ({ value: String(ticket.slot), textContent: `#${ticket.id} ${ticket.title} (step ${Math.min(ticket.step + 1, ticket.steps)}/${ticket.steps})` }));
    // The list is only drawn anew when it has changed, so that it does not close under the pointer.
    if (JSON.stringify(choices) !== JSON.stringify([...select.options].map((option) => ({ value: option.value, textContent: option.textContent })))) {
      select.replaceChildren(...choices.map((choice) => el('option', choice)));
      select.value = chosen || select.options[0]?.value || '';
    }
    $('#logs-slot-field').hidden = atWork.length < 2;
    const res = await fetch(`/api/harness/logs?tail=500${atWork.length > 1 ? `&slot=${select.value}` : ''}`);
    const text = await res.text();
    if (!res.ok) throw new Error(JSON.parse(text).error);
    // The sheet may have been closed, or given to a stored log, while the answer was on its way.
    if (state.logSource !== null || !dialog.open) return;
    const marked = auto && selectingInLog();
    $('#logs-status').textContent = [`Harness: ${describeHarness(harness).label}.`, harness.detail, marked ? 'Not refreshed while text in the log is selected.' : `Refreshes by itself every ${LOG_REFRESH_MS / 1000} seconds.`].filter(Boolean).join(' ');
    if (!marked) showLogText(text || 'No output yet. The harness has not been started, or its container was removed.', { follow: auto });
  } catch (err) {
    if (state.logSource === null) $('#logs-status').textContent = `Could not load the log: ${err.message}`;
  } finally {
    logLoading = false;
  }
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

/** Whether tickets are divided into projects here at all (there is at least one project folder, or tickets that carry a project). */
export function hasProjects() {
  return state.projects.projects.some((project) => project.name !== '');
}

// The project list: how wide it is and whether it is minimised are preferences of this browser, kept between visits.
const SIDEBAR_WIDTH_KEY = 'botthebuilder.sidebar-width';
const SIDEBAR_MINIMISED_KEY = 'botthebuilder.sidebar-minimised';
// Under this width there is no room for the list beside the toolbar and the board: only its rail is shown.
const narrowScreen = window.matchMedia('(max-width: 900px)');
try {
  state.sidebarLayout = storedLayout({ width: localStorage.getItem(SIDEBAR_WIDTH_KEY), minimised: localStorage.getItem(SIDEBAR_MINIMISED_KEY) });
} catch {
  // Private mode, or storage switched off: it starts as it comes.
}

/** Shows the panel at the left as `sidebarLayout` says. On a narrow screen it is always minimised: there is no room for more. */
function renderSidebar() {
  const sidebar = $('#sidebar');
  const minimised = state.sidebarLayout.minimised || narrowScreen.matches;
  sidebar.classList.toggle('minimised', minimised);
  // On the root element: the panel floats above the board, and the board and the toolbar start beside it.
  document.documentElement.style.setProperty('--sidebar-width', `${minimised ? SIDEBAR.rail : state.sidebarLayout.width}px`);
  const toggle = $('#sidebar-toggle');
  toggle.hidden = narrowScreen.matches;
  toggle.ariaExpanded = String(!minimised);
  toggle.title = `${minimised ? 'Show this panel in full' : 'Minimise this panel: only the initials of each project stay'} ([)`;
  toggle.ariaLabel = minimised ? 'Show this panel in full' : 'Minimise this panel';
  // The arrows are drawn for the blocks as they lie; they have moved with the panel.
  drawPipelineArrows();
  const edge = $('#sidebar-resize');
  edge.hidden = narrowScreen.matches;
  edge.ariaValueMin = String(SIDEBAR.min);
  edge.ariaValueMax = String(SIDEBAR.max);
  edge.ariaValueNow = String(minimised ? SIDEBAR.rail : state.sidebarLayout.width);
}

function setSidebar(layout, { remember = true } = {}) {
  state.sidebarLayout = layout;
  renderSidebar();
  if (!remember) return;
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(layout.width));
    localStorage.setItem(SIDEBAR_MINIMISED_KEY, layout.minimised ? 'yes' : 'no');
  } catch {
    // Not remembered, then.
  }
}

/** The names a ticket's project can be chosen from, as <option> elements. `always` is included even if unknown. */
export function projectOptions(always) {
  const names = state.projects.projects.map((project) => project.name);
  for (const name of [always, '']) if (name !== undefined && !names.includes(name)) names.push(name);
  return names.map((name) => el('option', { value: name, textContent: name === '' ? '(no project)' : name }));
}

async function unlock(event) {
  event.preventDefault();
  const form = $('#unlock-form');
  const error = $('#unlock-error');
  error.hidden = true;
  try {
    await api('POST', '/api/unlock', { key: form.elements.key.value.trim() });
    form.reset();
    $('#unlock-dialog').close();
    refresh();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

/** What is only there with a harness: the project list (also before there is a project), New Project, and planning. */
function renderHarnessDependents() {
  // The panel at the left always carries the name of the product; its project list is there once there are projects.
  $('#project-list').hidden = !hasProjects() && !state.harnessConfigured;
  $('#new-project').hidden = $('#project-list').hidden;
  // Planning needs a project to read, and the harness to do it.
  $('#plans-open').hidden = !state.harnessConfigured || state.projects.current === '';
}

async function refreshProjects() {
  const res = await fetch('/api/projects');
  if (res.status === 401) askForKey();
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  const text = await res.text();
  if (text === state.projectsText) return;
  state.projectsText = text;
  state.projects = JSON.parse(text);
  renderHarnessDependents();
  // One button per project. Minimised, only the initials are left of each.
  $('#projects').replaceChildren(
    ...projectEntries(state.projects).map((entry) =>
      el(
        'li',
        {},
        el(
          'button',
          { type: 'button', className: `project${entry.current ? ' current' : ''}${entry.missing ? ' missing' : ''}`, title: entry.title, ariaLabel: entry.title, ariaCurrent: entry.current ? 'true' : 'false', onclick: () => entry.current || switchProject(entry.name) },
          el('span', { className: `avatar hue-${entry.hue}`, textContent: entry.initials }),
          el('span', { className: 'project-name sidebar-label', textContent: entry.label }),
          el('span', { className: 'project-count sidebar-label', textContent: entry.missing ? 'folder missing' : String(entry.open) }),
        ),
      ),
    ),
  );
  // Follow-up tickets the agent proposed for the project on screen (for all, where there are no projects).
  const suggested = state.projects.projects.filter((project) => !hasProjects() || project.name === state.projects.current).reduce((sum, project) => sum + project.suggestions, 0);
  // Lessons an agent proposed for the project on screen wait for a decision: the button says how many.
  const proposed = state.projects.projects.filter((project) => project.name === state.projects.current).reduce((sum, project) => sum + (project.lessons ?? 0), 0);
  $('#lessons-count').textContent = proposed ? `${proposed} new` : '';
  $('#suggestions-open').hidden = suggested === 0;
  $('#suggestions-count').textContent = String(suggested);
  // Both wait behind the More button of the toolbar: a dot on it says that there is something new.
  const news = [suggested ? `${suggested} suggested ticket${suggested === 1 ? '' : 's'}` : '', proposed ? `${proposed} proposed lesson${proposed === 1 ? '' : 's'}` : ''].filter(Boolean);
  $('#more-open').classList.toggle('has-news', news.length > 0);
  $('#more-open').title = news.length > 0 ? `More: ${news.join(' and ')} to look at` : 'More';
  renderBoardTitle();
  // The project field of the open ticket offers the same names.
  const field = itemForm.elements.project;
  const chosen = field.value;
  field.replaceChildren(...projectOptions(state.open?.detail?.project ?? state.projects.current));
  field.value = chosen;
}

// --- Suggested follow-up tickets -----------------------------------------------

/** Lists the agent's suggestions for the project on screen, each with "Add to Backlog" and "Discard". */
// --- Replays and lessons ---------------------------------------------------------

/** Shows the open ticket beside its replays: what each took. */
export async function loadComparison(id) {
  const tool = $('#replay-tool');
  if (tool.options.length === 0) tool.replaceChildren(el('option', { value: '', textContent: 'As the pipeline says' }), ...Object.entries(TOOL_LABELS).map(([value, textContent]) => el('option', { value, textContent: textContent.split(' (')[0] })));
  let family = [];
  try {
    family = await api('GET', `/api/items/${id}/compare`);
  } catch {
    // The comparison is an extra; the ticket is shown without it.
  }
  if (state.open?.id !== id) return;
  const cell = (value) => el('td', { textContent: String(value) });
  $('#replay-table').hidden = family.length < 2;
  $('#replay-status').textContent =
    family.length < 2
      ? 'Have the same ticket done again with another coding tool or model, and compare. The copy lands in Backlog; its work is on a branch of its own.'
      : 'This ticket and its replays, side by side. Open each to read its changes.';
  $('#replay-table tbody').replaceChildren(
    ...family.map((entry) =>
      el(
        'tr',
        {},
        el('th', { scope: 'row', textContent: `#${entry.id}${entry.id === id ? ' (this one)' : ''}${entry.replay_of === null ? ' · original' : ''}` }),
        cell(entry.models.join(', ') || [entry.run_tool, entry.run_model].filter(Boolean).join(' ') || 'not run yet'),
        cell(`${entry.status}${entry.unresolved ? ' (not all steps satisfied)' : ''}`),
        cell(entry.runs),
        cell(entry.runs ? formatDuration(entry.seconds) : ''),
        cell(entry.sent_back),
        cell(entry.runs ? formatTokens(entry.tokens_sent + entry.tokens_received) : ''),
        cell(entry.cost_usd ? formatCost(entry.cost_usd) : ''),
      ),
    ),
  );
}

async function createReplay() {
  if (!state.open?.id) return;
  try {
    const copy = await api('POST', `/api/items/${state.open.id}/replay`, { tool: $('#replay-tool').value, model: $('#replay-model').value.trim() });
    toast(`Created #${copy.id} in Backlog: "${copy.title}". Move it to To Do to have it worked on.`);
    state.boardText = '';
    await refresh();
    loadComparison(state.open.id);
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** Shows the lessons of the current project: those in force, and those an agent proposed. */
async function showLessons() {
  const dialog = $('#lessons-dialog');
  let lessons;
  try {
    lessons = await api('GET', `/api/lessons?project=${encodeURIComponent(state.projects.current)}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const act = (text, change, primary = false) => {
    const button = el('button', { type: 'button', textContent: text, className: primary ? 'primary' : '' });
    button.addEventListener('click', async () => {
      try {
        await api('PATCH', `/api/lessons/${change.id}`, change.body);
      } catch (err) {
        toast(err.message, 'error');
      }
      state.projectsText = '';
      await refresh();
      showLessons();
    });
    return button;
  };
  const pending = lessons.filter((lesson) => lesson.status === 'pending');
  $('#lessons-list').replaceChildren(
    ...[...pending, ...lessons.filter((lesson) => lesson.status === 'active')].map((lesson) => {
      const proposed = lesson.status === 'pending';
      const reword = el('button', { type: 'button', textContent: 'Reword' });
      reword.addEventListener('click', async () => {
        const text = await askText({ title: 'The Lesson, in a Sentence or Two', value: lesson.text });
        if (text === null || text === '' || text === lesson.text) return;
        try {
          await api('PATCH', `/api/lessons/${lesson.id}`, { text });
        } catch (err) {
          toast(err.message, 'error');
        }
        showLessons();
      });
      return el(
        'li',
        {},
        el('p', { className: 'text', textContent: lesson.text }),
        el('p', { className: 'hint', textContent: `${proposed ? 'Proposed by the agent' : lesson.source === 'agent' ? 'Proposed by the agent, kept by you' : 'Written by you'}${lesson.item_id ? `, from #${lesson.item_id}` : ''}, ${formatTime(lesson.created_at)}${proposed ? '. Not in force until you keep it.' : ''}` }),
        el('div', { className: 'actions' }, ...(proposed ? [act('Keep', { id: lesson.id, body: { status: 'active' } }, true)] : []), reword, act(proposed ? 'Discard' : 'Remove', { id: lesson.id, body: { status: 'discarded' } })),
      );
    }),
  );
  if (lessons.length === 0) $('#lessons-list').append(el('li', { className: 'empty', textContent: 'None yet. Add one below, or state one when you reject a ticket.' }));
  if (!dialog.open) dialog.showModal();
  return undefined;
}

async function submitLesson(event) {
  event.preventDefault();
  const form = $('#lesson-form');
  const error = $('#lesson-error');
  error.hidden = true;
  try {
    await api('POST', '/api/lessons', { text: form.elements.text.value, project: state.projects.current });
    form.reset();
    showLessons();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

// --- Plans: a goal broken down into tickets -------------------------------------

const PLAN_STATUS = {
  pending: 'Waiting for the agent to start…',
  running: 'The agent is reading the project and writing the tickets…',
  failed: 'No proposal came of it.',
};

/** One proposed ticket of a plan, with a box to leave it out. */
function proposedTicket(ticket, position) {
  const needs = ticket.depends_on.length ? ` · after ${ticket.depends_on.map((other) => `ticket ${other}`).join(', ')}` : '';
  return el(
    'li',
    {},
    el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: true, value: String(position) }), el('strong', { textContent: ` ${position}. ${ticket.title}` })),
    el('p', { className: 'hint', textContent: `Priority ${ticket.priority}${needs}` }),
    el('p', { className: 'text', textContent: ticket.description || '(no description)' }),
    el('p', { className: 'text', textContent: ticket.acceptance_criteria ? `Acceptance criteria:\n${ticket.acceptance_criteria}` : '(no acceptance criteria)' }),
  );
}

/** Shows the plans of the current project: what is being written, what was proposed, what failed. */
async function showPlans() {
  const dialog = $('#plans-dialog');
  let plans;
  try {
    plans = await api('GET', `/api/plans?project=${encodeURIComponent(state.projects.current)}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  const act = (text, action, primary = false) => {
    const button = el('button', { type: 'button', textContent: text, className: primary ? 'primary' : '' });
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await action();
      } catch (err) {
        toast(err.message, 'error');
      }
      state.boardText = '';
      await refresh();
      showPlans();
    });
    return button;
  };
  $('#plans-list').replaceChildren(
    ...plans.map((plan) => {
      const tickets = el('ol', { className: 'suggestions' }, ...plan.tickets.map((ticket, index) => proposedTicket(ticket, index + 1)));
      const buttons = [];
      if (plan.status === 'ready') {
        buttons.push(
          act(
            'Create the Ticked Tickets',
            async () => {
              const skip = [...tickets.querySelectorAll('input[type=checkbox]')].filter((box) => !box.checked).map((box) => Number(box.value));
              const created = await api('POST', `/api/plans/${plan.id}/accept`, { skip });
              toast(`Created ${created.length} ticket${created.length === 1 ? '' : 's'} in Backlog, linked in the order they need.`);
            },
            true,
          ),
        );
      }
      if (plan.status === 'failed') buttons.push(act('Try Again', () => api('POST', `/api/plans/${plan.id}/retry`)));
      buttons.push(act(plan.status === 'ready' || plan.status === 'failed' ? 'Discard' : 'Cancel', () => api('DELETE', `/api/plans/${plan.id}`)));
      return el(
        'li',
        {},
        el('strong', { textContent: plan.goal.length > 300 ? `${plan.goal.slice(0, 297)}…` : plan.goal }),
        el('p', { className: plan.status === 'failed' ? 'form-error' : 'hint', textContent: plan.status === 'ready' ? `${plan.tickets.length} ticket${plan.tickets.length === 1 ? '' : 's'} proposed. Untick what you do not want.` : PLAN_STATUS[plan.status] }),
        ...(plan.status === 'failed' ? [el('p', { className: 'text', textContent: plan.error ?? '' })] : []),
        ...(plan.status === 'ready' ? [tickets] : []),
        el('div', { className: 'actions' }, ...buttons),
      );
    }),
  );
  if (!dialog.open) dialog.showModal();
  // While a proposal is being written, look again every few seconds.
  if (plans.some((plan) => ['pending', 'running'].includes(plan.status))) setTimeout(() => dialog.open && showPlans(), 4000);
  return undefined;
}

async function submitPlan(event) {
  event.preventDefault();
  const form = $('#plan-form');
  const error = $('#plan-error');
  error.hidden = true;
  try {
    await api('POST', '/api/plans', { goal: form.elements.goal.value, project: state.projects.current });
    form.reset();
    showPlans();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
}

async function showSuggestions() {
  const dialog = $('#suggestions-dialog');
  const list = $('#suggestions-list');
  let suggestions;
  try {
    suggestions = await api('GET', `/api/suggestions${hasProjects() ? `?project=${encodeURIComponent(state.projects.current)}` : ''}`);
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (suggestions.length === 0) {
    if (dialog.open) dialog.close();
    return undefined;
  }
  const decide = (text, action) => {
    const button = el('button', { type: 'button', textContent: text });
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await action();
      } catch (err) {
        toast(err.message, 'error');
      }
      state.projectsText = ''; // the count on the button has changed
      await refresh();
      showSuggestions();
    });
    return button;
  };
  list.replaceChildren(
    ...suggestions.map((suggestion) =>
      el(
        'li',
        {},
        el('strong', { textContent: suggestion.title }),
        el('p', { className: 'text', textContent: suggestion.description || '(no description)' }),
        el('p', { className: 'hint', textContent: `Suggested by ${suggestion.author}${suggestion.item_id ? ` while working on #${suggestion.item_id}` : ''}, ${formatTime(suggestion.created_at)}` }),
        el(
          'div',
          { className: 'actions' },
          decide('Add to Backlog', async () => {
            const created = await api('POST', `/api/suggestions/${suggestion.id}/accept`);
            toast(`Created #${created.id} in Backlog from the suggestion.`);
          }),
          decide('Discard', () => api('DELETE', `/api/suggestions/${suggestion.id}`)),
        ),
      ),
    ),
  );
  if (!dialog.open) dialog.showModal();
  return undefined;
}

/** Makes another project the current one: the board then shows its tickets, and new tickets go there. */
async function switchProject(name) {
  // The pipeline editor shows the pipeline of the project it was opened for: it is left first, and asks if there are changes.
  if (!(await closePipeline())) return refresh();
  // So is the ticket that is open: it belongs to the project being left.
  if (!(await mayLeaveTicket())) return refresh();
  try {
    await api('PATCH', '/api/harness/config', { repo: name });
    if (state.open) closePanel(); // the open ticket belongs to the project being left
    state.boardText = '';
  } catch (err) {
    toast(err.message, 'error');
  }
  return refresh();
}

export async function refresh() {
  try {
    await refreshProjects();
    const params = new URLSearchParams();
    if (state.filters.archived !== 'active') params.set('archived', state.filters.archived === 'archived' ? 'true' : 'all');
    // With projects, the board shows the tickets of the current one only.
    if (hasProjects()) params.set('project', state.projects.current);
    const res = await fetch(`/api/items${params.size ? `?${params}` : ''}`);
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    const text = await res.text();
    $('#offline').hidden = true;
    // Never rebuild the cards under an ongoing drag; dragend refreshes again.
    if (text !== state.boardText && state.draggingId === null) {
      state.boardText = text;
      state.items = JSON.parse(text);
      renderBoard();
    }
    await refreshPanel();
  } catch {
    // A locked board is not an unreachable one: the dialog that asks for the key says what is the matter.
    $('#offline').hidden = $('#unlock-dialog').open;
  }
  refreshHarness();
}

// ---------------------------------------------------------------------------
// Menus and popovers
// ---------------------------------------------------------------------------

export function hideFloating() {
  if (!state.floating) return;
  state.floating.hidden = true;
  state.floatingOpener?.setAttribute('aria-expanded', 'false');
  state.floating = null;
  state.floatingOpener = null;
  for (const node of board.querySelectorAll('.card.context')) node.classList.remove('context');
}

/** Shows `node` where `place` puts something of its size (see floating.js), and makes it the one that is open. */
function showFloating(node, place, opener = null) {
  hideFloating();
  node.hidden = false;
  const box = node.getBoundingClientRect();
  const { left, top } = place({ width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight });
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  state.floating = node;
  state.floatingOpener = opener;
  opener?.setAttribute('aria-expanded', 'true');
}

/** What can be chosen in a menu or reached in a popover right now, from top to bottom. */
function floatingStops(node) {
  return [...node.querySelectorAll('button, a, input, select')].filter((stop) => !stop.disabled && stop.closest('[hidden]') === null);
}

/** Makes a toolbar button open and close what hangs under it. Opened with the keyboard, its first item is under the hand. */
function floatUnder(button, node) {
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (state.floating === node) return hideFloating();
    showFloating(node, (size, viewport) => placeUnder(button.getBoundingClientRect(), size, viewport), button);
    if (event.detail === 0) floatingStops(node)[0]?.focus();
    return undefined;
  });
}

/** Archives a ticket, or brings an archived one back. */
async function toggleArchived(item) {
  const { id } = item;
  try {
    if (item.archived_at === null) {
      await api('POST', `/api/items/${id}/archive`);
      const stillShown = state.filters.archived !== 'active';
      if (!stillShown && state.open?.id === id) closePanel(); // its card is about to disappear from the board
      toast(stillShown ? `Archived #${id}` : `Archived #${id}. Set "Show" in Filters to "Archived Tickets" to see it again.`);
    } else {
      await api('POST', `/api/items/${id}/unarchive`);
      toast(`Unarchived #${id}; it is back in ${item.status}`);
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
}

/** Deletes a ticket, after asking: it cannot be undone. */
async function deleteTicket(id) {
  if (!(await confirmAlert({ title: `Delete ticket #${id}?`, message: 'Its comments and activity are deleted too. You can’t undo this.', confirm: 'Delete', danger: true }))) return;
  try {
    await api('DELETE', `/api/items/${id}`);
    if (state.open?.id === id) closePanel();
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
}

/**
 * The menu of a ticket, at `point` of the window: open it, move it to another
 * column, archive it, delete it. It holds what can be done with this ticket
 * now: an archived ticket does not move, so its menu has no columns.
 */
export function showCardMenu(item, point, byKey = false) {
  const menu = $('#card-menu');
  const archived = item.archived_at !== null;
  const entry = (label, symbol, action, className = '') => {
    const button = el('button', { type: 'button', className }, icon(symbol), label);
    button.setAttribute('role', 'menuitem');
    button.addEventListener('click', action);
    return el('li', {}, button);
  };
  const rule = () => el('li', {}, el('hr'));
  menu.replaceChildren(
    entry('Open', 'open', () => openItem(item.id)),
    ...(archived ? [] : [rule(), el('li', { className: 'menu-label', textContent: 'Move To' }), ...STATUSES.map((status) => entry(status, status === item.status ? 'check' : 'none', () => status === item.status || requestMove(item, status)))]),
    rule(),
    entry(archived ? 'Unarchive' : 'Archive', 'archive', () => toggleArchived(item)),
    entry('Delete…', 'trash', () => deleteTicket(item.id), 'danger'),
  );
  showFloating(menu, (size, viewport) => placeAt(point, size, viewport));
  board.querySelector(`.card[data-id="${item.id}"]`)?.classList.add('context');
  if (byKey) floatingStops(menu)[0]?.focus();
}

// A click on a menu item does its work and closes the menu; a press anywhere else closes whatever is open.
for (const menu of document.querySelectorAll('.menu')) {
  menu.addEventListener('click', (event) => {
    if (event.target.closest('button, a')) hideFloating();
  });
}
document.addEventListener('pointerdown', (event) => {
  if (state.floating && !state.floating.contains(event.target) && !state.floatingOpener?.contains(event.target)) hideFloating();
});
window.addEventListener('resize', hideFloating);

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

const onMac = /Mac|iPhone|iPad/.test(navigator.platform ?? '');

/** The list behind "?": made from the same table the keys are read from. */
function showShortcuts() {
  const keys = (list) => keyLabels(list, onMac).map((key) => el('kbd', { textContent: key }));
  $('#shortcuts-list').replaceChildren(
    ...SHORTCUTS.flatMap((shortcut) => [el('dt', { textContent: shortcut.label }), el('dd', {}, ...keys(shortcut.keys), ...(shortcut.also ? [el('span', { className: 'hint', textContent: 'or' }), ...keys(shortcut.also)] : []))]),
  );
  hideFloating();
  if (!$('#shortcuts-dialog').open) $('#shortcuts-dialog').showModal();
}

/** Moves to the next ticket in the direction of an arrow key, from the one the human is on. */
function moveToCard(direction) {
  const columns = [...board.children].map((column) => [...column.querySelectorAll('.card')].map((node) => Number(node.dataset.id)));
  const focused = document.activeElement?.closest?.('.card');
  const next = nextCard(columns, focused ? Number(focused.dataset.id) : (state.open?.id ?? null), direction);
  const node = next === null ? null : board.querySelector(`.card[data-id="${next}"]`);
  node?.focus();
  node?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

const KEY_ACTIONS = {
  new: openNewItem,
  search: () => {
    $('#search').focus();
    $('#search').select();
  },
  settings: () => state.harnessConfigured && openSettings(),
  pipeline: () => state.harnessConfigured && (pipelineView.hidden ? openPipeline() : closePipeline()),
  shortcuts: showShortcuts,
  sidebar: () => narrowScreen.matches || setSidebar({ ...state.sidebarLayout, minimised: !state.sidebarLayout.minimised }),
  // The button is pressed, not the form sent, so that a field that is not filled in is pointed at as with the mouse.
  save: () => (pipelineView.hidden ? $('#save-item') : $('#pipeline-save')).click(),
  comment: () => $('#comment-submit').click(),
  close: () => {
    // What was opened last goes first: a menu or popover, then the ticket.
    const opener = state.floatingOpener;
    if (state.floating) {
      hideFloating();
      opener?.focus();
    } else leavePanel();
  },
};

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return;
  // In an open menu the arrow keys go from item to item.
  if (state.floating?.classList.contains('menu') && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    const stops = floatingStops(state.floating);
    const at = stops.indexOf(document.activeElement);
    const to = { ArrowDown: (at + 1) % stops.length, ArrowUp: (at <= 0 ? stops.length : at) - 1, Home: 0, End: stops.length - 1 }[event.key];
    stops[to]?.focus();
    event.preventDefault();
    return;
  }
  const target = event.target;
  const typing = typeof target.closest === 'function' && (target.closest('input, textarea, select') !== null || target.isContentEditable === true);
  const action = shortcutFor(event, {
    typing,
    dialog: document.querySelector('dialog[open]') !== null,
    floating: state.floating !== null,
    panel: state.open !== null,
    pipeline: !pipelineView.hidden,
    commenting: target === $('#comment-body'),
  });
  if (!action) return;
  event.preventDefault();
  if (action.startsWith('move-')) moveToCard(action.slice(5));
  else KEY_ACTIONS[action]?.();
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

$('#new-item').addEventListener('click', openNewItem);
$('#import-items').addEventListener('click', openImport);
$('#import-cancel').addEventListener('click', () => importDialog.close());
importForm.addEventListener('submit', submitImport);
$('#panel-close').addEventListener('click', leavePanel);
for (const tab of panelTabs) tab.addEventListener('click', () => showPanelTab(tab.dataset.pane));
// A field that keeps the ticket from being saved may be on a tab that is not shown: show it, so the browser can point at it.
itemForm.addEventListener('invalid', () => showPanelTab('details'), true);

itemForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = {
    title: itemForm.elements.title.value,
    priority: Number(itemForm.elements.priority.value),
    description: itemForm.elements.description.value,
    acceptance_criteria: itemForm.elements.acceptance_criteria.value,
    blocked_by: parseTicketNumbers(itemForm.elements.blocked_by.value),
  };
  try {
    if (hasProjects()) fields.project = itemForm.elements.project.value;
    if (state.open.id === null) {
      const created = await api('POST', '/api/items', fields);
      // The files chosen while writing the ticket are stored now that it exists.
      const chosen = state.pendingFiles;
      state.pendingFiles = [];
      for (const file of chosen) {
        try {
          await uploadFile(created.id, file);
        } catch (err) {
          toast(err.message, 'error');
        }
      }
      await refresh();
      await openItem(created.id, { force: true });
      toast(matchesFilters(created, state.filters) ? `Created #${created.id} in Backlog` : `Created #${created.id} in Backlog (hidden by the current filters)`);
    } else {
      await api('PATCH', `/api/items/${state.open.id}`, fields);
      state.open.loaded = null; // take every field from the server again
      await refresh();
      toast('Saved');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
});

itemForm.elements.status.append(...STATUSES.map((status) => el('option', { value: status, textContent: status })));
itemForm.elements.status.addEventListener('change', async (event) => {
  const select = event.target;
  select.blur();
  if (state.open?.detail && select.value !== state.open.detail.status) await requestMove(state.open.detail, select.value);
  if (state.open?.detail) select.value = state.open.detail.status;
});

$('#harness-start').addEventListener('click', () => harnessAction('/api/harness/start'));
$('#harness-stop').addEventListener('click', () => harnessAction('/api/harness/stop'));
$('#harness-auto').addEventListener('change', (event) => harnessAction('/api/harness/auto-start', { enabled: event.target.checked }));
$('#harness-logs').addEventListener('click', () => showHarnessLog());
// Settings has three ways in: the gear at the foot of the panel at the left, the More menu, and the popover of the
// harness, which leads to the pane with what the harness works with by default.
$('#harness-settings').addEventListener('click', () => openSettings());
$('#settings-open').addEventListener('click', () => openSettings());
$('#harness-popover-settings').addEventListener('click', () => openSettings('general'));
$('#harness-pipeline').addEventListener('click', openPipeline);
$('#pipeline-close').addEventListener('click', closePipeline);
$('#pipeline-stats').addEventListener('click', showStats);
$('#stats-close').addEventListener('click', () => $('#stats-dialog').close());
$('#pipeline-reset').addEventListener('click', async () => {
  const reset = await confirmAlert({ title: 'Reset to the default steps?', message: 'Your steps are replaced with the default six-step pipeline.', confirm: 'Reset', danger: true });
  if (reset && (await savePipeline(null))) toast('Pipeline reset to the default steps.');
});
$('#pipeline-scope').addEventListener('change', async (event) => {
  pipelineError(null);
  // The other pipeline takes the place of this one: changes that are not saved would be gone.
  const wanted = event.target.value;
  if (!(await mayDropPipelineChanges('Show the other pipeline without saving?'))) {
    event.target.value = state.pipelineScope;
    return;
  }
  try {
    await loadPipelineEditor(wanted);
  } catch (err) {
    event.target.value = state.pipelineScope;
    pipelineError(err.message);
  }
});
$('#pipeline-save').addEventListener('click', async () => {
  if (await savePipeline(draftSteps())) toast('Pipeline saved. It applies from the next step that starts.');
});
// A click on the empty space around the blocks shows what applies to every step. (A click on a block or a button there is its own.)
$('#pipeline-canvas').addEventListener('click', (event) => {
  if (!event.target.closest('.pipe-block, .pipe-add, .pipe-end')) selectPipelineStep(null);
});
// The arrows are drawn for the blocks as they lie; when the window changes, so do they.
window.addEventListener('resize', drawPipelineArrows);
// Leaving the page with changes that are not saved: the browser asks.
window.addEventListener('beforeunload', (event) => {
  if (pipelineChanged() || panelUnsaved()) event.preventDefault();
});
$('#pipeline-unset').addEventListener('click', async () => {
  const remove = await confirmAlert({ title: `Remove the pipeline of ${state.pipelineProject}?`, message: 'Its tickets then go through the pipeline shared by all projects.', confirm: 'Remove', danger: true });
  if (remove && (await savePipeline(null))) {
    toast(`The project "${state.pipelineProject}" uses the shared pipeline again.`);
  }
});
/** Saves what the pane "This Project" says for the project on screen. Returns whether it worked; if not, the pane says why. */
async function saveProjectSettings() {
  const form = $('#project-settings-form');
  const error = $('#project-settings-error');
  error.hidden = true;
  // An empty field means "as for all projects".
  const value = (name) => form.elements[name].value.trim() || null;
  try {
    renderProjectSettings(await api('PATCH', projectSettingsPath(state.projects.current), { base_branch: value('base_branch'), read_files: value('read_files'), aider_args: value('aider_args'), delivery: form.elements.delivery.value || null }));
    return true;
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
    showSettingsPane('project');
    return false;
  }
}
// Its fields are saved with the Save button of Settings; the Return key in one of them is not a way around that.
$('#project-settings-form').addEventListener('submit', (event) => event.preventDefault());
$('#settings-close').addEventListener('click', () => settingsDialog.close());
for (const tab of settingsTabs) tab.addEventListener('click', () => showSettingsPane(tab.dataset.pane));
// A field that keeps the settings from being saved may be on a pane that is not shown: show it, so the browser can point at it.
settingsForm.addEventListener('invalid', (event) => showSettingsPane(event.target.closest('[data-pane]')?.dataset.pane ?? 'general'), true);
$('#sidebar-toggle').addEventListener('click', () => setSidebar({ ...state.sidebarLayout, minimised: !state.sidebarLayout.minimised }));
// The right edge of the project list is dragged to resize it. While the pointer is held, the edge follows it;
// what it is left at is remembered when the pointer is let go.
$('#sidebar-resize').addEventListener('pointerdown', (event) => {
  const edge = event.currentTarget;
  edge.setPointerCapture(event.pointerId);
  document.body.classList.add('resizing-sidebar');
  const left = $('#sidebar').getBoundingClientRect().left;
  const follow = (move) => setSidebar(draggedLayout(move.clientX - left, state.sidebarLayout), { remember: false });
  const done = () => {
    edge.removeEventListener('pointermove', follow);
    document.body.classList.remove('resizing-sidebar');
    setSidebar(state.sidebarLayout);
  };
  edge.addEventListener('pointermove', follow);
  edge.addEventListener('pointerup', done, { once: true });
  edge.addEventListener('pointercancel', done, { once: true });
  event.preventDefault();
});
$('#sidebar-resize').addEventListener('keydown', (event) => {
  const next = keyedLayout(event.key, state.sidebarLayout);
  if (next === state.sidebarLayout) return;
  event.preventDefault();
  setSidebar(next);
});
$('#sidebar-resize').addEventListener('dblclick', () => setSidebar({ ...state.sidebarLayout, minimised: !state.sidebarLayout.minimised }));
narrowScreen.addEventListener('change', renderSidebar);
renderSidebar();
setInspectorWidth(state.inspectorSize, { remember: false });
$('#panel-resize').addEventListener('pointerdown', (event) => {
  const edge = event.currentTarget;
  edge.setPointerCapture(event.pointerId);
  document.body.classList.add('resizing-sidebar');
  const follow = (move) => setInspectorWidth(window.innerWidth - move.clientX, { remember: false });
  const done = () => {
    edge.removeEventListener('pointermove', follow);
    document.body.classList.remove('resizing-sidebar');
    setInspectorWidth(state.inspectorSize);
  };
  edge.addEventListener('pointermove', follow);
  edge.addEventListener('pointerup', done, { once: true });
  edge.addEventListener('pointercancel', done, { once: true });
  event.preventDefault();
});
$('#panel-resize').addEventListener('keydown', (event) => {
  // The edge is the left one: the left arrow makes the inspector wider.
  const step = { ArrowLeft: INSPECTOR.step, ArrowRight: -INSPECTOR.step }[event.key];
  if (!step) return;
  event.preventDefault();
  setInspectorWidth(state.inspectorSize + step);
});
$('#panel-resize').addEventListener('dblclick', () => setInspectorWidth(INSPECTOR.initial));
$('#new-project').addEventListener('click', () => {
  $('#project-form').reset();
  $('#project-error').hidden = true;
  $('#project-hint').textContent = `Creates a new folder${state.projects.projects_dir ? ` in ${state.projects.projects_dir}` : ''}: a git repository with a README and a first commit. The board switches to it, and its tickets are worked on there.`;
  $('#project-dialog').showModal();
});
$('#project-cancel').addEventListener('click', () => $('#project-dialog').close());
$('#project-form').addEventListener('submit', createProject);
settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = settingsForm.elements;
  // A new address of the model server is looked at when it is saved: what was found there is worth staying for.
  const serverChanged = fields.llm_url.value.trim() !== (state.savedLlmUrl ?? '');
  const saved = await saveSettings(
    {
      llm_url: fields.llm_url.value,
      // A different server has different models: fall back to automatic when the address changes.
      llm_model: fields.llm_url.value.trim() === (state.savedLlmUrl ?? '') ? fields.llm_model.value : '',
      model: fields.model.value,
      tool: fields.tool.value,
      timeout_minutes: Number(fields.timeout_minutes.value),
      max_parallel: Number(fields.max_parallel.value),
      budget_ticket_usd: Number(fields.budget_ticket_usd.value),
      budget_ticket_tokens: Number(fields.budget_ticket_tokens.value),
      budget_day_usd: Number(fields.budget_day_usd.value),
      budget_day_tokens: Number(fields.budget_day_tokens.value),
      retry_limit: Number(fields.retry_limit.value),
      history_chars: Number(fields.history_chars.value),
      diff_chars: Number(fields.diff_chars.value),
      diff_parts: Number(fields.diff_parts.value),
      delivery: fields.delivery.value,
      pr_ci_reject: fields.pr_ci_reject.checked,
      ...(fields.github_token.value.trim() === '' ? {} : { github_token: fields.github_token.value.trim() === '-' ? '' : fields.github_token.value.trim() }),
      // Empty: keep the stored address. "-": remove it.
      ...(fields.notify_url.value.trim() === '' ? {} : { notify_url: fields.notify_url.value.trim() === '-' ? '' : fields.notify_url.value.trim() }),
      notify_events: NOTIFY_EVENTS.filter((event) => fields[`notify_${event}`].checked),
      base_branch: fields.base_branch.value,
      read_files: fields.read_files.value,
      aider_args: fields.aider_args.value,
      merge_on_done: fields.merge_on_done.checked,
      require_ready: fields.require_ready.checked,
      dep_cache: fields.dep_cache.checked,
      images: fields.images.value,
    },
    { full: true },
  );
  // One Save for all panes: what the project on screen sets for itself goes with it.
  if (!saved || (state.projects.current !== '' && !(await saveProjectSettings()))) return;
  if (serverChanged && fields.llm_url.value.trim() !== '') {
    showSettingsPane('models');
    toast('Settings saved. The model server was looked at: see what was found under Models.');
    return;
  }
  settingsDialog.close();
  toast('Settings saved. They apply to work that starts from now on.');
});
variableForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const { name, value } = variableForm.elements;
  if (await saveSettings({ variables: { [name.value.trim()]: value.value } }, { full: false })) variableForm.reset();
});
$('#attach-add').addEventListener('click', () => $('#attach-input').click());
$('#attach-input').addEventListener('change', (event) => {
  addFiles([...event.target.files]);
  event.target.value = ''; // so that choosing the same file again is noticed
});
// A screenshot pasted while the panel is open, or files dropped onto it, are attached to the ticket in it.
document.addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.files ?? [])];
  if (!state.open || files.length === 0 || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  addFiles(files);
});
panel.addEventListener('dragover', (event) => {
  if ([...(event.dataTransfer?.types ?? [])].includes('Files')) event.preventDefault();
});
panel.addEventListener('drop', (event) => {
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length === 0) return;
  event.preventDefault();
  addFiles(files);
});
$('#suggestions-open').addEventListener('click', showSuggestions);
$('#plans-open').addEventListener('click', showPlans);
$('#diff-reject').addEventListener('click', () => {
  $('#diff-dialog').close();
  if (state.open?.detail) requestMove(state.open.detail, 'To Do');
});
$('#unlock-form').addEventListener('submit', unlock);
// The key cannot be skipped: Escape would only bring the dialog back at the next poll.
$('#unlock-dialog').addEventListener('cancel', (event) => event.preventDefault());
// Every pop-up closes when the dimmed area around it is clicked, as it does on Escape (so not the one for the key).
for (const dialog of document.querySelectorAll('dialog')) closeOnOutsideClick(dialog);
$('#lessons-open').addEventListener('click', showLessons);
$('#lessons-close').addEventListener('click', () => $('#lessons-dialog').close());
$('#lesson-form').addEventListener('submit', submitLesson);
$('#replay-create').addEventListener('click', createReplay);
$('#plans-close').addEventListener('click', () => $('#plans-dialog').close());
$('#plan-form').addEventListener('submit', submitPlan);
$('#suggestions-close').addEventListener('click', () => $('#suggestions-dialog').close());
$('#changes-load').addEventListener('click', loadChanges);
$('#changes-view').addEventListener('click', showDiff);
$('#diff-close').addEventListener('click', () => $('#diff-dialog').close());
$('#logs-refresh').addEventListener('click', () => (state.logSource ? showRunLog(state.logSource.itemId, state.logSource.run) : showHarnessLog()));
$('#logs-close').addEventListener('click', () => $('#logs-dialog').close());
// However the sheet is closed (Done, Escape, a click outside), the live log is not asked for any more.
$('#logs-dialog').addEventListener('close', stopLogRefresh);
$('#logs-slot').addEventListener('change', () => showHarnessLog());
$('#pull-open').addEventListener('click', async () => {
  if (!state.open?.id) return;
  const button = $('#pull-open');
  button.disabled = true;
  try {
    const published = await api('POST', `/api/items/${state.open.id}/pr`);
    toast(`Pull request #${published.pull.number} is open on GitHub and has the ticket's commits.`);
  } catch (err) {
    toast(err.message, 'error');
  }
  button.disabled = false;
  state.boardText = '';
  refresh();
});
$('#github-import').addEventListener('click', async () => {
  const error = $('#project-settings-error');
  error.hidden = true;
  try {
    const result = await api('POST', `/api/projects/${encodeURIComponent(state.projects.current)}/github/import`);
    toast(`${result.imported} issue${result.imported === 1 ? '' : 's'} of ${result.remote} imported into Backlog${result.skipped ? `; ${result.skipped} had a ticket already` : ''}.`);
    state.boardText = '';
    refresh();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
});
$('#settings-notify-browser').addEventListener('click', toggleBrowserNotify);
$('#settings-notify-test').addEventListener('click', async () => {
  try {
    await api('POST', '/api/harness/notify-test');
    toast('A test message was sent and accepted.');
  } catch (err) {
    toast(err.message, 'error');
  }
});
$('#digest-request').addEventListener('click', async () => {
  if (!state.open?.id) return;
  try {
    await api('POST', `/api/items/${state.open.id}/digest`);
    toast("The conversation is summarised when this ticket's next step starts.");
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
});

$('#digest-discard').addEventListener('click', async () => {
  if (!state.open?.id) return;
  try {
    await api('DELETE', `/api/items/${state.open.id}/digest`);
    toast('Done. The model is given the whole conversation.');
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
});

$('#hold-resume').addEventListener('click', async () => {
  if (!state.open?.id) return;
  try {
    await api('POST', `/api/items/${state.open.id}/resume`);
    toast('The ticket is off hold. The harness goes on with it when it has room.');
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
});

$('#harness-notice-close').addEventListener('click', dismissNotice);
floatUnder($('#filters-toggle'), filterForm);
filterForm.addEventListener('input', applyFilters);
filterForm.addEventListener('submit', (event) => event.preventDefault());
// The search field stands in the toolbar, outside the form it belongs to (form="filters"), so its typing is heard here.
$('#search').addEventListener('input', applyFilters);
$('#search').addEventListener('keydown', (event) => {
  // Escape in the search field leaves it; it does not close the ticket beside it.
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  event.target.blur();
});
$('#clear-filters').addEventListener('click', clearFilters);
$('#scope-clear').addEventListener('click', clearFilters);

$('#archive-item').addEventListener('click', () => {
  if (state.open?.detail) toggleArchived(state.open.detail);
});

// The alert and the sheet that asks for a text answer through the button that closes them.
$('#alert-cancel').addEventListener('click', () => $('#alert-dialog').close('cancel'));
$('#alert-confirm').addEventListener('click', () => $('#alert-dialog').close('ok'));
$('#text-cancel').addEventListener('click', () => $('#text-dialog').close('cancel'));
$('#text-form').addEventListener('submit', (event) => {
  event.preventDefault();
  $('#text-dialog').close('ok');
});
$('#shortcuts-open').addEventListener('click', showShortcuts);
$('#archive-done').addEventListener('click', archiveDone);
$('#shortcuts-close').addEventListener('click', () => $('#shortcuts-dialog').close());
floatUnder($('#more-open'), $('#more-menu'));
floatUnder($('#harness-state'), $('#harness-popover'));

$('#delete-item').addEventListener('click', async () => {
  if (state.open?.id != null) deleteTicket(state.open.id);
});

$('#approve').addEventListener('click', () => requestMove(state.open.detail, 'Done'));
$('#merge-now').addEventListener('click', async () => {
  if (!state.open?.detail) return;
  const button = $('#merge-now');
  button.disabled = true;
  try {
    await api('POST', `/api/items/${state.open.detail.id}/merge`);
    toast(`Merged the branch of #${state.open.detail.id}. Its files are now in the project folder.`);
  } catch (err) {
    if (!(await offerConflictFix(state.open.detail, err))) toast(err.message, 'error');
  }
  button.disabled = false;
  refresh();
});
$('#reject').addEventListener('click', () => requestMove(state.open.detail, 'To Do'));

commentForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api('POST', `/api/items/${state.open.id}/comments`, { body: commentForm.elements.body.value });
    commentForm.reset();
  } catch (err) {
    toast(err.message, 'error');
  }
  refresh();
});

$('#move-cancel').addEventListener('click', () => moveDialog.close('cancel'));
moveForm.addEventListener('submit', (event) => {
  // A whitespace-only rejection comment passes `required`; stop it here.
  const comment = moveForm.elements.comment;
  if (comment.required && !comment.value.trim()) {
    event.preventDefault();
    comment.value = '';
    comment.reportValidity();
  }
});

buildBoard();
refresh();
setInterval(() => {
  if (!document.hidden) refresh();
}, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
