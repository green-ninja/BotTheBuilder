// The keyboard: the list of shortcuts, the arrow keys that lead from ticket to ticket, and what each shortcut does.

import { SHORTCUTS, keyLabels, nextCard } from '../shortcuts.js';
import { board } from './board.js';
import { $, el } from './dom.js';
import { leavePanel, openNewItem } from './inspector.js';
import { hideFloating } from './menus.js';
import { closePipeline, openPipeline, pipelineView } from './pipeline-editor.js';
import { narrowScreen, setSidebar } from './projects.js';
import { openSettings } from './settings.js';
import { state } from './state.js';

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

const onMac = /Mac|iPhone|iPad/.test(navigator.platform ?? '');

/** The list behind "?": made from the same table the keys are read from. */
export function showShortcuts() {
  const keys = (list) => keyLabels(list, onMac).map((key) => el('kbd', { textContent: key }));
  $('#shortcuts-list').replaceChildren(
    ...SHORTCUTS.flatMap((shortcut) => [el('dt', { textContent: shortcut.label }), el('dd', {}, ...keys(shortcut.keys), ...(shortcut.also ? [el('span', { className: 'hint', textContent: 'or' }), ...keys(shortcut.also)] : []))]),
  );
  hideFloating();
  if (!$('#shortcuts-dialog').open) $('#shortcuts-dialog').showModal();
}

/** Moves to the next ticket in the direction of an arrow key, from the one the human is on. */
export function moveToCard(direction) {
  const columns = [...board.children].map((column) => [...column.querySelectorAll('.card')].map((node) => Number(node.dataset.id)));
  const focused = document.activeElement?.closest?.('.card');
  const next = nextCard(columns, focused ? Number(focused.dataset.id) : (state.open?.id ?? null), direction);
  const node = next === null ? null : board.querySelector(`.card[data-id="${next}"]`);
  node?.focus();
  node?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export const KEY_ACTIONS = {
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
