// Board UI. All ticket text is put on the page with textContent (never
// innerHTML), because titles, comments and file names may come from an agent.
//
// This file starts the page. The functions are in the modules under app/; everything that runs when the page
// loads (the listeners, the first drawing of the board, the poll) is here, in one place and in one order.

import { matchesFilters } from './filters.js';
import { closeOnOutsideClick } from './dismiss.js';
import { shortcutFor } from './shortcuts.js';
import { INSPECTOR, draggedLayout, keyedLayout } from './sidebar.js';
import { STATUSES, applyFilters, archiveDone, buildBoard, clearFilters, filterForm, moveDialog, moveForm, offerConflictFix, requestMove } from './app/board.js';
import { loadChanges, showDiff, switchChangesScope } from './app/changes.js';
import { importDialog, importForm, openImport, submitImport } from './app/csv-import.js';
import { $, api, confirmAlert, el, toast } from './app/dom.js';
import { dismissNotice, harnessAction, showStats } from './app/harness.js';
import { addFiles, commentForm, itemForm, leavePanel, openItem, openNewItem, panel, panelTabs, panelUnsaved, parseTicketNumbers, setInspectorWidth, showPanelTab, uploadFile } from './app/inspector.js';
import { KEY_ACTIONS, moveToCard, showShortcuts } from './app/keys.js';
import { createReplay, showLessons, showPlans, showSuggestions, submitLesson, submitPlan } from './app/lists.js';
import { showHarnessLog, showRunLog, stopLogRefresh } from './app/log.js';
import { deleteTicket, floatUnder, floatingStops, hideFloating, toggleArchived } from './app/menus.js';
import { closePipeline, draftSteps, drawPipelineArrows, loadPipelineEditor, mayDropPipelineChanges, openPipeline, pipelineChanged, pipelineError, pipelineView, savePipeline, selectPipelineStep } from './app/pipeline-editor.js';
import { createProject, hasProjects, narrowScreen, refresh, renderSidebar, setSidebar, unlock } from './app/projects.js';
import { NOTIFY_EVENTS, openSettings, saveProjectSettings, saveSettings, settingsDialog, settingsForm, settingsTabs, showSettingsPane, toggleBrowserNotify, variableForm } from './app/settings.js';
import { state } from './app/state.js';

const POLL_MS = 3000;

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
      build_on_review: fields.build_on_review.checked,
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
$('#changes-scope').addEventListener('click', switchChangesScope);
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
