// The board: its columns and cards, the filters, drag and drop, and moving a ticket, with the sheet that asks on
// a rejection or an approval.

import { DEFAULT_FILTERS, activeFilterCount, filterTokens, fullColumnIndex, matchesFilters } from '../filters.js';
import { stageOf, stagesOf } from '../pipeline.js';
import { readyProblems } from '../ready.js';
import { $, api, confirmAlert, el, toast } from './dom.js';
import { assigneeChip, assigneeRole, docsChecklist } from './format.js';
import { closePanel, docsChecked, openItem } from './inspector.js';
import { hideFloating, showCardMenu } from './menus.js';
import { hasProjects, refresh } from './projects.js';
import { state } from './state.js';

export const STATUSES = ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'];
export const board = $('#board');
export const moveDialog = $('#move-dialog');
export const moveForm = $('#move-form');
export const filterForm = $('#filters');

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

export function buildBoard() {
  for (const status of STATUSES) {
    const list = el('ol', { className: 'cards' });
    const column = el(
      'section',
      { className: 'column' },
      el('header', {}, el('span', { className: 'dot' }), el('h2', { textContent: status }), el('span', { className: 'count', textContent: '0' })),
      list,
    );
    column.dataset.status = status;
    column.addEventListener('dragover', onDragOver);
    column.addEventListener('dragleave', (event) => {
      if (!column.contains(event.relatedTarget)) clearDropMarker();
    });
    column.addEventListener('drop', onDrop);
    board.append(column);
  }
}

function card(item, isNext) {
  const meta = el(
    'div',
    { className: 'card-meta' },
    el('span', { className: 'badge priority', textContent: `P${item.priority}`, title: 'Priority (lower = sooner)' }),
    el('span', { className: 'card-id', textContent: `#${item.id}` }),
  );
  // Whose ticket it is: the agent that took it. It stays on the card through Review and Done.
  const assignee = item.assignee ?? item.claimed_by;
  if (assignee) meta.append(assigneeChip(assignee, `Assignee: ${assignee} ${assigneeRole(item)}`));
  if (isNext) {
    meta.append(el('span', { className: 'badge next', textContent: 'next', title: 'The agent will pick this item next' }));
  }
  if (item.status === 'To Do' && item.resume_step) {
    meta.append(el('span', { className: 'badge step', textContent: `starts at step ${item.resume_step + 1}`, title: 'You sent this ticket back to start again at this pipeline step, not at the first one' }));
  }
  if (item.attachment_count > 0) {
    meta.append(el('span', { className: 'badge files', textContent: `${item.attachment_count} file${item.attachment_count === 1 ? '' : 's'}`, title: 'Images or videos are attached to this ticket' }));
  }
  // A ticket that is still to be worked on and says too little for an agent to do it well.
  const lacking = ['Backlog', 'To Do'].includes(item.status) ? readyProblems(item) : [];
  if (lacking.length > 0) {
    meta.append(el('span', { className: 'badge blocked', textContent: 'needs detail', title: `An agent knows nothing but the ticket, and here ${lacking.join(', and ')}. Open the ticket and fill it in.` }));
  }
  if (item.hold_reason) {
    meta.append(el('span', { className: 'badge question', textContent: 'on hold', title: `The harness has set this ticket aside. ${item.hold_reason} Open the ticket and press Resume to let it go on.` }));
  }
  if (item.question_at) {
    meta.append(el('span', { className: 'badge question', textContent: 'needs your answer', title: 'The agent asked a question about this ticket and waits for your answer. Open the ticket and reply in a comment.' }));
  }
  if (item.blockers_open.length > 0 && item.status !== 'Done') {
    const waitsFor = item.blockers_open.map((id) => `#${id}`).join(', ');
    meta.append(el('span', { className: 'badge blocked', textContent: `blocked by ${waitsFor}`, title: `The agent does not take this ticket until ${waitsFor} ${item.blockers_open.length === 1 ? 'is' : 'are'} Done` }));
  }
  // Work in Review that the ticket is started on instead of waiting for it to be Done (a setting).
  if (item.builds_on.length > 0 && !['Backlog', 'Done'].includes(item.status)) {
    const on = item.builds_on.map((id) => `#${id}`).join(', ');
    const is = item.builds_on.length === 1 ? 'is' : 'are';
    meta.append(
      item.status === 'To Do'
        ? el('span', { className: 'badge files', textContent: `builds on ${on}`, title: `${on} ${is} in Review. The agent starts this ticket on top of that work instead of waiting until it is Done.` })
        : el('span', { className: 'badge files', textContent: `built on ${on}`, title: `The branch of this ticket was started on the work of ${on}, which ${is} not Done yet. Approve ${on} first.` }),
    );
  }
  if (item.status === 'In Progress' && item.claimed_by && item.pipeline_step !== null && state.pipelineSteps.length > 0) {
    const step = Math.min(item.pipeline_step, state.pipelineSteps.length - 1);
    const again = item.pipeline_returns > 0 ? `, sent back ${item.pipeline_returns}×` : '';
    // Several steps side by side: the ticket is on all of them, and leaves when each has reported.
    const beside = stagesOf(state.pipelineSteps)[stageOf(state.pipelineSteps, step)]?.steps ?? [step];
    if (beside.length > 1) {
      const reported = beside.filter((index) => item.stage_done?.[index] !== undefined).length;
      meta.append(el('span', { className: 'badge step', textContent: `steps ${beside[0] + 1}–${beside.at(-1) + 1}/${state.pipelineSteps.length}: ${beside.map((index) => state.pipelineSteps[index].name).join(' + ')} (${reported} of ${beside.length} done)${again}`, title: 'The pipeline steps this ticket is on. They run side by side; the ticket moves when all of them are done.' }));
    } else {
      meta.append(el('span', { className: 'badge step', textContent: `step ${step + 1}/${state.pipelineSteps.length}: ${state.pipelineSteps[step].name}${again}`, title: 'The pipeline step this ticket is on' }));
    }
  }
  // The pull request the work was published as, and how its checks stand.
  if (item.pull?.number && item.pull.state === 'open') {
    const checks = { passing: ' · checks pass', failing: ' · checks fail', pending: ' · checks running' }[item.pull.ci] ?? '';
    meta.append(el('span', { className: `badge ${item.pull.ci === 'failing' ? 'blocked' : 'files'}`, textContent: `PR #${item.pull.number}${checks}`, title: [item.pull.url, item.pull.note].filter(Boolean).join('\n') }));
  }
  if (item.merged_at) {
    meta.append(el('span', { className: 'badge merged', textContent: 'merged', title: "This ticket's branch was merged into the main branch; its files are in the project folder." }));
  }
  if (item.status === 'Review' && item.pipeline_unresolved) {
    meta.append(el('span', { className: 'badge unresolved', textContent: 'not all steps satisfied', title: 'A pipeline step wanted to send this ticket back again, but the limit was used up. See the comments marked NOT SATISFIED.' }));
  }
  // Archived cards only appear when the "Show" filter asks for them; they open but do not move.
  const archived = item.archived_at !== null;
  if (archived) meta.append(el('span', { className: 'badge archived', textContent: 'archived' }));
  const node = el(
    'li',
    { className: archived ? 'card archived' : 'card', draggable: !archived, tabIndex: 0 },
    el('div', { className: 'card-title', textContent: item.title }),
    meta,
  );
  node.dataset.id = item.id;
  if (item.status === 'Review') node.append(docsChecklist(item));
  if (state.open?.id === item.id) node.classList.add('selected');

  node.addEventListener('click', () => openItem(item.id));
  node.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') openItem(item.id);
  });
  // A right-click (or the menu key) offers what can be done with the ticket, where the pointer is.
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const box = node.getBoundingClientRect();
    const byKey = event.clientX === 0 && event.clientY === 0;
    showCardMenu(item, byKey ? { x: box.left + 24, y: box.top + 24 } : { x: event.clientX, y: event.clientY }, byKey);
  });
  node.addEventListener('dragstart', (event) => {
    state.draggingId = item.id;
    hideFloating();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(item.id));
    // Faded only after the browser has taken its picture of the card, so that the picture under the pointer is not.
    setTimeout(() => node.classList.add('dragging'));
  });
  node.addEventListener('dragend', () => {
    state.draggingId = null;
    node.classList.remove('dragging');
    clearDropMarker();
    refresh();
  });
  return node;
}

export function renderBoard() {
  // Same order the server uses for GET /api/agent/next: priority, then position.
  const next = state.items
    .filter((item) => item.status === 'To Do' && item.archived_at === null && item.blockers_open.length === 0)
    .sort((a, b) => a.priority - b.priority || a.position - b.position || a.id - b.id)[0];
  const shown = state.items.filter((item) => matchesFilters(item, state.filters));
  for (const column of board.children) {
    const total = state.items.filter((item) => item.status === column.dataset.status).length;
    const all = shown.filter((item) => item.status === column.dataset.status);
    // Archived cards go below the active ones, so the active ones keep the server's order.
    const inColumn = [...all.filter((item) => item.archived_at === null), ...all.filter((item) => item.archived_at !== null)];
    column.querySelector('.count').textContent = inColumn.length === total ? String(total) : `${inColumn.length} of ${total}`;
    column.querySelector('.cards').replaceChildren(...inColumn.map((item) => card(item, item.id === next?.id)));
  }
  renderBoardTitle();
  renderScope(shown.length);
  // "Archive Done Tickets" in the More menu is there while Done has tickets to archive.
  $('#archive-done').hidden = doneTickets().length === 0;
}

/** The tickets of the board that are Done and not archived yet. */
function doneTickets() {
  return state.items.filter((item) => item.status === 'Done' && item.archived_at === null);
}

/** Archives every ticket in Done, after asking. They leave the board, and nothing else about them changes. */
export async function archiveDone() {
  const done = doneTickets();
  if (done.length === 0) return;
  const many = done.length === 1 ? 'the ticket' : `the ${done.length} tickets`;
  if (!(await confirmAlert({ title: `Archive ${many} in Done?`, message: 'They leave the board. Set "Show" in Filters to "Archived Tickets" to see them again; an archived ticket can be unarchived.', confirm: 'Archive' }))) return;
  let archived = 0;
  for (const item of done) {
    try {
      await api('POST', `/api/items/${item.id}/archive`);
      archived += 1;
    } catch (err) {
      toast(`#${item.id}: ${err.message}`, 'error');
    }
  }
  if (state.open && done.some((item) => item.id === state.open.id) && state.filters.archived === 'active') closePanel();
  if (archived > 0) toast(`Archived ${archived} ticket${archived === 1 ? '' : 's'} from Done.`);
  refresh();
}

/** The toolbar says whose tickets the board shows, and how many there are. */
export function renderBoardTitle() {
  $('#board-title').textContent = hasProjects() ? (state.projects.current === '' ? 'No Project' : state.projects.current) : 'All Tickets';
  $('#board-count').textContent = `${state.items.length} ticket${state.items.length === 1 ? '' : 's'}`;
}

/**
 * Says which filters are in force, in a line under the toolbar and on the
 * Filters button, so that tickets are never missing from the board without a
 * visible reason. With no filter in force the line is not there.
 */
function renderScope(shownCount) {
  const tokens = filterTokens(state.filters);
  const filtering = tokens.length > 0;
  $('#scope').hidden = !filtering;
  $('#filter-summary').textContent = filtering ? `Showing ${shownCount} of ${state.items.length} tickets` : '';
  $('#filter-tokens').replaceChildren(...tokens.map((text) => el('span', { className: 'token', textContent: text })));
  $('#clear-filters').disabled = !filtering;
  // The search has its own field in the toolbar; the button stands for the filters behind it.
  const behind = activeFilterCount({ ...state.filters, text: '' });
  const button = $('#filters-toggle');
  button.classList.toggle('on', behind > 0);
  button.title = behind > 0 ? `Filters: ${behind} in force` : 'Filters';
}

/** Reads the search field and the filters and shows the matching tickets. (The filters are not kept: every visit starts unfiltered.) */
export function applyFilters() {
  const previous = state.filters.archived;
  state.filters = { ...DEFAULT_FILTERS, ...Object.fromEntries(new FormData(filterForm)) };
  renderBoard();
  // Archived tickets are only fetched when the "Show" filter asks for them.
  if (state.filters.archived !== previous) refresh();
}

export function clearFilters() {
  filterForm.reset();
  applyFilters();
}

// --- Drag and drop -----------------------------------------------------------

const dropMarker = el('li', { className: 'drop-marker' });

function clearDropMarker() {
  dropMarker.remove();
  for (const column of board.children) column.classList.remove('drop');
}

/** Index among the column's other active cards where a drop at height `y` lands. */
function dropIndex(column, y) {
  const cards = [...column.querySelectorAll('.card:not(.dragging):not(.archived)')];
  const index = cards.findIndex((node) => {
    const box = node.getBoundingClientRect();
    return y < box.top + box.height / 2;
  });
  return { cards, index: index === -1 ? cards.length : index };
}

function onDragOver(event) {
  if (state.draggingId === null) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const column = event.currentTarget;
  // The column the ticket would land in is lit, and a line shows where in it.
  for (const other of board.children) other.classList.toggle('drop', other === column);
  const { cards, index } = dropIndex(column, event.clientY);
  const before = cards[index] ?? null;
  if (dropMarker.nextElementSibling !== before || dropMarker.parentNode !== column.querySelector('.cards')) {
    column.querySelector('.cards').insertBefore(dropMarker, before);
  }
}

function onDrop(event) {
  if (state.draggingId === null) return;
  event.preventDefault();
  const column = event.currentTarget;
  const status = column.dataset.status;
  const { cards, index } = dropIndex(column, event.clientY);
  const item = state.items.find((candidate) => candidate.id === state.draggingId);
  state.draggingId = null;
  clearDropMarker();
  if (!item) return;
  // Filters may hide cards of this column, so translate the slot among the
  // visible cards into a position in the whole column.
  const columnIds = state.items
    .filter((other) => other.status === status && other.archived_at === null && other.id !== item.id)
    .map((other) => other.id);
  const visibleIds = cards.map((node) => Number(node.dataset.id));
  requestMove(item, status, fullColumnIndex(columnIds, visibleIds, index));
}

// --- Moving items --------------------------------------------------------------

/**
 * Moves an item, asking first where the workflow needs it: a rejection
 * (Review -> To Do) needs a comment, an approval (Review -> Done) reminds the
 * human to check the docs. The server enforces the rules either way; its
 * error message is shown as a toast if it refuses.
 */
export async function requestMove(item, status, position) {
  let comment;
  let restart_step;
  let lesson;
  if (item.status === 'Review' && status === 'To Do') {
    const rejection = await ask('reject', item);
    if (rejection === null) return refresh();
    ({ comment, restart_step, lesson } = rejection);
  } else if (item.status === 'Review' && status === 'Done') {
    const tickedInPanel = state.open?.id === item.id && docsChecked.checked;
    if (!tickedInPanel && (await ask('approve', item)) === null) return refresh();
  }
  try {
    const moved = await api('POST', `/api/items/${item.id}/move`, { status, position, comment, restart_step, lesson });
    if (lesson) toast('The lesson is kept: the model is given it at every step of this project from now on.');
    if (moved.merged_at && !item.merged_at) toast(`#${item.id} is done. Its branch was merged, so the files are now in the project folder.`);
  } catch (err) {
    if (!(await offerConflictFix(item, err))) toast(err.message, 'error');
  }
  return refresh();
}

/**
 * A merge that was refused because the ticket's branch conflicts with the
 * main branch is something the agent can put right. Asks the human whether to
 * send the ticket back for that; if yes, it goes to To Do with the conflict as
 * its instruction, to start again at the first code step. Returns whether the
 * error was dealt with here.
 */
export async function offerConflictFix(item, err) {
  if (!err.data?.conflict || !['Review', 'Done'].includes(item.status)) return false;
  const sendBack = await confirmAlert({
    title: `Send ticket #${item.id} back to resolve the conflict?`,
    message: `${err.message}\n\nThe ticket returns to To Do, and the agent merges the main branch into the ticket's branch.`,
    confirm: 'Send Back',
  });
  if (!sendBack) return false;
  const codeStep = state.pipelineSteps.findIndex((step) => step.kind === 'code');
  const comment = `The branch of this ticket could not be merged, because it conflicts with the main branch, which has changed since the ticket was started:\n\n${err.message}\n\nBring the ticket's branch up to date with the main branch and resolve the conflicts, keeping what both sides intended. Change nothing else.`;
  try {
    await api('POST', `/api/items/${item.id}/move`, { status: 'To Do', comment, restart_step: codeStep > 0 ? codeStep : undefined });
    toast(`#${item.id} was sent back to the agent to resolve the conflict.`);
  } catch (failure) {
    toast(failure.message, 'error');
  }
  return true;
}

/** Opens the reject/approve dialog. Resolves to { comment, restart_step } for a rejection, true for an approval, or null if cancelled. */
function ask(mode, item) {
  const reject = mode === 'reject';
  moveForm.reset();
  $('#move-heading').textContent = reject ? `Send #${item.id} Back to To Do` : `Approve #${item.id} and Move It to Done`;
  $('#move-docs').replaceChildren(docsChecklist(item));
  $('#move-comment-field').hidden = !reject;
  // A rejected ticket need not go through the whole pipeline again: the human says where it starts.
  const restart = moveForm.elements.restart;
  restart.replaceChildren(
    ...state.pipelineSteps.map((step, index) => el('option', { value: String(index), textContent: `Step ${index + 1}: ${step.name}${index === 0 ? ' (the whole pipeline again)' : ''}` })),
  );
  $('#move-restart-field').hidden = !reject || !state.harnessConfigured || state.pipelineSteps.length < 2;
  $('#move-lesson-field').hidden = !reject;
  // Notes the human made on lines of the changes go with a rejection, and are comment enough.
  const noted = reject && state.open?.id === item.id ? (state.open.detail?.notes ?? []).length : 0;
  $('#move-notes').hidden = noted === 0;
  $('#move-notes').textContent = noted === 0 ? '' : `Your ${noted} note${noted === 1 ? '' : 's'} on lines of the changes ${noted === 1 ? 'is' : 'are'} sent with this rejection, after the comment. With notes, the comment can be left empty.`;
  $('#move-check-field').hidden = reject;
  moveForm.elements.comment.required = reject && noted === 0;
  moveForm.elements.checked.required = !reject;
  $('#move-confirm').textContent = reject ? 'Send Back' : 'Move to Done';
  moveDialog.returnValue = '';
  moveDialog.showModal();
  return new Promise((resolve) => {
    moveDialog.addEventListener(
      'close',
      () => {
        if (moveDialog.returnValue !== 'ok') resolve(null);
        else if (!reject) resolve(true);
        else resolve({ comment: moveForm.elements.comment.value.trim(), restart_step: $('#move-restart-field').hidden ? undefined : Number(restart.value), lesson: moveForm.elements.lesson.value.trim() || undefined });
      },
      { once: true },
    );
  });
}
