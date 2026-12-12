// A check of the board's page without a browser: runs public/app.js against a simulated page (jsdom) that talks
// to the real server, and clicks through the left panel, the pipeline editor, the board with its menus and
// popovers, the inspector, the keyboard shortcuts and Settings. It finds what the tests of the DOM-free modules
// cannot: a handler that throws, a field that is not there, a click that lands on the wrong thing. It does not
// see layout: how the page looks still has to be looked at.
//
// jsdom is a development dependency (the image of the board is built without it). Run this with `npm run smoke`,
// or with everything else through `scripts/check.sh`, which needs only Docker.
//
// Prints one line per check and exits with 1 if one failed.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const { JSDOM } = createRequire(join(process.env.JSDOM_DIR ?? ROOT, 'package.json'))('jsdom');
const { openDb } = await import(join(ROOT, 'db.js'));
const { createApp, createHarnessControl } = await import(join(ROOT, 'server.js'));

const db = openDb(':memory:');
let logCalls = 0; // how often the log of the harness was asked for; each answer says so
const launcher = {
  status: async () => ({ state: 'idle', exit_code: null, default_repo: '', env_names: [], agent: 'aider', projects_dir: '/projects', repos: ['alpha', 'webGame'], max_slots: 1 }),
  start: async () => launcher.status(), stop: async () => launcher.status(), logs: async () => `line ${++logCalls}`, repos: async () => ({ projects_dir: '/projects', repos: ['alpha', 'webGame'], default_repo: '' }),
  // What a ticket's branch changes: one file since the last review, two in all.
  diffTicket: async ({ ticket, since }) => {
    diffs.push({ ticket, since });
    const files = since ? [{ path: 'ui.js', added: 1, removed: 0 }] : [{ path: 'ui.js', added: 3, removed: 0 }, { path: 'ui.css', added: 2, removed: 1 }];
    return { found: true, branch: `botthebuilder/${ticket}-reworked`, base: 'main', files, patch: 'diff --git a/ui.js b/ui.js\n--- a/ui.js\n+++ b/ui.js\n@@ -1 +1,2 @@\n one\n+two\n', truncated: false, since: Boolean(since), notes: [] };
  },
};
const diffs = []; // what the launcher was asked to compare
const harness = createHarnessControl({ db, token: 'tok', launcher });
const app = createApp({ db, token: 'tok', harness });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const dom = new JSDOM(readFileSync(join(ROOT, 'public', 'index.html'), 'utf8'), { url: base + '/', pretendToBeVisual: true });
const { window } = dom;
const errors = [];
const realFetch = globalThis.fetch;
for (const name of ['window', 'document', 'localStorage', 'Event', 'CustomEvent', 'HTMLElement', 'Node', 'URLSearchParams', 'FormData', 'MouseEvent', 'KeyboardEvent']) {
  try { globalThis[name] = window[name]; } catch { Object.defineProperty(globalThis, name, { value: window[name], configurable: true }); }
}
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.fetch = (path, options) => realFetch(String(path).startsWith('http') ? path : base + path, options);
window.fetch = globalThis.fetch;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = window.matchMedia;
// The page asks in its own alerts; a box of the browser would be a mistake.
const boxes = [];
for (const name of ['confirm', 'prompt', 'alert']) globalThis[name] = window[name] = (text) => { boxes.push(`${name}: ${text}`); return null; };
for (const [name, fn] of [['showModal', function () { this.setAttribute('open', ''); }], ['close', function (value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); }]]) {
  if (typeof window.HTMLDialogElement.prototype[name] !== 'function') window.HTMLDialogElement.prototype[name] = fn;
}
window.addEventListener('error', (event) => errors.push('window error: ' + (event.error?.stack ?? event.message)));
process.on('unhandledRejection', (reason) => errors.push('unhandled rejection: ' + (reason?.stack ?? reason)));
const consoleError = console.error; console.error = (...args) => { errors.push('console.error: ' + args.map(String).join(' ')); };

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const fire = (node, type, init = {}) => node.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), init));
const type = async (selector, value) => { const node = $(selector); node.value = value; fire(node, 'input'); await wait(5); };
const pick = async (selector, value) => { const node = $(selector); if (![...node.options].some((o) => o.value === value)) throw new Error(`${selector} has no option ${JSON.stringify(value)}: ${[...node.options].map((o) => o.value)}`); node.value = value; fire(node, 'change'); await wait(30); };
const click = async (node) => { if (!node) throw new Error('nothing to click'); fire(node, 'click'); await wait(30); };
// A button that sends a form has to be pressed for real: only a click of the mouse kind submits.
const submit = async (node) => { if (!node) throw new Error('nothing to press'); node.click(); await wait(30); };
const pane = (name) => $(`#panel .panel-body > [data-pane=${name}]`);
const blocks = () => $$('.pipe-column').map((column) => [...column.querySelectorAll('.pipe-block')].map((block) => block.querySelector('.pipe-name').textContent));
const checks = [];
const check = (what, ok, detail = '') => { checks.push([ok, what, detail]); };
const same = (what, actual, expected) => check(what, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}`);

let crashed = null;
try {
await import(join(ROOT, 'public', 'app.js'));
await wait(400);
same('the page script ran without errors', errors, []);
check('the left panel carries the title', $('#sidebar .brand').textContent.includes('BotTheBuilder'));
same('projects are listed as buttons', $$('#projects .project .project-name').map((n) => n.textContent), ['alpha', 'webGame', '(no project)']);
await click($('#sidebar-toggle'));
check('the panel minimises', $('#sidebar').classList.contains('minimised'));
await click($('#sidebar-toggle'));
fire($('#sidebar-resize'), 'keydown', { key: 'ArrowRight' });
same('an arrow key on the edge widens the panel', document.documentElement.style.getPropertyValue('--sidebar-width'), '236px');
check('Settings and New Project stand at the foot of the panel', !$('#harness-settings').hidden && !$('#new-project').hidden && $('#harness-settings').closest('.sidebar-foot') !== null);

// --- the pipeline editor
await click($('#harness-pipeline'));
await wait(300);
check('the editor is open in place of the board', !$('#pipeline-view').hidden && document.body.classList.contains('editing-pipeline'));
same('six blocks, one per column', blocks().map((c) => c.length), [1, 1, 1, 1, 1, 1]);
same('block names', blocks().flat(), ['Plan', 'Check the plan against the codebase', 'Write the code', 'Review the code', 'Fix the review findings', 'Quality assurance']);
check('arrows are drawn', $$('#pipeline-flow svg path.pipe-arrow').length === 1 + 6 + 5, `${$$('#pipeline-flow svg path.pipe-arrow').length} paths`);
check('with nothing chosen the inspector shows what holds for every step', $('#pipeline-inspector h3').textContent === 'For every step' && $('#pipeline-inspector [name=max_returns]') !== null);
same('the toolbar of the editor counts the steps', $('#pipeline-summary').textContent, '6 steps');
check('each block carries the symbol of its kind', $$('.pipe-block .pipe-glyph svg use').length === 6 && $$('.pipe-block')[2].querySelector('use').getAttribute('href') === '#i-code');
check('nothing to save yet', $('#pipeline-dirty').hidden);

await click($$('.pipe-block')[3]);
same('clicking a block shows its settings', $('#pipeline-inspector h3').textContent, 'Step 4 of 6');
check('the block is marked', $$('.pipe-block')[3].classList.contains('selected'));
same('a report step has instructions, a tool and a model', ['prompt', 'tool', 'model_choice', 'on_done', 'on_send_back', 'beside'].map((n) => $(`#pipeline-inspector [name=${n}]`) !== null), [true, true, true, true, true, true]);
same('its exits start as the defaults', [$('#pipeline-inspector [name=on_done]').options[0].textContent, $('#pipeline-inspector [name=on_send_back]').options[0].textContent], ['The next step: 5 · Fix the review findings', 'Automatic: back to 3 · Write the code']);
await type('#pipeline-inspector [name=name]', 'Review');
same('typing a name changes the block at once', blocks()[3], ['Review']);
check('and there are changes to save', !$('#pipeline-dirty').hidden);
check('the field keeps the cursor: the inspector was not redrawn', $('#pipeline-inspector [name=name]').value === 'Review');

// a step beside the review: a test
await click($$('.pipe-column')[3].querySelector('.pipe-add.beside'));
same('"+ beside" adds a step to the column and opens it', [blocks()[3], $('#pipeline-inspector h3').textContent], [['Review', '(no name yet)'], 'Step 5 of 7']);
check('an unfinished step is said to be so', $$('#pipeline-problems li').some((li) => /step 5: still needs a name and instructions/.test(li.textContent)), $$('#pipeline-problems li').map((li) => li.textContent).join(' | '));
await type('#pipeline-inspector [name=name]', 'Tests');
await pick('#pipeline-inspector [name=kind]', 'test');
check('a test step has a command and no model', $('#pipeline-inspector [name=command]') !== null && $('#pipeline-inspector [name=model_choice]') === null);
await type('#pipeline-inspector [name=command]', 'npm test');
same('the block shows the command', $$('.pipe-block')[4].querySelector('.pipe-detail').textContent, 'npm test');
check('the column is framed as side by side', $$('.pipe-column')[3].classList.contains('beside'));
check('with one container the editor says they run one after the other', /done one after the other/.test($('#pipeline-inspector').textContent));

// exits of the column: skip Fix when satisfied, go on to Fix when not
await pick('#pipeline-inspector [name=on_done]', $('#pipeline-inspector [name=on_done]').options[1].value);
same('the first later choice skips ahead to QA', $('#pipeline-inspector [name=on_done]').selectedOptions[0].textContent, 'Skip ahead to 7 · Quality assurance');
const fixOption = [...$('#pipeline-inspector [name=on_send_back]').options].find((o) => o.textContent.startsWith('On to 6'));
await pick('#pipeline-inspector [name=on_send_back]', fixOption.value);
same('chosen arrows are drawn strong', $$('path.pipe-arrow.chosen').map((p) => p.querySelector('title').textContent), ['When satisfied: to step 7 · Quality assurance', 'When not satisfied: to step 6 · Fix the review findings']);

// making the test step a code step moves it out
await pick('#pipeline-inspector [name=kind]', 'code');
same('a code step gets a place of its own', blocks().map((c) => c.length), [1, 1, 1, 1, 1, 1, 1]);
await pick('#pipeline-inspector [name=kind]', 'test');
const besideReview = [...$('#pipeline-inspector [name=beside]').options].find((o) => o.textContent === 'Side by side with Review');
await pick('#pipeline-inspector [name=beside]', besideReview.value);
same('and back beside the review through the list', blocks()[3], ['Review', 'Tests']);

// move buttons
const buttons = () => Object.fromEntries($$('#pipeline-inspector .actions button').map((b) => [b.textContent, b]));
await click($$('.pipe-block')[0]);
check('the first step cannot move left', buttons()['Move Left'].disabled === true);
await click(buttons()['Move Right']);
same('move right swaps with the neighbour', blocks().slice(0, 2), [['Check the plan against the codebase'], ['Plan']]);
await click(buttons()['Move Left']);
same('and left again', blocks().slice(0, 2), [['Plan'], ['Check the plan against the codebase']]);

// drag and drop
const drag = async (block, target) => {
  const dataTransfer = { setData() {}, effectAllowed: '' };
  fire(block, 'dragstart', { dataTransfer });
  fire(target, 'dragover', { dataTransfer });
  const taken = target.classList.contains('drop');
  fire(target, 'drop', { dataTransfer });
  await wait(30);
  return taken;
};
let taken = await drag($$('.pipe-block')[1], $$('.pipe-gap')[0]);
same('a block dropped on the first gap goes to the front', [taken, blocks().slice(0, 2)], [true, [['Check the plan against the codebase'], ['Plan']]]);
taken = await drag($$('.pipe-block')[0], $$('.pipe-gap')[2]);
same('and dropped behind Plan it is second again', blocks().slice(0, 2), [['Plan'], ['Check the plan against the codebase']]);
taken = await drag($$('.pipe-block')[2], $$('.pipe-column')[3]);
same('a code step is not taken by a column of others', [taken, blocks()[3]], [false, ['Review', 'Tests']]);
taken = await drag($$('.pipe-block')[1], $$('.pipe-column')[3]);
same('a report step dropped on the column joins it', [taken, blocks().map((c) => c.length)], [true, [1, 1, 3, 1, 1]]);
await click($$('.pipe-block').find((b) => b.querySelector('.pipe-name').textContent === 'Check the plan against the codebase'));
await pick('#pipeline-inspector [name=beside]', '');
same('"By itself" gives it a column after them', blocks().map((c) => c[0]), ['Plan', 'Write the code', 'Review', 'Check the plan against the codebase', 'Fix the review findings', 'Quality assurance']);
await click(buttons()['Remove Step']);
same('removing a step', blocks().flat(), ['Plan', 'Write the code', 'Review', 'Tests', 'Fix the review findings', 'Quality assurance']);

// the settings for every step
await click($('.pipe-end.start'));
await type('#pipeline-inspector [name=general_prompt]', 'Be brief.');
await type('#pipeline-inspector [name=max_returns]', '2');

// model choice of a step
await click($$('.pipe-block')[0]);
await pick('#pipeline-inspector [name=model_choice]', '__other__');
check('"Another model" opens the field', $('#pipeline-inspector [name=model_other]').hidden === false);
$('#pipeline-inspector [name=model_other]').value = 'openrouter/x/y';
fire($('#pipeline-inspector [name=model_other]'), 'change');
await wait(30);
same('the block shows the model', $$('.pipe-block')[0].querySelector('.pipe-detail').textContent, 'openrouter/x/y');

// save
same('no problems are listed', $$('#pipeline-problems li').map((li) => li.textContent), []);
await click($('#pipeline-save'));
await wait(300);
same('saving shows no error', [$('#pipeline-error').hidden, $('#pipeline-error').textContent], [true, '']);
check('and nothing is left to save', $('#pipeline-dirty').hidden);
const stored = await (await fetch('/api/harness/pipeline')).json();
same('the server has the pipeline, with its shape', stored.steps.map((s) => [s.name, s.kind, s.parallel === true, s.on_done, s.on_send_back, s.model]), [
  ['Plan', 'analyse', false, undefined, undefined, 'openrouter/x/y'],
  ['Write the code', 'code', false, undefined, undefined, undefined],
  ['Review', 'analyse', false, 5, 4, undefined],
  ['Tests', 'test', true, undefined, undefined, undefined],
  ['Fix the review findings', 'code', false, undefined, undefined, undefined],
  ['Quality assurance', 'analyse', false, undefined, undefined, undefined],
]);
same('and what holds for every step', [stored.general_prompt, stored.max_returns], ['Be brief.', 2]);
same('the step that was open stays open', $('#pipeline-inspector h3').textContent, 'Step 1 of 6');

// a pipeline the server refuses is said, and nothing is lost
await click($$('.pipe-block')[5]);
await pick('#pipeline-inspector [name=kind]', 'test');
await click($('#pipeline-save'));
await wait(200);
check('what the server refuses is shown', /step 6: command is required/.test($('#pipeline-error').textContent), $('#pipeline-error').textContent);
same('and the draft is kept', blocks().flat().length, 6);

// leaving with changes asks, in an alert of the page
await click($('#pipeline-close'));
same('leaving with changes asks', [$('#alert-dialog').hasAttribute('open'), $('#alert-title').textContent, $('#alert-confirm').textContent, $('#alert-confirm').className], [true, 'Leave the pipeline without saving?', 'Discard Changes', 'danger']);
await click($('#alert-cancel'));
check('Cancel stays in the editor', !$('#alert-dialog').hasAttribute('open') && !$('#pipeline-view').hidden);
await click($('#pipeline-close'));
await click($('#alert-confirm'));
check('Discard Changes goes back to the board', $('#pipeline-view').hidden && !document.body.classList.contains('editing-pipeline'));

// the board badge of a ticket that is on steps side by side
const created = await (await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Shaped', project: 'alpha' }) })).json();
await fetch(`/api/items/${created.id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'To Do' }) });
const agent = (path, body) => fetch(`/api/agent${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' }, body: JSON.stringify(body) });
await agent(`/items/${created.id}/claim`, { agent: 'aider' });
await agent(`/items/${created.id}/step`, { step: 0, output: 'o' });
await agent(`/items/${created.id}/step`, { step: 1, output: 'o' });
await agent(`/items/${created.id}/step`, { step: 3, output: 'o' });
await fetch('/api/harness/config', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: 'alpha' }) });
await click($('#projects .project'));
await wait(2600);
same('a card says which steps it is on', $$('.badge.step').map((b) => b.textContent), ['steps 3–4/6: Review + Tests (1 of 2 done)']);

// --- the board: toolbar, search and filters
const press = async (key, init = {}) => { fire(document.activeElement ?? document.body, 'keydown', { key, metaKey: false, ctrlKey: false, altKey: false, ...init }); await wait(80); };
const tokens = () => $$('#filter-tokens .token').map((token) => token.textContent);
same('the toolbar says whose tickets these are', [$('#board-title').textContent, $('#board-count').textContent], ['alpha', '1 ticket']);
same('columns have a dot, a name and a count', $$('.column > header').map((h) => [h.querySelector('.dot') !== null, h.querySelector('h2').textContent, h.querySelector('.count').textContent].join(' ')), ['true Backlog 0', 'true To Do 0', 'true In Progress 1', 'true Review 0', 'true Done 0']);
check('no filter in force, no line about filters', $('#scope').hidden && $('#filters').hidden);
await type('#search', 'nothing-like-this');
same('typing in the search field of the toolbar filters the board', [$$('.card').length, $('#scope').hidden, $('#filter-summary').textContent, tokens()], [0, false, 'Showing 0 of 1 tickets', ['“nothing-like-this”']]);
await click($('#scope-clear'));
same('Clear Filters brings the tickets back', [$$('.card').length, $('#scope').hidden, $('#search').value], [1, true, '']);
await click($('#filters-toggle'));
check('the Filters button opens its popover', !$('#filters').hidden && $('#filters-toggle').getAttribute('aria-expanded') === 'true');
$('#filters [name=maxPriority]').value = '0';
fire($('#filters [name=maxPriority]'), 'input');
await wait(20);
same('a filter in force marks the button and is named', [$('#filters-toggle').classList.contains('on'), tokens(), $$('.card').length], [true, ['Priority up to 0'], 0]);
await click($('#clear-filters'));
check('and can be cleared in the popover, which stays open', $$('.card').length === 1 && !$('#filters').hidden && !$('#filters-toggle').classList.contains('on'));
fire(document.body, 'pointerdown');
check('a press elsewhere closes the popover', $('#filters').hidden && $('#filters-toggle').getAttribute('aria-expanded') === 'false');

// --- menus
await click($('#more-open'));
same('the More button opens its menu', [$('#more-menu').hidden, $$('#more-menu button, #more-menu a').filter((item) => !item.hidden).map((item) => item.textContent)], [false, ['Plan Tickets…', 'Lessons', 'Import CSV…', 'Download Backup', 'API Documentation', 'Settings…', 'Keyboard Shortcuts']]);
same('Download Backup is a link to the copy of the database', [$('#backup-download').getAttribute('href'), $('#backup-download').hasAttribute('download')], ['/api/backup', true]);
await click($('#import-items'));
check('a menu item opens its sheet and closes the menu', $('#import-dialog').hasAttribute('open') && $('#more-menu').hidden);
await click($('#import-cancel'));
await click($('#harness-state'));
check('the harness button says what the harness is doing, with the switch to start it by itself', !$('#harness-popover').hidden && /^Idle\./.test($('#harness-detail').textContent) && $('#harness-popover #harness-auto') !== null, $('#harness-detail').textContent);
await press('Escape');
check('Escape closes it', $('#harness-popover').hidden);
check('Start is offered while the harness is idle, Stop is not', !$('#harness-start').hidden && $('#harness-stop').hidden);
fire($('.card'), 'contextmenu', { clientX: 300, clientY: 200 });
await wait(20);
same('a right-click on a ticket opens its menu', [$('#card-menu').hidden, $$('#card-menu button').map((b) => b.textContent)], [false, ['Open', 'Backlog', 'To Do', 'In Progress', 'Review', 'Done', 'Archive', 'Delete…']]);
same('the column the ticket is in is ticked', $$('#card-menu button').filter((b) => b.querySelector('use').getAttribute('href') === '#i-check').map((b) => b.textContent), ['In Progress']);
await click($$('#card-menu button').at(-1));
same('Delete asks in an alert, with Cancel under the Return key', [$('#alert-dialog').hasAttribute('open'), $('#alert-title').textContent, $('#alert-confirm').textContent, document.activeElement?.id, $('#card-menu').hidden], [true, `Delete ticket #${created.id}?`, 'Delete', 'alert-cancel', true]);
await click($('#alert-cancel'));
await wait(100);
check('Cancel keeps the ticket', $$('.card').length === 1);

// --- the inspector
await click($('.card'));
await wait(200);
check('a click on a ticket opens the inspector on its details', !$('#panel').hidden && !pane('details').hidden && pane('comments').hidden && !$('#panel-tabs').hidden);
same('with its heading and its title', [$('#panel-heading').textContent, $('#panel .title-field').value], [`Ticket #${created.id} · In Progress`, 'Shaped']);
check('the ticket is marked on the board', $('.card').classList.contains('selected'));
check('a ticket that is not in Review has Save as its button', $('#approve').hidden && $('#reject').hidden && $('#save-item').classList.contains('primary'));
await click($('#panel-tabs [data-pane=comments]'));
check('a tab shows its pane', pane('details').hidden && !pane('comments').hidden && $('#panel-tabs [data-pane=comments]').getAttribute('aria-selected') === 'true');
same('the tab counts the comments', $('#comments-count').textContent, String($$('#comments .comment').length));
$('#comment-body').value = 'Looks fine so far.';
await submit($('#comment-submit'));
await wait(300);
check('a comment is added', $$('#comments .comment').some((c) => c.querySelector('.text').textContent === 'Looks fine so far.'));
await click($('#panel-tabs [data-pane=work]'));
check('the Work tab lists the runs or says that there is nothing yet', !pane('work').hidden && ($('#work-empty').hidden !== $('#runs-box').hidden || !$('#changes-box').hidden));
$('#panel .title-field').value = 'Shaped again';
await submit($('#save-item'));
await wait(400);
same('Save at the foot of the inspector saves the title above the tabs', (await (await fetch(`/api/items/${created.id}`)).json()).title, 'Shaped again');
same('and the card follows', $('.card .card-title').textContent, 'Shaped again');

// --- what was typed in a ticket is not thrown away without a word
check('the comment is shown as Markdown would have it', $$('#comments .comment .text.markdown p').length > 0 && $$('#comments .comment .text strong').some((b) => /^Step \d/.test(b.textContent)), $('#comments').innerHTML.slice(0, 200));
await click($('#panel-tabs [data-pane=details]'));
$('#item-form [name=description]').value = 'Typed and not saved.';
$('#panel-close').focus();
await press('Escape');
same('Escape with unsaved text asks first', [$('#alert-dialog').hasAttribute('open'), $('#alert-title').textContent, $('#alert-confirm').textContent], [true, `Discard your changes to ticket #${created.id}?`, 'Discard Changes']);
await click($('#alert-cancel'));
check('Cancel keeps the ticket open and the text in it', !$('#panel').hidden && $('#item-form [name=description]').value === 'Typed and not saved.');
await click($('.card'));
await wait(200);
check('a click on its own card leaves the text alone', !$('#alert-dialog').hasAttribute('open') && $('#item-form [name=description]').value === 'Typed and not saved.');
await click($('#panel-close'));
await click($('#alert-confirm'));
check('Discard Changes closes it', $('#panel').hidden);
await click($('.card'));
await wait(200);
check('and the text is gone', $('#item-form [name=description]').value !== 'Typed and not saved.');
fire($('#panel-resize'), 'keydown', { key: 'ArrowLeft' });
same('the left arrow on the edge of the inspector makes it wider', document.documentElement.style.getPropertyValue('--inspector-width'), '416px');
fire($('#panel-resize'), 'dblclick');
same('a double click gives it its first width back', document.documentElement.style.getPropertyValue('--inspector-width'), '400px');

// --- keys
$('#panel-close').focus();
await press('Escape');
check('Escape closes the ticket', $('#panel').hidden && !$('.card').classList.contains('selected'));
await press('?');
same('? lists the shortcuts', [$('#shortcuts-dialog').hasAttribute('open'), $$('#shortcuts-list dt').length, $$('#shortcuts-list dt')[0].textContent, $$('#shortcuts-list dd')[0].textContent], [true, 11, 'New ticket', 'N']);
await press('n');
check('a single key does nothing while a sheet is open', $('#panel').hidden);
await click($('#shortcuts-close'));
await press('n');
check('N opens a new ticket: fields and nothing else', !$('#panel').hidden && $('#panel-heading').textContent === 'New Ticket' && $('#panel-tabs').hidden && $('#delete-item').hidden && $('#save-item').textContent === 'Create' && document.activeElement === $('#panel .title-field'));
await press('n');
check('typing an n in the title is not a shortcut', $('#panel-heading').textContent === 'New Ticket');
$('#panel .title-field').value = 'From the keyboard';
await press('s', { metaKey: true });
await wait(500);
const made = (await (await fetch('/api/items?project=alpha')).json()).find((item) => item.title === 'From the keyboard');
check('Command-S saves it', made !== undefined && $('#panel-heading').textContent === `Ticket #${made?.id} · Backlog`, $('#panel-heading').textContent);
$('#panel-close').focus();
await press('Escape');
await press('ArrowDown');
check('an arrow key goes to the first ticket', document.activeElement?.dataset?.id === String(made?.id), document.activeElement?.outerHTML?.slice(0, 80));
await press('ArrowRight');
check('and on to the next column that has one', document.activeElement?.dataset?.id === String(created.id));
await press('/');
check('/ goes to the search field', document.activeElement === $('#search'));
await press('p');
check('and P typed there is a letter, not the pipeline', $('#pipeline-view').hidden);
$('#search').blur();
await press('[');
check('[ minimises the panel at the left', $('#sidebar').classList.contains('minimised'));
await press('[');

// deleting through the menu, for real this time
fire($(`.card[data-id="${made.id}"]`), 'contextmenu', { clientX: 10, clientY: 10 });
await wait(20);
await click($$('#card-menu button').at(-1));
await click($('#alert-confirm'));
await wait(400);
same('Delete in the alert deletes the ticket', $$('.card').map((c) => c.dataset.id), [String(created.id)]);

// --- the log of the harness follows by itself
await click($('#harness-logs'));
await wait(300);
const firstLog = $('#logs-text').textContent;
check('the Log button opens the live log, which needs no Refresh button', $('#logs-dialog').hasAttribute('open') && /^line \d+$/.test(firstLog) && $('#logs-refresh').hidden && /Refreshes by itself every 1\.5 seconds/.test($('#logs-status').textContent), `${firstLog} | ${$('#logs-status').textContent}`);
await wait(3400);
const laterLog = $('#logs-text').textContent;
check('and it is refreshed by itself about every 1.5 seconds', Number(laterLog.slice(5)) >= Number(firstLog.slice(5)) + 2, `${firstLog} -> ${laterLog}`);
await click($('#logs-close'));
const askedFor = logCalls;
await wait(1900);
same('closing the sheet stops that', logCalls, askedFor);

// --- the other ways into Settings: the More menu, and the popover of the harness
await click($('#more-open'));
await click($('#settings-open'));
await wait(300);
check('Settings… in the More menu opens Settings and closes the menu', $('#settings-dialog').hasAttribute('open') && $('#more-menu').hidden);
await click($('#settings-tabs [data-pane=budgets]'));
await click($('#settings-close'));
await click($('#harness-state'));
await click($('#harness-popover-settings'));
await wait(300);
check('Harness Settings… in the popover of the harness opens Settings on General, wherever it was left', $('#settings-dialog').hasAttribute('open') && !$('#settings-form [data-pane=general]').hidden && $('#settings-form [data-pane=budgets]').hidden && $('#harness-popover').hidden);
await click($('#settings-close'));

// --- Settings: panes, and one Save for all of them
await press(',');
await wait(300);
check('the comma opens Settings on its first pane', $('#settings-dialog').hasAttribute('open') && !$('#settings-form [data-pane=general]').hidden && $('#settings-form [data-pane=long]').hidden);
await click($('#settings-tabs [data-pane=long]'));
check('a tab shows its pane', $('#settings-form [data-pane=general]').hidden && !$('#settings-form [data-pane=long]').hidden);
same('which has the fields for long tickets', ['history_chars', 'diff_chars', 'diff_parts'].map((n) => $(`#settings-form [name=${n}]`)?.value), ['30000', '20000', '8']);
$('#settings-form [name=diff_parts]').value = '6';
check('the project on screen has a pane of its own', !$('#settings-tab-project').hidden);
await click($('#settings-tab-project'));
same('whose fields belong to their own form', [$('#project-settings-heading').textContent, $('#project-settings-form').elements.base_branch?.placeholder], ['Only for alpha', 'As for all projects']);
$('#project-settings-form').elements.base_branch.value = 'develop';
await submit($('#settings-save'));
await wait(500);
same('Save saves every pane and closes the sheet', [$('#settings-dialog').hasAttribute('open'), $('#settings-error').textContent, $('#project-settings-error').textContent], [false, '', '']);
same('the server has both', [(await (await fetch('/api/harness/config')).json()).diff_parts, (await (await fetch('/api/projects/alpha/settings')).json()).base_branch], [6, 'develop']);
await click($('#harness-settings'));
await wait(300);
check('Settings opens again on the pane it was left on', $('#settings-dialog').hasAttribute('open') && !$('#project-settings').hidden);
$('#settings-form [name=timeout_minutes]').value = '0';
await submit($('#settings-save'));
await wait(300);
check('what the server or the browser refuses keeps the sheet open', $('#settings-dialog').hasAttribute('open'));
await click($('#settings-close'));
same('Cancel closes it without saving', [$('#settings-dialog').hasAttribute('open'), (await (await fetch('/api/harness/config')).json()).timeout_minutes > 0], [false, true]);

// --- tickets started on work that waits for review, and what changed since the last review
await press(',');
await wait(300);
check('Settings has the switch for starting tickets on work in Review, off to begin with', $('#settings-form [name=build_on_review]')?.checked === false);
$('#settings-form [name=build_on_review]').checked = true;
await submit($('#settings-save'));
await wait(500);
same('Save sends it', [$('#settings-dialog').hasAttribute('open'), (await (await fetch('/api/harness/config')).json()).build_on_review], [false, true]);
const human = async (method, path, body) => (await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const reworked = await human('POST', '/api/items', { title: 'Reworked', project: 'alpha' });
const onTop = await human('POST', '/api/items', { title: 'On top of it', project: 'alpha', blocked_by: [reworked.id] });
for (const id of [reworked.id, onTop.id]) await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
const handOver = async (id, head) => {
  await agent(`/items/${id}/claim`, { agent: 'aider' });
  await agent(`/items/${id}/review`, { summary: 'Done.', docs_updated: false, docs_skipped_reason: 'No docs.', head });
};
await handOver(reworked.id, 'a'.repeat(40));
await human('POST', `/api/items/${reworked.id}/move`, { status: 'To Do', comment: 'One more thing.' });
await handOver(reworked.id, 'b'.repeat(40));
await wait(3400);
const cardOf = (id) => $$('.card').find((card) => card.dataset.id === String(id));
same('a ticket whose blocker is in Review says what it will be started on, and is not called blocked', [cardOf(onTop.id)?.querySelector('.badge.files')?.textContent, [...(cardOf(onTop.id)?.querySelectorAll('.badge') ?? [])].some((badge) => badge.textContent.startsWith('blocked by'))], [`builds on #${reworked.id}`, false]);
await click(cardOf(reworked.id));
await wait(500);
await click($('#panel-tabs [data-pane=work]'));
same('a ticket that was reviewed before opens on what changed since', [$('#changes-status').textContent, $('#changes-scope').hidden, $('#changes-scope').textContent, $$('#changes-files li').length], [`Since the last review, 1 file changed on botthebuilder/${reworked.id}-reworked:`, false, 'Show All Changes', 1]);
same('the launcher was asked to count from the commit of that review', diffs.at(-1), { ticket: reworked.id, since: 'a'.repeat(40) });
await click($('#changes-view'));
same('the diff says so too', [$('#diff-dialog').hasAttribute('open'), $('#diff-heading').textContent, $('#diff-status').textContent.startsWith(`What changed on botthebuilder/${reworked.id}-reworked since the last review`)], [true, `Changes of #${reworked.id} Since the Last Review`, true]);
await click($('#diff-close'));
await click($('#changes-scope'));
await wait(300);
same('one button shows all changes instead', [$('#changes-status').textContent, $('#changes-scope').textContent, $$('#changes-files li').length, diffs.at(-1).since], [`The branch botthebuilder/${reworked.id}-reworked changes 2 files compared with main:`, 'Show Changes Since Last Review', 2, undefined]);
await click($('#changes-scope'));
await wait(300);
same('and goes back', [$('#changes-scope').textContent, $$('#changes-files li').length], ['Show All Changes', 1]);
await agent(`/items/${onTop.id}/claim`, { agent: 'aider' });
await click(cardOf(onTop.id));
await wait(500);
same('the ticket that was started on it says what it is built on', $('#blocked-status').textContent, `Built on the work of #${reworked.id}, which is not Done yet. Approve #${reworked.id} first: this ticket's branch holds that work too. The changes shown for this ticket leave it out.`);
await click($('#panel-tabs [data-pane=work]'));
await click($('#changes-load'));
await wait(300);
same('its changes are compared with that work too, and it was never reviewed', [$('#changes-status').textContent, $('#changes-scope').hidden], [`The branch botthebuilder/${onTop.id}-reworked changes 2 files compared with main and the work of #${reworked.id}, which this ticket is built on:`, true]);
await press('Escape');
same('no box of the browser was used', boxes, []);

} catch (error) { crashed = error; }
same('no errors while clicking through', errors, []);
console.error = consoleError;
let failed = 0;
for (const [ok, what, detail] of checks) { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` -- ${detail}`}`); }
console.log(`\n${checks.length - failed} of ${checks.length} checks passed`);
if (crashed) { console.log('STOPPED AT: ' + crashed.stack.split('\n').slice(0, 4).join('\n')); console.log('inspector: ' + document.querySelector('#pipeline-inspector').outerHTML.slice(0, 600)); failed += 1; }
server.closeAllConnections(); server.close();
process.exit(failed ? 1 : 0);
