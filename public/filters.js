// Ticket filter logic for the board. No DOM access, so the test suite can
// import it directly. The keys of DEFAULT_FILTERS are the field names of the
// filter form in index.html.

export const DEFAULT_FILTERS = Object.freeze({
  text: '', // words that must all appear in the ticket
  createdFrom: '', // YYYY-MM-DD, inclusive, in the browser's time zone
  createdTo: '',
  updatedFrom: '',
  updatedTo: '',
  maxPriority: '', // show priority <= this number
  archived: 'active', // 'active' | 'archived' | 'all'
});

// Local midnight at the start of a YYYY-MM-DD day, `addDays` days later.
function dayStart(date, addDays = 0) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day + addDays).getTime();
}

// True if the timestamp falls on or between the two days (either may be empty).
function inRange(iso, from, to) {
  const time = Date.parse(iso);
  if (from && time < dayStart(from)) return false;
  if (to && time >= dayStart(to, 1)) return false;
  return true;
}

/** Whether a ticket should be shown under the given filters. */
export function matchesFilters(item, filters) {
  const archived = item.archived_at !== null;
  if (filters.archived === 'active' && archived) return false;
  if (filters.archived === 'archived' && !archived) return false;
  if (!inRange(item.created_at, filters.createdFrom, filters.createdTo)) return false;
  if (!inRange(item.updated_at, filters.updatedFrom, filters.updatedTo)) return false;
  if (filters.maxPriority !== '' && item.priority > Number(filters.maxPriority)) return false;

  const words = filters.text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length > 0) {
    const haystack = `#${item.id} ${item.title} ${item.description} ${item.acceptance_criteria} ${item.assignee ?? ''} ${item.claimed_by ?? ''}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) return false;
  }
  return true;
}

/** How many filters differ from their default (0 = the board is unfiltered). */
export function activeFilterCount(filters) {
  return Object.keys(DEFAULT_FILTERS).filter((key) => filters[key] !== DEFAULT_FILTERS[key]).length;
}

// A YYYY-MM-DD day the way the human's own system writes dates: "1 Dec 2026".
function dayLabel(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * The filters in force, each as a few words, for the line under the toolbar
 * that says why tickets are missing from the board. `formatDay` turns a
 * YYYY-MM-DD day into text. Nothing in force gives an empty list.
 */
export function filterTokens(filters, formatDay = dayLabel) {
  const tokens = [];
  const range = (what, from, to) => {
    if (from && to) tokens.push(`${what} ${formatDay(from)} – ${formatDay(to)}`);
    else if (from) tokens.push(`${what} from ${formatDay(from)}`);
    else if (to) tokens.push(`${what} until ${formatDay(to)}`);
  };
  if (filters.text.trim()) tokens.push(`“${filters.text.trim()}”`);
  if (filters.maxPriority !== '') tokens.push(`Priority up to ${filters.maxPriority}`);
  range('Created', filters.createdFrom, filters.createdTo);
  range('Updated', filters.updatedFrom, filters.updatedTo);
  if (filters.archived === 'archived') tokens.push('Archived tickets');
  if (filters.archived === 'all') tokens.push('Active and archived');
  return tokens;
}

/**
 * Translates a drop position on a filtered board into a position in the full
 * column. `columnIds` are all movable tickets of the column in server order,
 * `visibleIds` the ones currently shown (same order), and `index` the slot
 * among the visible ones (0 = above the first, visibleIds.length = below the
 * last). The ticket lands directly above the visible ticket it was dropped
 * above, or directly below the last visible one.
 */
export function fullColumnIndex(columnIds, visibleIds, index) {
  if (visibleIds.length === 0) return columnIds.length;
  if (index < visibleIds.length) return columnIds.indexOf(visibleIds[index]);
  return columnIds.indexOf(visibleIds.at(-1)) + 1;
}
