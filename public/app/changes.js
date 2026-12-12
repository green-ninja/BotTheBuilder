// What a ticket's branch changes: the list of files in the inspector, and the diff with the human's notes on
// its lines.

import { changesText, parsePatch } from '../diff.js';
import { $, api, el, toast } from './dom.js';
import { refreshPanel } from './inspector.js';
import { state } from './state.js';

// --- Changes of a ticket ---------------------------------------------------------

/** Shows what is known about the open ticket's changes: nothing yet, the list of files, or why there is none. */
export function renderChanges() {
  const changes = state.open?.changes;
  const files = $('#changes-files');
  files.replaceChildren();
  $('#changes-view').hidden = true;
  $('#changes-scope').hidden = true;
  $('#changes-note').hidden = true;
  $('#changes-load').textContent = changes ? 'Refresh' : 'Show Changes';
  if (!changes) {
    $('#changes-status').textContent = "See which files this ticket's branch changes, and the diff.";
    return;
  }
  if (changes.error) {
    $('#changes-status').textContent = changes.error;
    return;
  }
  if (!changes.found) {
    $('#changes-status').textContent = state.open.detail?.merged_at
      ? "The ticket's branch was merged and removed, so there is no separate diff any more: the changes are part of the main branch."
      : 'There is no branch for this ticket yet, so nothing has been changed.';
    return;
  }
  const text = changesText(changes, state.open.detail);
  $('#changes-status').textContent = text.status;
  $('#changes-note').textContent = text.note;
  $('#changes-note').hidden = text.note === '';
  for (const file of changes.files) {
    const counts = file.added === null ? 'binary' : `+${file.added} −${file.removed}`;
    files.append(el('li', {}, el('span', { className: 'path', textContent: file.path }), el('span', { className: 'counts', textContent: counts })));
  }
  $('#changes-view').hidden = changes.files.length === 0;
  // A ticket that was reviewed before: what changed since then, or everything.
  $('#changes-scope').hidden = text.scope === null;
  $('#changes-scope').textContent = text.scope ?? '';
}

// A ticket that comes back from a rejection is shown what changed since the human last looked, unless they ask for all of it.
const sinceReview = () => Boolean(state.open?.detail?.reviewed_head) && !state.open.allChanges;

/** Switches between the changes since the last review and all changes of the open ticket, and fetches them. */
export function switchChangesScope() {
  if (!state.open?.changes?.found) return undefined;
  state.open.allChanges = Boolean(state.open.changes.since);
  return loadChanges();
}

/** Asks the server what the open ticket's branch changes. */
export async function loadChanges() {
  if (state.open?.id == null) return;
  const id = state.open.id;
  const button = $('#changes-load');
  button.disabled = true;
  let changes;
  try {
    changes = await api('GET', `/api/items/${id}/changes${sinceReview() ? '?since=review' : ''}`);
  } catch (err) {
    changes = { error: err.message };
  }
  button.disabled = false;
  if (state.open?.id !== id) return; // another ticket was opened meanwhile
  state.open.changes = changes;
  renderChanges();
}

/** One line of a patch, coloured by what it is. Text only: file content may come from an agent. */
/** One line of the diff. A line of a file (added, removed or unchanged) can be clicked to note something on it. */
function patchLine(entry, notable) {
  const node = el('span', { className: { file: 'file', hunk: 'hunk', add: 'add', del: 'del' }[entry.kind] ?? '', textContent: entry.text === '' ? ' ' : entry.text });
  if (notable && entry.path) {
    node.classList.add('notable');
    node.title = `Click to note something on ${entry.path}:${entry.line}`;
    node.tabIndex = 0;
    const start = () => writeNote(node, entry);
    node.addEventListener('click', start);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') start();
    });
  }
  return node;
}

/** A note of the human's, shown under the line it is about. */
function noteRow(note) {
  const remove = el('button', { type: 'button', textContent: 'Remove' });
  remove.addEventListener('click', async () => {
    try {
      await api('DELETE', `/api/items/${note.item_id}/notes/${note.id}`);
    } catch (err) {
      toast(err.message, 'error');
    }
    await refreshPanel();
    showDiff({ keepPlace: true });
  });
  return el('span', { className: 'note' }, el('span', { className: 'note-text', textContent: note.body }), remove);
}

/** Opens a field under a line of the diff for a note on that line. */
function writeNote(lineNode, entry) {
  if (lineNode.nextSibling?.classList?.contains('note-form')) return lineNode.nextSibling.querySelector('input').focus();
  const input = el('input', { maxLength: 2000, placeholder: `What should change on ${entry.path}:${entry.line}?`, autocomplete: 'off' });
  const save = el('button', { type: 'button', className: 'primary', textContent: 'Add Note' });
  const cancel = el('button', { type: 'button', textContent: 'Cancel' });
  const form = el('span', { className: 'note note-form' }, input, save, cancel);
  const submit = async () => {
    if (!input.value.trim()) return;
    try {
      await api('POST', `/api/items/${state.open.id}/notes`, { path: entry.path, line: entry.line, side: entry.side, quote: entry.text, body: input.value.trim() });
    } catch (err) {
      return toast(err.message, 'error');
    }
    await refreshPanel();
    return showDiff({ keepPlace: true });
  };
  save.addEventListener('click', submit);
  cancel.addEventListener('click', () => form.remove());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      form.remove();
    }
  });
  lineNode.after(form);
  return input.focus();
}

/** Shows the diff of the open ticket. While the ticket is in Review, lines can be clicked to note something on them. */
export function showDiff({ keepPlace = false } = {}) {
  const changes = state.open?.changes;
  if (!changes?.found) return;
  const reviewing = state.open.detail?.status === 'Review' && !state.open.detail?.archived_at;
  const notes = state.open.detail?.notes ?? [];
  const said = changesText(changes, state.open.detail);
  $('#diff-heading').textContent = said.heading;
  $('#diff-status').textContent = `${said.compared}${changes.repo ? `, in ${changes.repo}` : ''}.${changes.truncated ? ' The diff is long and was cut off; see the rest with git in the project folder.' : ''}${said.note ? ` ${said.note}` : ''}`;
  $('#diff-notes-status').textContent = !reviewing
    ? ''
    : notes.length === 0
      ? 'Click a line to note what should change there. Your notes are sent to the agent when you reject the ticket.'
      : `${notes.length} note${notes.length === 1 ? '' : 's'} so far. ${notes.length === 1 ? 'It is' : 'They are'} sent to the agent, each with its line, when you reject the ticket.`;
  $('#diff-reject').hidden = !reviewing || notes.length === 0;
  const text = $('#diff-text');
  const place = text.scrollTop;
  const lines = document.createDocumentFragment();
  const shown = new Set();
  for (const entry of parsePatch(changes.patch)) {
    lines.append(patchLine(entry, reviewing));
    if (!entry.path) continue;
    for (const note of notes.filter((candidate) => candidate.path === entry.path && candidate.line === entry.line && candidate.side === entry.side)) {
      lines.append(noteRow(note));
      shown.add(note.id);
    }
  }
  // A note whose line is not in the diff any more (the diff was cut off, or has changed since) is still shown.
  for (const note of notes.filter((candidate) => !shown.has(candidate.id))) lines.append(el('span', { className: 'hunk', textContent: `${note.path}:${note.line}` }), noteRow(note));
  text.replaceChildren(lines);
  if (!$('#diff-dialog').open) $('#diff-dialog').showModal();
  text.scrollTop = keepPlace ? place : 0;
}
