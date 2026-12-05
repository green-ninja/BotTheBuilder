// The log sheet: the live log of the harness, which follows by itself, or the stored log of an earlier run.

import { $, api, el } from './dom.js';
import { formatDuration, formatTime } from './format.js';
import { describeHarness } from './harness.js';
import { runTitle } from './inspector.js';
import { state } from './state.js';

// The live log follows the harness by itself while its sheet is open: it is asked for again this often.
const LOG_REFRESH_MS = 1500;
let logTimer = null;
let logLoading = false; // a request for the live log is under way: the next tick waits for it

/** Whether the human has marked text in the log, to copy it. New text would take the marking away. */
function selectingInLog() {
  const selection = window.getSelection?.();
  return Boolean(selection) && !selection.isCollapsed && $('#logs-text').contains(selection.anchorNode);
}

/**
 * Puts text in the log. Freshly opened it shows its end, where the news is.
 * When it follows by itself it stays at its end if it was there, and where
 * the human has scrolled to if not.
 */
function showLogText(text, { follow = false } = {}) {
  const log = $('#logs-text');
  if (follow && log.textContent === text) return;
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  log.textContent = text;
  if (!follow || atEnd) log.scrollTop = log.scrollHeight;
}

export function stopLogRefresh() {
  clearInterval(logTimer);
  logTimer = null;
}

/** Starts asking for the live log again and again, for as long as its sheet is open and the page is looked at. */
function startLogRefresh() {
  if (logTimer !== null) return;
  logTimer = setInterval(() => {
    if (!$('#logs-dialog').open || state.logSource !== null) return stopLogRefresh();
    if (!document.hidden) showHarnessLog({ auto: true });
    return undefined;
  }, LOG_REFRESH_MS);
}

/** Shows the stored output of one earlier harness run of a ticket. */
export async function showRunLog(itemId, run) {
  state.logSource = { itemId, run };
  stopLogRefresh(); // a stored log does not change
  $('#logs-slot-field').hidden = true;
  $('#logs-refresh').hidden = false;
  const dialog = $('#logs-dialog');
  if (!dialog.open) dialog.showModal();
  $('#logs-heading').textContent = `Log of #${itemId}, ${runTitle(run)}`;
  try {
    const res = await fetch(`/api/items/${itemId}/runs/${run.id}/log`);
    const text = await res.text();
    if (!res.ok) throw new Error(JSON.parse(text).error);
    $('#logs-status').textContent = `Started ${formatTime(run.started_at)}${run.seconds === null ? '' : `, ran for ${formatDuration(run.seconds)}`}. This is the stored output of that run, not the live harness.`;
    showLogText(text || 'This run printed nothing.');
  } catch (err) {
    $('#logs-status').textContent = `Could not load the log: ${err.message}`;
  }
}

/**
 * Shows the live log of the harness, and keeps it up to date from then on
 * (`auto` is one of those later looks). A later look changes nothing while
 * the human has text marked in the log, and does not move what they read.
 */
export async function showHarnessLog({ auto = false } = {}) {
  const dialog = $('#logs-dialog');
  if (auto && (logLoading || state.logSource !== null || !dialog.open)) return;
  state.logSource = null;
  if (!auto) {
    if (!dialog.open) dialog.showModal();
    $('#logs-heading').textContent = 'Harness Log';
    // It refreshes by itself, so the button for that is not there.
    $('#logs-refresh').hidden = true;
    startLogRefresh();
  }
  logLoading = true;
  try {
    const harness = await api('GET', '/api/harness');
    // With several harness containers at work there are several logs: offer the choice, and keep it over a refresh.
    const atWork = (harness.workers ?? []).filter((ticket) => ticket.slot !== null);
    const select = $('#logs-slot');
    const chosen = atWork.some((ticket) => String(ticket.slot) === select.value) ? select.value : '';
    const choices = atWork.map((ticket) => ({ value: String(ticket.slot), textContent: `#${ticket.id} ${ticket.title} (step ${Math.min(ticket.step + 1, ticket.steps)}/${ticket.steps})` }));
    // The list is only drawn anew when it has changed, so that it does not close under the pointer.
    if (JSON.stringify(choices) !== JSON.stringify([...select.options].map((option) => ({ value: option.value, textContent: option.textContent })))) {
      select.replaceChildren(...choices.map((choice) => el('option', choice)));
      select.value = chosen || select.options[0]?.value || '';
    }
    $('#logs-slot-field').hidden = atWork.length < 2;
    const res = await fetch(`/api/harness/logs?tail=500${atWork.length > 1 ? `&slot=${select.value}` : ''}`);
    const text = await res.text();
    if (!res.ok) throw new Error(JSON.parse(text).error);
    // The sheet may have been closed, or given to a stored log, while the answer was on its way.
    if (state.logSource !== null || !dialog.open) return;
    const marked = auto && selectingInLog();
    $('#logs-status').textContent = [`Harness: ${describeHarness(harness).label}.`, harness.detail, marked ? 'Not refreshed while text in the log is selected.' : `Refreshes by itself every ${LOG_REFRESH_MS / 1000} seconds.`].filter(Boolean).join(' ');
    if (!marked) showLogText(text || 'No output yet. The harness has not been started, or its container was removed.', { follow: auto });
  } catch (err) {
    if (state.logSource === null) $('#logs-status').textContent = `Could not load the log: ${err.message}`;
  } finally {
    logLoading = false;
  }
}
