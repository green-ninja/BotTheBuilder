// The inspector (the side panel): the fields of a ticket, its attachments and its harness runs, and how wide
// the panel is.

import { digestNote } from '../digest.js';
import { INSPECTOR, inspectorWidth, storedInspectorWidth } from '../sidebar.js';
import { board } from './board.js';
import { loadChanges, renderChanges } from './changes.js';
import { $, api, confirmAlert, el, toast } from './dom.js';
import { assigneeChip, assigneeRole, docsChecklist, formatDuration, formatTime, formatUsage, renderMarkdown } from './format.js';
import { loadComparison } from './lists.js';
import { showRunLog } from './log.js';
import { TOOL_LABELS } from './pipeline-editor.js';
import { hasProjects, projectOptions, refresh } from './projects.js';
import { state } from './state.js';

const FIELDS = ['title', 'priority', 'description', 'acceptance_criteria', 'project', 'blocked_by'];
export const panel = $('#panel');
export const itemForm = $('#item-form');
export const commentForm = $('#comment-form');
export const docsChecked = $('#docs-checked');
const ATTACHABLE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'];
const MAX_ATTACHMENTS = 10;

// ---------------------------------------------------------------------------
// Side panel
// ---------------------------------------------------------------------------

function fieldValues(source) {
  return Object.fromEntries(FIELDS.map((name) => [name, name === 'blocked_by' ? source.blocked_by.join(', ') : String(source[name])]));
}

/** The ticket numbers typed into "Blocked by": "3, #5 7" gives [3, 5, 7]. */
export function parseTicketNumbers(text) {
  return [...new Set((text.match(/\d+/g) ?? []).map(Number))];
}

function markSelected() {
  for (const node of board.querySelectorAll('.card')) {
    node.classList.toggle('selected', Number(node.dataset.id) === state.open?.id);
  }
}

/** What the Details tab says about the tickets a ticket waits for: whether they hold it back, or it is built on their work. */
function blockedText(detail) {
  const list = (ids) => ids.map((id) => `#${id}`).join(', ');
  const verb = (ids) => (ids.length === 1 ? 'is' : 'are');
  const { blockers_open: open, builds_on: on } = detail;
  if (open.length > 0) return `Blocked: the agent will not take this ticket until ${list(open)} ${verb(open)} Done.`;
  if (on.length === 0) return 'Not blocked any more: every ticket it waited for is Done.';
  if (['Backlog', 'To Do'].includes(detail.status)) return `Not blocked: ${list(on)} ${verb(on)} in Review, and the agent starts this ticket on top of that work.`;
  return `Built on the work of ${list(on)}, which ${verb(on)} not Done yet. Approve ${list(on)} first: this ticket's branch holds that work too. The changes shown for this ticket leave it out.`;
}

/**
 * Whether the inspector holds something the human typed and has not saved or
 * sent: changes to the fields of a ticket, a new ticket that was begun, or a
 * comment.
 */
export function panelUnsaved() {
  if (!state.open || panel.hidden) return false;
  if (commentForm.elements.body.value.trim() !== '') return true;
  const typed = (name) => itemForm.elements[name].value;
  if (state.open.id === null) return ['title', 'description', 'acceptance_criteria', 'blocked_by'].some((name) => typed(name).trim() !== '') || state.pendingFiles.length > 0;
  // A field shows line ends the way the browser writes them, whatever was stored.
  return Boolean(state.open.loaded) && FIELDS.some((name) => typed(name) !== state.open.loaded[name].replace(/\r\n?/g, '\n'));
}

/** Asks before what was typed in the inspector is thrown away. Resolves to true if nothing was, or the human says so. */
export async function mayLeaveTicket() {
  if (!panelUnsaved()) return true;
  return confirmAlert({
    title: state.open.id === null ? 'Discard the new ticket?' : `Discard your changes to ticket #${state.open.id}?`,
    message: 'What you typed and have not saved or sent will be lost.',
    confirm: 'Discard Changes',
    danger: true,
  });
}

/** Closes the inspector because the human wants to: it asks first if something would be lost. */
export async function leavePanel() {
  if (await mayLeaveTicket()) closePanel();
}

export function closePanel() {
  state.open = null;
  // The cursor does not stay behind in a field that is no longer there: the next key is a shortcut again.
  if (panel.contains(document.activeElement)) document.activeElement.blur();
  panel.hidden = true;
  markSelected();
}

function showPanel() {
  panel.hidden = false;
  markSelected();
}

// The inspector shows one part of the ticket at a time: its fields, the work on it, its comments or its activity.
export const panelTabs = [...document.querySelectorAll('#panel-tabs [role=tab]')];

export function showPanelTab(name) {
  for (const tab of panelTabs) tab.setAttribute('aria-selected', String(tab.dataset.pane === name));
  for (const pane of document.querySelectorAll('#panel .panel-body > [data-pane]')) pane.hidden = pane.dataset.pane !== name;
  // Each part starts at its top, also when the one before was read to its end.
  $('#panel .panel-body').scrollTop = 0;
}

export async function openNewItem() {
  if (!(await mayLeaveTicket())) return;
  state.open = { id: null };
  state.pendingFiles = [];
  renderPendingFiles();
  itemForm.reset();
  itemForm.elements.priority.value = '3';
  itemForm.elements.project.replaceChildren(...projectOptions(state.projects.current));
  itemForm.elements.project.value = state.projects.current; // a new ticket belongs to the project on screen
  $('#project-field').hidden = !hasProjects();
  $('#panel-heading').textContent = 'New Ticket';
  $('#save-item').textContent = 'Create';
  $('#save-item').classList.add('primary');
  $('#assignee-box').hidden = true;
  // A ticket that does not exist yet has fields and nothing else.
  for (const id of ['panel-tabs', 'status-field', 'archive-item', 'delete-item', 'approve', 'reject', 'review-box', 'blocked-status']) $(`#${id}`).hidden = true;
  showPanelTab('details');
  showPanel();
  itemForm.elements.title.focus();
}

/** Shows a ticket in the inspector. `force`: without asking about what was typed there (it has just been saved). */
export async function openItem(id, { force = false } = {}) {
  if (!force && panelUnsaved()) {
    // A click on the ticket that is open leaves what was typed alone; another ticket takes its place only if the human agrees.
    if (state.open.id === id || !(await mayLeaveTicket())) return;
  }
  try {
    const detail = await api('GET', `/api/items/${id}`);
    const another = state.open?.id !== id;
    state.open = { id, detail: null, loaded: null, changes: null, allChanges: false };
    state.pendingFiles = [];
    docsChecked.checked = false;
    commentForm.reset();
    renderChanges();
    renderPanel(detail);
    // A ticket that waits for the human's word opens on its comments: the question, or why it is on hold, is there.
    if (another) showPanelTab((detail.question_at || detail.hold_reason) && !detail.archived_at ? 'comments' : 'details');
    showPanel();
    // A ticket waiting for review is opened to be reviewed: fetch what it changes straight away.
    if (detail.status === 'Review' && state.harnessConfigured && !detail.archived_at && !detail.merged_at) loadChanges();
  } catch (err) {
    toast(err.message, 'error');
    refresh();
  }
}

/**
 * Shows `detail` in the panel. On a poll refresh, a field the human has
 * edited but not saved keeps its text; untouched fields follow the server.
 */
function renderPanel(detail) {
  const previous = state.open.detail;
  // The ticket's own project must be among the choices before the field is filled in.
  if (![...itemForm.elements.project.options].some((option) => option.value === detail.project)) itemForm.elements.project.replaceChildren(...projectOptions(detail.project));
  const fresh = fieldValues(detail);
  for (const name of FIELDS) {
    const field = itemForm.elements[name];
    if (!state.open.loaded || field.value === state.open.loaded[name]) field.value = fresh[name];
  }
  state.open.loaded = fresh;
  state.open.detail = detail;

  const archived = detail.archived_at !== null;
  $('#panel-heading').textContent = `Ticket #${detail.id} · ${detail.status}${archived ? ' · archived' : ''}`;
  $('#save-item').textContent = 'Save';

  // Assignee: the agent whose ticket this is, and every agent that has taken it before.
  const assignee = detail.assignee ?? detail.claimed_by;
  $('#assignee-box').hidden = false;
  $('#assignee').replaceChildren(...(assignee ? assigneeChip(assignee, '').childNodes : [el('span', { className: 'assignee-name unassigned', textContent: 'Unassigned' })]));
  $('#assignee-status').textContent = assignee ? assigneeRole(detail) : 'no agent has taken this ticket';
  const history = detail.assignments ?? [];
  $('#assignee-history').hidden = history.length === 0 || (history.length === 1 && history[0].agent === assignee);
  $('#assignee-history').textContent = `Taken by: ${history.map((entry) => `${entry.agent} (${formatTime(entry.at)})`).join(', then ')}.`;
  for (const id of ['panel-tabs', 'status-field', 'archive-item', 'delete-item']) $(`#${id}`).hidden = false;
  $('#project-field').hidden = !hasProjects();
  const projectField = itemForm.elements.project;
  if (![...projectField.options].some((option) => option.value === detail.project)) projectField.replaceChildren(...projectOptions(detail.project));
  $('#archive-item').textContent = archived ? 'Unarchive' : 'Archive';
  const status = itemForm.elements.status;
  status.disabled = archived; // an archived item must be unarchived before it can move
  if (document.activeElement !== status) status.value = detail.status;

  // A ticket in Review is there to be approved or rejected: those two stand at the foot of the inspector, and
  // Approve is the button the view is about. (Approve asks for the docs to be checked, unless the box here is ticked.)
  const inReview = detail.status === 'Review' && !archived;
  $('#review-box').hidden = !inReview;
  $('#approve').hidden = !inReview;
  $('#reject').hidden = !inReview;
  $('#save-item').classList.toggle('primary', !inReview);
  if (!inReview) docsChecked.checked = false;
  $('#review-docs').replaceChildren(docsChecklist(detail));

  // Delivery: whether the work on the ticket's branch has reached the main branch.
  const deliverable = !archived && (detail.status === 'Review' || detail.status === 'Done') && (detail.merged_at || detail.work_repo !== null || state.harnessConfigured);
  $('#delivery-box').hidden = !deliverable;
  const pull = detail.pull;
  $('#merge-now').hidden = Boolean(detail.merged_at) || Boolean(pull?.number);
  // A pull request on GitHub: where it is, how its checks stand, and the way to open one or try again.
  $('#pull-open').hidden = Boolean(detail.merged_at) || !state.harnessConfigured;
  $('#pull-open').textContent = pull?.number ? 'Push Again to the Pull Request' : 'Open Pull Request';
  $('#pull-status').hidden = !pull;
  $('#pull-link').hidden = !pull?.number;
  if (pull?.number) {
    $('#pull-link').href = pull.url;
    $('#pull-link').textContent = `Pull request #${pull.number}`;
  }
  const checks = { passing: 'its checks pass', failing: 'its checks fail', pending: 'its checks are running', none: 'the repository runs no checks' }[pull?.ci] ?? '';
  $('#pull-text').textContent = pull ? [pull.number ? [pull.state === 'open' ? 'is open on GitHub' : `is ${pull.state}`, checks].filter(Boolean).join('; ') : '', pull.note ?? ''].filter(Boolean).join('. ') : '';
  let delivery = "The work is on the ticket's branch. Moving the ticket to Done merges it into the main branch (unless that is switched off in Settings).";
  if (detail.merged_at) delivery = pull?.state === 'merged' ? `The pull request was merged on ${formatTime(detail.merged_at)}. Pull the main branch to have the work in the project folder.` : `The ticket's branch was merged on ${formatTime(detail.merged_at)}. Its files are in the project folder.`;
  else if (pull?.number) delivery = 'The work is a pull request on GitHub. Moving the ticket to Done merges the pull request there; merging it on GitHub moves the ticket to Done.';
  else if (detail.status === 'Done') delivery = "This ticket's work has not been merged: it is still only on the ticket's branch.";
  $('#delivery-status').textContent = delivery;

  // A question the agent asked: the next comment by the human is the answer.
  const asked = Boolean(detail.question_at) && !archived;
  $('#question-note').hidden = !asked;
  $('#comment-body').placeholder = asked ? 'Your answer to the agent' : 'Add a comment';
  $('#comment-submit').textContent = asked ? 'Answer' : 'Comment';

  const blockedStatus = $('#blocked-status');
  blockedStatus.hidden = detail.blocked_by.length === 0 && detail.builds_on.length === 0;
  blockedStatus.textContent = blockedText(detail);

  // Changes: what the ticket's branch changes. Only a ticket an agent can have worked on has any.
  $('#changes-box').hidden = !state.harnessConfigured || !['In Progress', 'Review', 'Done'].includes(detail.status);

  if (JSON.stringify(previous?.attachments) !== JSON.stringify(detail.attachments)) {
    $('#attachments').replaceChildren(...detail.attachments.map((attachment) => attachmentRow(detail.id, attachment)));
  }

  // Harness runs: one line per container that was started for this ticket.
  const runs = detail.runs ?? [];
  $('#runs-box').hidden = runs.length === 0;
  const ended = runs.filter((run) => run.seconds !== null);
  const sentBack = runs.filter((run) => run.outcome === 'sent_back').length;
  const spent = detail.spend?.total;
  $('#runs-summary').textContent = `${runs.length} run${runs.length === 1 ? '' : 's'}, ${formatDuration(ended.reduce((sum, run) => sum + run.seconds, 0))} in total${sentBack ? `, sent back ${sentBack}×` : ''}${spent ? formatUsage(spent, ', ') : ''}.`;
  // Replay: the same ticket done again with another tool or model, and the results side by side.
  $('#replay-box').hidden = archived || !state.harnessConfigured || !['Review', 'Done'].includes(detail.status);
  if (!$('#replay-box').hidden && previous?.id !== detail.id) loadComparison(detail.id);
  // On hold: the harness has set the ticket aside until the human says to go on.
  $('#hold-note').hidden = !detail.hold_reason || archived;
  $('#hold-text').textContent = detail.hold_reason ? `This ticket is on hold. ${detail.hold_reason} The harness works on other tickets meanwhile.` : '';
  if (JSON.stringify(previous?.runs) !== JSON.stringify(runs)) $('#runs').replaceChildren(...runs.map((run) => runRow(detail.id, run)));
  // The Work tab says so when it has nothing to show yet.
  $('#work-empty').hidden = ['changes-box', 'delivery-box', 'runs-box', 'replay-box'].some((id) => !$(`#${id}`).hidden);
  $('#comments-count').textContent = detail.comments.length > 0 ? String(detail.comments.length) : '';

  // A long conversation is given to the model as a summary of its older part. Say so, and let the human decide.
  const digest = digestNote(detail);
  $('#digest-box').hidden = !digest.text;
  $('#digest-text').textContent = digest.text;
  $('#digest-details').hidden = digest.summary === null;
  $('#digest-summary').textContent = digest.summary ?? '';
  $('#digest-request').hidden = !digest.canRequest;
  $('#digest-discard').hidden = !digest.canDiscard;
  $('#digest-discard').textContent = digest.discardLabel;
  if (JSON.stringify([previous?.comments, previous?.digest?.upto]) !== JSON.stringify([detail.comments, detail.digest?.upto])) {
    $('#comments').replaceChildren(
      ...detail.comments.map((comment) =>
        el(
          'li',
          { className: `${comment.author === 'human' ? 'comment' : 'comment from-agent'}${comment.id <= digest.upto ? ' summarised' : ''}` },
          el(
            'div',
            { className: 'byline' },
            el('strong', { textContent: comment.author }),
            el('time', { textContent: formatTime(comment.created_at) }),
            comment.id <= digest.upto
              ? el('span', { className: 'badge', textContent: comment.author === 'human' ? 'in the summary, and word for word' : 'in the summary', title: 'The model is not given this comment in full any more, but the summary of it.' })
              : '',
          ),
          el('div', { className: 'text markdown' }, ...renderMarkdown(comment.body)),
        ),
      ),
    );
    if (detail.comments.length === 0) $('#comments').append(el('li', { className: 'empty', textContent: 'No comments yet.' }));
  }
  if (JSON.stringify(previous?.activity) !== JSON.stringify(detail.activity)) {
    $('#activity').replaceChildren(
      ...detail.activity.toReversed().map((entry) =>
        el('li', {}, el('span', { textContent: describeActivity(entry) }), el('time', { textContent: formatTime(entry.created_at) })),
      ),
    );
  }
}

function describeActivity(entry) {
  const who = entry.actor;
  if (entry.action === 'created') return `${who} created the ticket in ${entry.to_status}`;
  if (entry.action === 'edited') return `${who} edited ${entry.detail}`;
  if (entry.action === 'comment') return `${who} commented`;
  if (entry.action === 'archived') return `${who} archived the ticket`;
  if (entry.action === 'unarchived') return `${who} unarchived the ticket`;
  return `${who} moved ${entry.from_status} → ${entry.to_status}${entry.detail ? ` (${entry.detail})` : ''}`;
}

// --- Attachments of a ticket -------------------------------------------------------

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A picture or a film, small, for the panel. `source` is a URL of this server, or of a file the human has just chosen. */
function preview(source, mime, name) {
  if (mime.startsWith('video/')) return el('video', { src: source, controls: true, preload: 'metadata', title: name });
  return el('img', { src: source, alt: name, loading: 'lazy' });
}

/** One stored attachment: a preview that opens the file, its name and size, and a button to remove it. */
function attachmentRow(itemId, attachment) {
  const url = `/api/items/${itemId}/attachments/${attachment.id}`;
  const remove = el('button', { type: 'button', textContent: 'Remove' });
  remove.addEventListener('click', async () => {
    if (!(await confirmAlert({ title: `Remove “${attachment.name}”?`, message: `It is deleted from ticket #${itemId}. You can’t undo this.`, confirm: 'Remove', danger: true }))) return;
    try {
      await api('DELETE', url);
    } catch (err) {
      toast(err.message, 'error');
    }
    refresh();
  });
  return el(
    'li',
    {},
    el('a', { href: url, target: '_blank', rel: 'noopener', className: 'thumb' }, preview(url, attachment.mime, attachment.name)),
    el('span', { className: 'file-name', textContent: attachment.name }),
    el('span', { className: 'file-size', textContent: attachment.source === 'agent' ? `${formatSize(attachment.size)} · screenshot by the harness, step ${(attachment.step ?? 0) + 1}` : formatSize(attachment.size) }),
    remove,
  );
}

/** The files chosen for a ticket that is still being written. */
function renderPendingFiles() {
  if (state.open?.id != null) return;
  $('#attachments').replaceChildren(
    ...state.pendingFiles.map((file, index) => {
      const remove = el('button', { type: 'button', textContent: 'Remove' });
      remove.addEventListener('click', () => {
        state.pendingFiles.splice(index, 1);
        renderPendingFiles();
      });
      const shown = preview(URL.createObjectURL(file), file.type, file.name);
      // A picture is drawn once and its temporary address can go; a film needs it for as long as it may be played.
      if (!file.type.startsWith('video/')) shown.addEventListener('load', () => URL.revokeObjectURL(shown.src), { once: true });
      return el('li', {}, el('span', { className: 'thumb' }, shown), el('span', { className: 'file-name', textContent: file.name }), el('span', { className: 'file-size', textContent: formatSize(file.size) }), remove);
    }),
  );
}

/** Sends one file to the server as an attachment of a ticket. The file is the request body. */
export async function uploadFile(itemId, file) {
  const res = await fetch(`/api/items/${itemId}/attachments?name=${encodeURIComponent(file.name || 'pasted')}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${file.name || 'The file'}: ${data?.error ?? `upload failed (${res.status})`}`);
  return data;
}

/** Files the human chose, pasted or dropped: stored at once for an existing ticket, kept for a new one until it is created. */
export async function addFiles(files) {
  const usable = [];
  for (const file of files) {
    if (ATTACHABLE.includes(file.type)) usable.push(file);
    else toast(`${file.name || 'That file'} cannot be attached: only PNG, JPEG, GIF and WebP images and MP4, MOV and WebM videos.`, 'error');
  }
  if (usable.length === 0 || !state.open) return;
  if (state.open.id === null) {
    const room = Math.max(0, MAX_ATTACHMENTS - state.pendingFiles.length);
    if (usable.length > room) toast(`A ticket can have at most ${MAX_ATTACHMENTS} attachments.`, 'error');
    state.pendingFiles.push(...usable.slice(0, room));
    renderPendingFiles();
    return;
  }
  const id = state.open.id;
  const button = $('#attach-add');
  button.disabled = true;
  $('#attach-add-label').textContent = 'Uploading…';
  for (const file of usable) {
    try {
      await uploadFile(id, file);
    } catch (err) {
      toast(err.message, 'error');
    }
  }
  button.disabled = false;
  $('#attach-add-label').textContent = 'Add…';
  refresh();
}

// --- Harness runs of a ticket ------------------------------------------------------

const RUN_OUTCOMES = {
  done: 'done',
  sent_back: 'sent the ticket back',
  question: 'asked you a question',
  failed: 'failed',
  stopped: 'stopped by you',
  no_progress: 'ended without progress',
  gone: 'the ticket was taken away meanwhile',
};

export function runTitle(run) {
  return `Step ${run.step + 1}${run.step_name ? `: ${run.step_name}` : ''}`;
}

/** Who did a run: "by aider (Claude Code, model name)", as far as it was recorded. The tool is named when it is not Aider. */
function runBy(run) {
  if (!run.agent) return '';
  const how = [run.tool && run.tool !== 'aider' ? (TOOL_LABELS[run.tool] ?? run.tool).split(' (')[0] : '', run.model].filter(Boolean).join(', ');
  return `by ${run.agent}${how ? ` (${how})` : ''}`;
}

/** One harness run in the ticket panel: which step, when, how long, how it ended, who did it, and its log if kept. */
function runRow(itemId, run) {
  let outcome = run.ended_at === null ? 'running…' : (RUN_OUTCOMES[run.outcome] ?? run.outcome ?? '');
  if (run.outcome === 'failed' && run.exit_code !== null) outcome += ` (exit code ${run.exit_code})`;
  const row = el(
    'li',
    { className: run.outcome === 'failed' ? 'failed' : '' },
    el('span', { className: 'run-step', textContent: runTitle(run) }),
    el('span', { className: 'run-meta', textContent: [formatTime(run.started_at), run.seconds === null ? '' : formatDuration(run.seconds), outcome, formatUsage(run), runBy(run)].filter(Boolean).join(' · ') }),
  );
  if (run.has_log) {
    const button = el('button', { type: 'button', textContent: 'Log', title: 'What this run printed' });
    button.addEventListener('click', () => showRunLog(itemId, run));
    row.append(button);
  }
  return row;
}

export async function refreshPanel() {
  if (state.open?.id == null) return;
  const id = state.open.id;
  try {
    const detail = await api('GET', `/api/items/${id}`);
    if (state.open?.id === id) renderPanel(detail);
  } catch {
    if (state.open?.id === id && !state.items.some((item) => item.id === id)) {
      closePanel();
      toast(`Ticket #${id} no longer exists.`, 'error');
    }
  }
}

// The inspector is as wide as the human left it: a preference of this browser, like the width of the panel at the left.
// Its left edge is dragged, or moved with the arrow keys; a double click gives it its first width back.
const INSPECTOR_WIDTH_KEY = 'botthebuilder.inspector-width';
try {
  state.inspectorSize = storedInspectorWidth(localStorage.getItem(INSPECTOR_WIDTH_KEY));
} catch {
  // Private mode, or storage switched off: it starts as it comes.
}

export function setInspectorWidth(width, { remember = true } = {}) {
  state.inspectorSize = inspectorWidth(width, window.innerWidth);
  document.documentElement.style.setProperty('--inspector-width', `${state.inspectorSize}px`);
  const edge = $('#panel-resize');
  edge.ariaValueMin = String(INSPECTOR.min);
  edge.ariaValueMax = String(INSPECTOR.max);
  edge.ariaValueNow = String(state.inspectorSize);
  if (!remember) return;
  try {
    localStorage.setItem(INSPECTOR_WIDTH_KEY, String(state.inspectorSize));
  } catch {
    // Not remembered, then.
  }
}
