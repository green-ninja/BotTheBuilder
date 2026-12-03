// A check of the board's page without a browser: runs public/app.js against a simulated page (jsdom) that talks
// to the real server, and clicks through the left panel, the pipeline editor and Settings. It finds what the
// tests of the DOM-free modules cannot: a handler that throws, a field that is not there, a click that lands on
// the wrong thing. It does not see layout: how the page looks still has to be looked at.
//
// jsdom is not a dependency of the project. Install it somewhere and say where:
//
//   docker run --rm -v "$PWD":/work:ro -w /work node:26.13.1 sh -c \
//     'mkdir /jsdom && cd /jsdom && npm init -y >/dev/null && npm install jsdom@26 >/dev/null && cd /work && JSDOM_DIR=/jsdom node scripts/ui-smoke.mjs'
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
const launcher = {
  status: async () => ({ state: 'idle', exit_code: null, default_repo: '', env_names: [], agent: 'aider', projects_dir: '/projects', repos: ['alpha', 'webGame'], max_slots: 1 }),
  start: async () => launcher.status(), stop: async () => launcher.status(), logs: async () => '', repos: async () => ({ projects_dir: '/projects', repos: ['alpha', 'webGame'], default_repo: '' }),
};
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
let confirmAnswer = true; const confirms = [];
globalThis.confirm = window.confirm = (text) => { confirms.push(text); return confirmAnswer; };
globalThis.alert = window.alert = () => {};
for (const [name, fn] of [['showModal', function () { this.setAttribute('open', ''); }], ['close', function () { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); }]]) {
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
same('an arrow key on the edge widens the panel', $('#sidebar').style.getPropertyValue('--sidebar-width'), '236px');

// --- the pipeline editor
await click($('#harness-pipeline'));
await wait(300);
check('the editor is open in place of the board', !$('#pipeline-view').hidden && document.body.classList.contains('editing-pipeline'));
same('six blocks, one per column', blocks().map((c) => c.length), [1, 1, 1, 1, 1, 1]);
same('block names', blocks().flat(), ['Plan', 'Check the plan against the codebase', 'Write the code', 'Review the code', 'Fix the review findings', 'Quality assurance']);
check('arrows are drawn', $$('#pipeline-flow svg path.pipe-arrow').length === 1 + 6 + 5, `${$$('#pipeline-flow svg path.pipe-arrow').length} paths`);
check('with nothing chosen the inspector shows what holds for every step', $('#pipeline-inspector h3').textContent === 'For every step' && $('#pipeline-inspector [name=max_returns]') !== null);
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
check('the first step cannot move left', buttons()['← Move left'].disabled === true);
await click(buttons()['Move right →']);
same('move right swaps with the neighbour', blocks().slice(0, 2), [['Check the plan against the codebase'], ['Plan']]);
await click(buttons()['← Move left']);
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
await click(buttons()['Remove this step']);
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

// leaving with changes asks
confirmAnswer = false;
await click($('#pipeline-close'));
check('leaving with changes asks, and "no" stays', confirms.length === 1 && !$('#pipeline-view').hidden, confirms.join(' | '));
confirmAnswer = true;
await click($('#pipeline-close'));
check('"yes" goes back to the board', $('#pipeline-view').hidden && !document.body.classList.contains('editing-pipeline'));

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

// pop-ups still open and close
await click($('#harness-settings'));
await wait(200);
check('Settings opens', $('#settings-dialog').hasAttribute('open'));
same('and has the fields for long tickets', ['history_chars', 'diff_chars', 'diff_parts'].map((n) => $(`#settings-form [name=${n}]`)?.value), ['30000', '20000', '8']);

} catch (error) { crashed = error; }
same('no errors while clicking through', errors, []);
console.error = consoleError;
let failed = 0;
for (const [ok, what, detail] of checks) { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` -- ${detail}`}`); }
console.log(`\n${checks.length - failed} of ${checks.length} checks passed`);
if (crashed) { console.log('STOPPED AT: ' + crashed.stack.split('\n').slice(0, 4).join('\n')); console.log('inspector: ' + document.querySelector('#pipeline-inspector').outerHTML.slice(0, 600)); failed += 1; }
server.closeAllConnections(); server.close();
process.exit(failed ? 1 : 0);
