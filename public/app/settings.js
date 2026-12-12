// Settings: the sheet with its panes, what the project on screen sets for itself, and the switch for
// notifications in this browser.

import { $, api, el, toast } from './dom.js';
import { BROWSER_NOTIFY_KEY, browserNotifications, refreshHarness } from './harness.js';
import { hideFloating } from './menus.js';
import { projectSettingsPath } from './pipeline-editor.js';
import { state } from './state.js';

// --- Harness settings ----------------------------------------------------------

export const settingsDialog = $('#settings-dialog');
export const settingsForm = $('#settings-form');
export const variableForm = $('#variable-form');
const SETTINGS_FIELDS = ['delivery', 'llm_url', 'model', 'tool', 'timeout_minutes', 'base_branch', 'read_files', 'aider_args', 'budget_ticket_usd', 'budget_ticket_tokens', 'budget_day_usd', 'budget_day_tokens', 'retry_limit', 'history_chars', 'diff_chars', 'diff_parts'];
export const NOTIFY_EVENTS = ['question', 'review', 'hold', 'stopped'];


/** One sentence on what was found at the local LLM address in the saved settings. */
function describeLlm(config) {
  const llm = config.llm;
  if (!llm) return { text: 'Leave empty to use a hosted model: fill in Model and add its API key below. Enter the address of a server on this computer (llama.cpp, Ollama, LM Studio…) and press Save to have its model detected.', tone: '' };
  if (llm.error) return { text: llm.error, tone: 'error' };
  const kind = llm.kind === 'ollama' ? 'an Ollama server' : 'an OpenAI-compatible server (llama.cpp, LM Studio or similar)';
  return { text: `Detected ${kind} offering ${llm.models.length} model${llm.models.length === 1 ? '' : 's'}. Aider will use: ${llm.model}`, tone: 'ok' };
}

function settingsError(message) {
  const box = $('#settings-error');
  box.textContent = message ?? '';
  box.hidden = !message;
  // It stands above the panes: bring it into view.
  if (message) settingsForm.scrollTop = 0;
}

/** Fills the settings dialog. `full` also resets the text fields (not wanted after a key change). */
function renderSettings(config, { full }) {
  $('#settings-repo-hint').textContent = config.projects_dir
    ? `These settings apply to every project. Each ticket is worked on in its own project's folder; projects are the git repositories directly inside ${config.projects_dir}, and you switch between them in the project list at the left.`
    : 'No projects folder is available to the launcher, so tickets have no folder to be worked on in. See the README.';
  if (full) for (const name of SETTINGS_FIELDS) settingsForm.elements[name].value = config[name];
  if (full) settingsForm.elements.merge_on_done.checked = config.merge_on_done;
  if (full) settingsForm.elements.require_ready.checked = config.require_ready;
  if (full) settingsForm.elements.build_on_review.checked = config.build_on_review;
  if (full) settingsForm.elements.dep_cache.checked = config.dep_cache;
  if (full) settingsForm.elements.max_parallel.value = config.max_parallel;
  settingsForm.elements.max_parallel.max = config.max_parallel_limit;
  $('#settings-parallel-hint').textContent =
    `1 means one ticket after the other. With more, each ticket gets a harness container of its own and they run side by side, up to ${config.max_parallel_limit} here ` +
    '(HARNESS_MAX_PARALLEL in .env). Every one of them uses your model at the same time: a local LLM server has to be able to serve that many requests at once, and a hosted model is billed for each.';
  if (full) settingsForm.elements.images.value = config.images;
  // What "automatic" amounts to with the model in use right now.
  $('#settings-images-status').textContent = !config.llm
    ? 'With a hosted model, Aider knows whether it accepts images and leaves them out if it does not. Videos are never passed on: Aider cannot send them.'
    : config.llm.model
      ? `Your LLM server says the model ${config.llm.model} ${config.llm.vision ? 'accepts images, so "automatic" shows them to it' : 'does not accept images, so "automatic" leaves them out'}. Videos are never passed on: Aider cannot send them.`
      : 'Whether the model accepts images is known once the LLM server answers. Videos are never passed on: Aider cannot send them.';

  $('#settings-budget-hint').textContent =
    'Per ticket: what the work on one ticket may use from the moment the harness takes it until it hands it over. A ticket that reaches it is put on hold after the step it is on; ' +
    'Resume in the ticket allows the same amount once more. Per 24 hours: what all tickets together may use; once reached, nothing new is started until earlier runs are more than 24 hours old. ' +
    'Dollars only count for models whose price the coding tool knows; for a model on your own computer use the token limits.';
  // Like a key, the GitHub token is stored but never sent back: an empty field means "leave it as it is".
  if (full) settingsForm.elements.github_token.value = '';
  if (full) settingsForm.elements.pr_ci_reject.checked = config.pr_ci_reject;
  $('#settings-github-status').textContent = config.github_token_set
    ? 'A token is stored (it is not shown again). Type another one to replace it, or a single "-" to remove it.'
    : 'No token is stored. Pull requests and the import of issues need one that may read and write the code and the pull requests of your repositories (a fine-grained token with "Contents" and "Pull requests" set to read and write, and "Issues" to read).';
  // The notification address is stored but never sent back: an empty field means "leave it as it is".
  if (full) settingsForm.elements.notify_url.value = '';
  if (full) for (const event of NOTIFY_EVENTS) settingsForm.elements[`notify_${event}`].checked = config.notify_events.includes(event);
  $('#settings-notify-status').textContent = config.notify_url_set
    ? 'An address is stored (it is not shown again). Type another one to replace it, or a single "-" to remove it. A message is a JSON POST with the fields event, title, message, text and ticket.'
    : 'No address is stored. Any service that takes a JSON POST will do; the message text is in the field "text", which chat services read. Leave empty for none.';
  $('#settings-notify-test').disabled = !config.notify_url_set;
  renderBrowserNotify();
  state.savedLlmUrl = config.llm_url;
  const llmStatus = describeLlm(config);
  $('#settings-llm-status').textContent = llmStatus.text;
  $('#settings-llm-status').className = `group-note hint ${llmStatus.tone}`;
  const models = config.llm?.models ?? [];
  const modelSelect = settingsForm.elements.llm_model;
  const modelChoice = full ? config.llm_model : modelSelect.value;
  const modelOptions = [el('option', { value: '', textContent: models.length ? `Automatic (${models[0]})` : 'Automatic (the first model the server reports)' })];
  modelOptions.push(...models.map((name) => el('option', { value: name, textContent: name })));
  if (config.llm_model && !models.includes(config.llm_model)) modelOptions.push(el('option', { value: config.llm_model, textContent: `${config.llm_model} (not offered right now)` }));
  modelSelect.replaceChildren(...modelOptions);
  modelSelect.value = modelChoice;
  $('#settings-llm-model-field').hidden = !config.llm_url;

  const list = $('#settings-variables');
  list.replaceChildren(
    ...config.variables.map((variable) => {
      const remove = el('button', { type: 'button', textContent: 'Remove' });
      remove.addEventListener('click', () => saveSettings({ variables: { [variable.name]: null } }, { full: false }));
      return el('div', { className: 'form-row' }, el('span', { className: 'row-label' }, el('code', { textContent: variable.name }), el('small', { textContent: variable.secret ? 'Stored. A stored key is never shown again.' : variable.value })), remove);
    }),
  );
  if (config.variables.length === 0) list.append(el('div', { className: 'form-row empty', textContent: 'None stored here yet.' }));
  $('#settings-env-hint').textContent = config.env_names.length ? `Also provided by the .env file on this machine: ${config.env_names.join(', ')}. Values stored here take precedence.` : '';
}

/** Shows what the current project sets differently from the settings of all projects. An empty field means "as for all". */
function renderProjectSettings(settings) {
  $('#project-settings-heading').textContent = `Only for ${settings.project}`;
  const form = $('#project-settings-form');
  for (const name of ['base_branch', 'read_files', 'aider_args']) {
    form.elements[name].value = settings[name] ?? '';
    form.elements[name].placeholder = settings.shared[name] ? `As for all projects: ${settings.shared[name]}` : 'As for all projects';
  }
  form.elements.delivery.value = settings.delivery ?? '';
}

// Settings is one window with a pane per subject, chosen from the row of symbols at its top.
export const settingsTabs = [...document.querySelectorAll('#settings-tabs [role=tab]')];

export function showSettingsPane(name) {
  for (const tab of settingsTabs) tab.setAttribute('aria-selected', String(tab.dataset.pane === name));
  for (const pane of settingsForm.children) if (pane.dataset.pane) pane.hidden = pane.dataset.pane !== name;
}

/** Opens Settings: on the pane named, or else on the one it was left on. */
export async function openSettings(pane = null) {
  if (settingsDialog.open) return;
  hideFloating();
  settingsError(null);
  variableForm.reset();
  try {
    renderSettings(await api('GET', '/api/harness/config'), { full: true });
    // The pane of the project on screen is only there when there is one.
    const tab = $('#settings-tab-project');
    tab.hidden = state.projects.current === '';
    $('#project-settings-error').hidden = true;
    if (state.projects.current !== '') renderProjectSettings(await api('GET', projectSettingsPath(state.projects.current)));
    // It opens on the pane it was left on, as long as that one is still there.
    const chosen = settingsTabs.find((candidate) => candidate.getAttribute('aria-selected') === 'true' && !candidate.hidden);
    showSettingsPane(pane ?? chosen?.dataset.pane ?? 'general');
    settingsDialog.showModal();
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** The button that switches notifications in this browser on and off says which of the two it would do. */
function renderBrowserNotify() {
  const button = $('#settings-notify-browser');
  button.hidden = typeof Notification === 'undefined';
  if (button.hidden) return;
  button.textContent = browserNotifications() ? 'Stop Notifying Me in This Browser' : 'Notify Me in This Browser';
  button.title = 'Shows a notification on this computer while the board is open in a browser tab, also when you are looking at something else. Nothing leaves this computer for it.';
}

export async function toggleBrowserNotify() {
  const on = !browserNotifications();
  try {
    if (on && (await Notification.requestPermission()) !== 'granted') return toast('The browser does not allow notifications for this page. Allow them in the browser\'s settings for this address.', 'error');
    localStorage.setItem(BROWSER_NOTIFY_KEY, on ? '1' : '0');
    if (on) new Notification('BotTheBuilder', { body: 'Notifications are on in this browser.' });
  } catch {
    toast('Notifications could not be switched on in this browser.', 'error');
  }
  return renderBrowserNotify();
}

export async function saveSettings(changes, { full }) {
  settingsError(null);
  try {
    renderSettings(await api('PATCH', '/api/harness/config', changes), { full });
    refreshHarness();
    return true;
  } catch (err) {
    settingsError(err.message);
    return false;
  }
}

/** Saves what the pane "This Project" says for the project on screen. Returns whether it worked; if not, the pane says why. */
export async function saveProjectSettings() {
  const form = $('#project-settings-form');
  const error = $('#project-settings-error');
  error.hidden = true;
  // An empty field means "as for all projects".
  const value = (name) => form.elements[name].value.trim() || null;
  try {
    renderProjectSettings(await api('PATCH', projectSettingsPath(state.projects.current), { base_branch: value('base_branch'), read_files: value('read_files'), aider_args: value('aider_args'), delivery: form.elements.delivery.value || null }));
    return true;
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
    showSettingsPane('project');
    return false;
  }
}
