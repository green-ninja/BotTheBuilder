// Menus and popovers: the one that is open, where it goes, and the menu of a ticket with what it does.

import { placeAt, placeUnder } from '../floating.js';
import { STATUSES, board, requestMove } from './board.js';
import { $, api, confirmAlert, el, icon, toast } from './dom.js';
import { closePanel, openItem } from './inspector.js';
import { refresh } from './projects.js';
import { state } from './state.js';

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
export function floatingStops(node) {
  return [...node.querySelectorAll('button, a, input, select')].filter((stop) => !stop.disabled && stop.closest('[hidden]') === null);
}

/** Makes a toolbar button open and close what hangs under it. Opened with the keyboard, its first item is under the hand. */
export function floatUnder(button, node) {
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (state.floating === node) return hideFloating();
    showFloating(node, (size, viewport) => placeUnder(button.getBoundingClientRect(), size, viewport), button);
    if (event.detail === 0) floatingStops(node)[0]?.focus();
    return undefined;
  });
}

/** Archives a ticket, or brings an archived one back. */
export async function toggleArchived(item) {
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
export async function deleteTicket(id) {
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
