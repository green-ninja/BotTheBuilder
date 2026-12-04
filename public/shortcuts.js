// The keyboard shortcuts of the board: which key means what, and when. No DOM
// here: app.js hands over what it knows about the key and the page, and
// node:test tests the answers. The list the page shows under "?" is made from
// the same table, so the two cannot drift apart.

/**
 * Every shortcut: what it does (`label`), the action app.js carries out, and
 * its keys as they are shown. 'mod' stands for Command on a Mac and Control
 * elsewhere. `also` is a second way to the same action.
 */
export const SHORTCUTS = [
  { action: 'new', label: 'New ticket', keys: ['N'] },
  { action: 'search', label: 'Search', keys: ['/'], also: ['mod', 'F'] },
  { action: 'move', label: 'Move between tickets', keys: ['←', '↑', '↓', '→'] },
  { action: 'open', label: 'Open the chosen ticket', keys: ['Return'] },
  { action: 'save', label: 'Save the ticket or the pipeline', keys: ['mod', 'S'] },
  { action: 'comment', label: 'Send the comment you are writing', keys: ['mod', 'Return'] },
  { action: 'pipeline', label: 'Pipeline editor', keys: ['P'] },
  { action: 'settings', label: 'Settings', keys: [','] },
  { action: 'sidebar', label: 'Hide or show the project list', keys: ['['] },
  { action: 'close', label: 'Close what is open', keys: ['Esc'] },
  { action: 'shortcuts', label: 'This list', keys: ['?'] },
];

/** The keys of a shortcut as they are printed on the keyboard in front of the human. */
export function keyLabels(keys, mac) {
  return keys.map((key) => (key === 'mod' ? (mac ? '⌘' : 'Ctrl') : key));
}

const ARROWS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const SINGLE = { n: 'new', '/': 'search', ',': 'settings', p: 'pipeline', '?': 'shortcuts', '[': 'sidebar' };
// What only makes sense while the board is on screen, not the pipeline editor.
const BOARD_ONLY = new Set(['new', 'search']);

/**
 * The action a key press stands for, or null if it is not a shortcut here.
 * `event` is the key press (`key`, `metaKey`, `ctrlKey`, `altKey`); `state`
 * says where the human is: `typing` (in a field or a list), `dialog` (a sheet
 * is open), `floating` (a menu or popover is open), `panel` (a ticket is
 * open), `pipeline` (the editor is open), `commenting` (in the comment field).
 *
 * Single keys only count while nothing is being typed and no sheet is open.
 * The ones with Command or Control also work in a field: they save what is
 * being written. A sheet keeps its keys to itself; Escape closes it natively.
 */
export function shortcutFor(event, state = {}) {
  if (state.dialog) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const mod = (event.metaKey || event.ctrlKey) && !event.altKey && !(event.metaKey && event.ctrlKey);
  if (key === 'Escape') return state.floating || state.panel ? 'close' : null;
  if (mod) {
    if (key === 's') return state.panel || state.pipeline ? 'save' : null;
    if (key === 'f') return state.pipeline ? null : 'search';
    if (key === 'Enter') return state.commenting ? 'comment' : null;
    return null;
  }
  if (state.typing || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (ARROWS[key]) return state.pipeline || state.floating ? null : `move-${ARROWS[key]}`;
  const action = SINGLE[key] ?? null;
  if (action && state.pipeline && BOARD_ONLY.has(action)) return null;
  return action;
}

/**
 * The ticket an arrow key leads to. `columns` are the columns of the board
 * from left to right, each the ids of its cards from top to bottom;
 * `current` is the id of the card the human is on (null for none) and
 * `direction` one of 'left', 'right', 'up', 'down'. Up and down stay in the
 * column and stop at its ends. Left and right go to the nearest column that
 * has cards, to the card at the same height or the last one above it. With
 * no card to start from, any arrow leads to the first card of the board.
 * Returns the id, or null if the board is empty.
 */
export function nextCard(columns, current, direction) {
  const at = columns.findIndex((ids) => ids.includes(current));
  if (at === -1) return columns.find((ids) => ids.length > 0)?.[0] ?? null;
  const row = columns[at].indexOf(current);
  if (direction === 'up') return columns[at][Math.max(0, row - 1)];
  if (direction === 'down') return columns[at][Math.min(columns[at].length - 1, row + 1)];
  const step = direction === 'left' ? -1 : 1;
  for (let other = at + step; other >= 0 && other < columns.length; other += step) {
    if (columns[other].length > 0) return columns[other][Math.min(row, columns[other].length - 1)];
  }
  return current;
}
