// The pipeline editor: the draft of the steps as blocks in columns, the settings of the chosen step, and
// loading and saving it.

import { addStep, arrowPath, arrows, automaticBack, canShare, findStep, fromColumns, moveStep, removeStep, setExit, shapeProblems, stageExits, stepGaps, storedStep, toColumns, updateStep } from '../pipeline.js';
import { OTHER_MODEL, modelChoices } from '../models.js';
import { $, api, confirmAlert, el, icon, toast } from './dom.js';
import { refreshHarness } from './harness.js';
import { closePanel, mayLeaveTicket } from './inspector.js';
import { hideFloating } from './menus.js';
import { state } from './state.js';

// --- Pipeline editor -----------------------------------------------------------

// The coding tools a model step can be done with, as the server names them.
export const TOOL_LABELS = {
  aider: 'Aider (the model proposes the changes in one go)',
  claude: 'Claude Code (works on its own: reads, runs commands, tries again)',
  custom: 'The agent command of this machine (HARNESS_AGENT_CMD)',
};

export const pipelineView = $('#pipeline-view');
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

export function pipelineError(message) {
  const box = $('#pipeline-error');
  box.textContent = message ?? '';
  box.hidden = !message;
}

/** The draft as the list of steps that is saved. */
export const draftSteps = () => fromColumns(pipelineColumns).map(storedStep);
const pipelineText = () => JSON.stringify({ steps: draftSteps(), max_returns: pipelineMaxReturns, questions: pipelineQuestions, general_prompt: pipelineGeneral });
export const pipelineChanged = () => !pipelineView.hidden && pipelineText() !== pipelineSavedText;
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
export function drawPipelineArrows() {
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

export function selectPipelineStep(id) {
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

export const projectSettingsPath = (name) => `/api/projects/${encodeURIComponent(name)}/settings`;

/**
 * Fills the editor with the shared pipeline or with the one of the project it
 * was opened for. A project without a pipeline of its own shows the shared
 * steps as a starting point; saving then gives it its own copy.
 */
export async function loadPipelineEditor(scope) {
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
export async function openPipeline() {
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
export async function mayDropPipelineChanges(title) {
  return !pipelineChanged() || confirmAlert({ title, message: 'The pipeline has changes that are not saved. They will be lost.', confirm: 'Discard Changes', danger: true });
}

/** Goes back to the board. With changes that are not saved it asks first; resolves to false if the human stays. */
export async function closePipeline() {
  if (pipelineView.hidden) return true;
  if (!(await mayDropPipelineChanges('Leave the pipeline without saving?'))) return false;
  pipelineView.hidden = true;
  document.body.classList.remove('editing-pipeline');
  return true;
}

/** Saves the steps (null: back to the default, or for a project back to the shared pipeline) in the scope the editor shows. */
export async function savePipeline(steps) {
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
