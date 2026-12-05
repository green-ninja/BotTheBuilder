// Board UI. All ticket text is put on the page with textContent (never
// innerHTML), because titles, comments and file names may come from an agent.

import { matchesFilters } from './filters.js';
import { placeAt, placeUnder } from './floating.js';
import { closeOnOutsideClick } from './dismiss.js';
import { SHORTCUTS, keyLabels, nextCard, shortcutFor } from './shortcuts.js';
import { INSPECTOR, SIDEBAR, draggedLayout, keyedLayout, projectEntries, storedLayout } from './sidebar.js';
import { STATUSES, applyFilters, archiveDone, board, buildBoard, clearFilters, filterForm, moveDialog, moveForm, offerConflictFix, renderBoard, renderBoardTitle, requestMove } from './app/board.js';
import { loadChanges, showDiff } from './app/changes.js';
import { importDialog, importForm, openImport, submitImport } from './app/csv-import.js';
import { $, api, askForKey, askText, confirmAlert, el, icon, toast } from './app/dom.js';
import { formatCost, formatDuration, formatTime, formatTokens } from './app/format.js';
import { dismissNotice, harnessAction, refreshHarness, showStats } from './app/harness.js';
import { addFiles, closePanel, commentForm, itemForm, leavePanel, mayLeaveTicket, openItem, openNewItem, panel, panelTabs, panelUnsaved, parseTicketNumbers, refreshPanel, setInspectorWidth, showPanelTab, uploadFile } from './app/inspector.js';
import { showHarnessLog, showRunLog, stopLogRefresh } from './app/log.js';
import { TOOL_LABELS, closePipeline, draftSteps, drawPipelineArrows, loadPipelineEditor, mayDropPipelineChanges, openPipeline, pipelineChanged, pipelineError, pipelineView, savePipeline, selectPipelineStep } from './app/pipeline-editor.js';
import { NOTIFY_EVENTS, openSettings, saveProjectSettings, saveSettings, settingsDialog, settingsForm, settingsTabs, showSettingsPane, toggleBrowserNotify, variableForm } from './app/settings.js';
import { state } from './app/state.js';

const POLL_MS = 3000;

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
export function renderHarnessDependents() {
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
