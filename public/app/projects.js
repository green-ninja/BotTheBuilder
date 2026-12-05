// The poll (`refresh`), the projects and the panel at the left that lists them, and the board key.

import { SIDEBAR, projectEntries, storedLayout } from '../sidebar.js';
import { renderBoard, renderBoardTitle } from './board.js';
import { $, api, askForKey, el, toast } from './dom.js';
import { refreshHarness } from './harness.js';
import { closePanel, itemForm, mayLeaveTicket, refreshPanel } from './inspector.js';
import { closePipeline, drawPipelineArrows } from './pipeline-editor.js';
import { state } from './state.js';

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
export const narrowScreen = window.matchMedia('(max-width: 900px)');
try {
  state.sidebarLayout = storedLayout({ width: localStorage.getItem(SIDEBAR_WIDTH_KEY), minimised: localStorage.getItem(SIDEBAR_MINIMISED_KEY) });
} catch {
  // Private mode, or storage switched off: it starts as it comes.
}

/** Shows the panel at the left as `sidebarLayout` says. On a narrow screen it is always minimised: there is no room for more. */
export function renderSidebar() {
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

export function setSidebar(layout, { remember = true } = {}) {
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

export async function unlock(event) {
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

/** Creates a new project (a repository folder). The server makes it the current project. */
export async function createProject(event) {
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
