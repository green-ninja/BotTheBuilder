// The sheet that imports tickets from CSV.

import { matchesFilters } from '../filters.js';
import { $, api, toast } from './dom.js';
import { hasProjects, refresh } from './projects.js';
import { state } from './state.js';

export const importDialog = $('#import-dialog');
export const importForm = $('#import-form');

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------

export function openImport() {
  $('#import-error').hidden = true;
  importDialog.showModal();
  importForm.elements.csv.focus();
}

/** Sends the pasted CSV to the server, which creates all items or none. */
export async function submitImport(event) {
  event.preventDefault();
  const error = $('#import-error');
  const button = $('#import-confirm');
  button.disabled = true;
  try {
    const created = await api('POST', '/api/items/import', { csv: importForm.elements.csv.value, ...(hasProjects() ? { project: state.projects.current } : {}) });
    importForm.reset();
    importDialog.close();
    const hidden = created.some((item) => !matchesFilters(item, state.filters)) ? ' (some are hidden by the current filters)' : '';
    toast(`Imported ${created.length} ticket${created.length === 1 ? '' : 's'} into Backlog${hidden}`);
  } catch (err) {
    // Shown in the dialog, not as a toast: it can list several lines to fix.
    error.textContent = err.message;
    error.hidden = false;
  }
  button.disabled = false;
  refresh();
}
