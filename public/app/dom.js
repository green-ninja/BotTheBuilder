// What every part of the page builds on: finding and making elements, requests to the server, toasts, and the
// alert and the sheet that ask. It imports nothing of the page, so it is ready before any other module of app/
// looks an element up.

export const $ = (selector) => document.querySelector(selector);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (res.status === 401 && data?.locked && path !== '/api/unlock') askForKey();
  // The answer travels with the error: some refusals carry more than a message.
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `Request failed (${res.status})`), { data });
  return data;
}

/** A symbol of the page's own set (the <symbol> elements at the top of index.html), to put on a button or beside a text. */
export function icon(name) {
  const svgNs = 'http://www.w3.org/2000/svg';
  const use = document.createElementNS(svgNs, 'use');
  use.setAttribute('href', `#i-${name}`);
  const node = document.createElementNS(svgNs, 'svg');
  node.setAttribute('class', 'icon');
  node.setAttribute('aria-hidden', 'true');
  node.append(use);
  return node;
}

export function toast(message, kind = 'info') {
  const node = el('div', { className: `toast ${kind}` }, icon(kind === 'error' ? 'warning' : 'test'), el('span', { textContent: message }));
  $('#toasts').append(node);
  setTimeout(() => node.remove(), kind === 'error' ? 7000 : 3000);
}

/**
 * Asks a question that has to be answered before anything else, in an alert:
 * `title` is the question, `message` what follows from it, `confirm` the
 * word on the button that goes on. Resolves to true if the human goes on.
 * Something that cannot be undone is `danger`: its button is marked, and it
 * is Cancel that the Return key presses.
 */
export function confirmAlert({ title, message = '', confirm = 'OK', cancel = 'Cancel', danger = false }) {
  const dialog = $('#alert-dialog');
  $('#alert-title').textContent = title;
  $('#alert-message').textContent = message;
  $('#alert-message').hidden = message === '';
  $('#alert-cancel').textContent = cancel;
  const go = $('#alert-confirm');
  go.textContent = confirm;
  go.className = danger ? 'danger' : 'primary';
  dialog.returnValue = '';
  dialog.showModal();
  (danger ? $('#alert-cancel') : go).focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

/** Asks for one text in a sheet, starting from `value`. Resolves to what was typed, trimmed, or null if the human cancels. */
export function askText({ title, value = '' }) {
  const dialog = $('#text-dialog');
  $('#text-heading').textContent = title;
  $('#text-value').value = value;
  dialog.returnValue = '';
  dialog.showModal();
  $('#text-value').focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok' ? $('#text-value').value.trim() : null), { once: true });
  });
}

/** The board is locked in this browser: asks for the key (once; the dialog stays until it is right). */
export function askForKey() {
  const dialog = $('#unlock-dialog');
  if (!dialog.open) dialog.showModal();
}
