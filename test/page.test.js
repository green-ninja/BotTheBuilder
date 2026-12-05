// The page: its modules without DOM access (public/*.js), and what index.html, app.js and style.css have to contain
// for them to work.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_FILTERS, activeFilterCount, filterTokens, fullColumnIndex, matchesFilters } from '../public/filters.js';
import { placeAt, placeUnder } from '../public/floating.js';
import { closeOnOutsideClick, dismiss, outsideFrame } from '../public/dismiss.js';
import { OTHER_MODEL, modelChoices } from '../public/models.js';
import { harnessEvents, reconcileNotice } from '../public/notice.js';
import { arrowPath, stepGaps, storedStep } from '../public/pipeline.js';
import { SHORTCUTS, keyLabels, nextCard, shortcutFor } from '../public/shortcuts.js';
import { INSPECTOR, SIDEBAR, draggedLayout, inspectorWidth, keyedLayout, nameHue, projectEntries, projectInitials, storedInspectorWidth, storedLayout } from '../public/sidebar.js';
import { parseInline, parseMarkdown } from '../public/markdown.js';
import { ROOT } from './helpers.js';

test('board filters: dates, text, priority and archived state', () => {
  // Timestamps are built from local dates, because the filter works in the viewer's time zone.
  const at = (year, month, day, hour = 12, minute = 0) => new Date(year, month - 1, day, hour, minute).toISOString();
  const item = {
    id: 12,
    title: 'Add CSV export',
    description: 'Users need the Report table',
    acceptance_criteria: '- opens in Excel',
    priority: 2,
    claimed_by: 'claude-1',
    created_at: at(2026, 11, 10, 0, 0),
    updated_at: at(2026, 11, 20, 23, 59),
    archived_at: null,
  };
  const shown = (overrides, ticket = item) => matchesFilters(ticket, { ...DEFAULT_FILTERS, ...overrides });

  assert.equal(shown({}), true, 'no filters: every active ticket is shown');
  // The search also finds a ticket by its assignee, which stays on it after the agent has handed it over.
  assert.deepEqual([shown({ text: 'qa-agent' }, { ...item, claimed_by: null, assignee: 'qa-agent' }), shown({ text: 'qa-agent' })], [true, false]);

  // Date ranges include both end days, from the first minute to the last.
  assert.equal(shown({ createdFrom: '2026-11-10' }), true, 'created at 00:00 on the from day');
  assert.equal(shown({ createdFrom: '2026-11-11' }), false);
  assert.equal(shown({ createdTo: '2026-11-10' }), true);
  assert.equal(shown({ createdTo: '2026-11-09' }), false);
  assert.equal(shown({ createdFrom: '2026-11-01', createdTo: '2026-11-30' }), true);
  assert.equal(shown({ updatedTo: '2026-11-20' }), true, 'updated at 23:59 on the to day');
  assert.equal(shown({ updatedTo: '2026-11-19' }), false);
  assert.equal(shown({ updatedFrom: '2026-11-20', updatedTo: '2026-11-20' }), true, 'a single day');
  assert.equal(shown({ updatedFrom: '2026-11-21' }), false);
  assert.equal(shown({ createdFrom: '2026-11-01', updatedFrom: '2026-11-21' }), false, 'all filters must match');
  assert.equal(shown({ createdTo: '2026-12-31' }, { ...item, created_at: at(2026, 12, 31, 23, 59) }), true, 'year end');
  assert.equal(shown({ createdTo: '2026-12-31' }, { ...item, created_at: at(2027, 1, 1, 0, 0) }), false);

  // Text: every word must appear somewhere; case does not matter.
  assert.equal(shown({ text: 'csv' }), true, 'title');
  assert.equal(shown({ text: 'REPORT' }), true, 'description');
  assert.equal(shown({ text: 'excel' }), true, 'acceptance criteria');
  assert.equal(shown({ text: '#12' }), true, 'id');
  assert.equal(shown({ text: 'claude' }), true, 'claiming agent');
  assert.equal(shown({ text: '  export   table ' }), true, 'several words, extra spaces');
  assert.equal(shown({ text: 'export login' }), false, 'one word missing');
  assert.equal(shown({ text: 'null' }, { ...item, claimed_by: null }), false, 'an unclaimed ticket does not match "null"');

  assert.equal(shown({ maxPriority: '2' }), true);
  assert.equal(shown({ maxPriority: '1' }), false);
  assert.equal(shown({ maxPriority: '0' }, { ...item, priority: 0 }), true);

  // Archived tickets are hidden unless asked for.
  const archived = { ...item, archived_at: at(2026, 11, 25) };
  assert.equal(shown({}, archived), false, 'hidden by default');
  assert.equal(shown({ archived: 'archived' }, archived), true);
  assert.equal(shown({ archived: 'archived' }), false);
  assert.equal(shown({ archived: 'all' }, archived), true);
  assert.equal(shown({ archived: 'all' }), true);
  assert.equal(shown({ archived: 'all', text: 'login' }, archived), false);

  assert.equal(activeFilterCount(DEFAULT_FILTERS), 0);
  assert.equal(activeFilterCount({ ...DEFAULT_FILTERS, text: 'x', archived: 'all', updatedTo: '2026-11-20' }), 3);
});

test('a drop on a filtered board lands next to the visible neighbour in the full column', () => {
  const column = [10, 11, 12, 13, 14]; // every movable ticket of the column, without the dragged one
  assert.equal(fullColumnIndex(column, column, 0), 0, 'unfiltered: same index');
  assert.equal(fullColumnIndex(column, column, 3), 3);
  assert.equal(fullColumnIndex(column, column, 5), 5, 'unfiltered: below the last');
  assert.equal(fullColumnIndex(column, [11, 13], 0), 1, 'above visible #11');
  assert.equal(fullColumnIndex(column, [11, 13], 1), 3, 'above visible #13, below hidden #12');
  assert.equal(fullColumnIndex(column, [11, 13], 2), 4, 'directly below visible #13, above hidden #14');
  assert.equal(fullColumnIndex(column, [], 0), 5, 'nothing visible: bottom of the column');
  assert.equal(fullColumnIndex([], [], 0), 0, 'empty column');
});

test('the warning line can be closed, stays closed while it says the same, and returns when there is something new', () => {
  const stopped = 'The Aider harness stopped with an error (exit code 143) and will not start again by itself.';
  const other = 'The Aider harness is not ready, so tickets in To Do are not picked up.';
  // Nothing closed: a message is shown, no message is not.
  assert.deepEqual(reconcileNotice(stopped, '', 'exited'), { show: true, dismissed: '' });
  assert.deepEqual(reconcileNotice('', '', 'idle'), { show: false, dismissed: '' });
  // Closed: it stays away for as long as it says the same thing, look after look, and across a reload.
  assert.deepEqual(reconcileNotice(stopped, stopped, 'exited'), { show: false, dismissed: stopped });
  // A server that has just restarted does not know the harness state yet and says nothing for a moment: that is not "over".
  assert.deepEqual(reconcileNotice('', stopped, 'unknown'), { show: false, dismissed: stopped });
  // Something else to say: shown, and the old closing is forgotten.
  assert.deepEqual(reconcileNotice(other, stopped, 'needs_config'), { show: true, dismissed: '' });
  assert.deepEqual(reconcileNotice(`${stopped} A ticket is waiting for your answer to a question: #7.`, stopped, 'exited'), { show: true, dismissed: '' });
  // The trouble is over (the human pressed Start): forgotten, so the same words are shown if it happens again.
  assert.deepEqual(reconcileNotice('', stopped, 'running'), { show: false, dismissed: '' });
  assert.deepEqual(reconcileNotice(stopped, '', 'exited'), { show: true, dismissed: '' });

  // The page has the button inside the line, and the script wires it up and keeps the choice in the browser.
  const html = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /<div id="harness-notice" class="notice" role="status" hidden>\s*<svg class="icon"><use href="#i-warning"\/><\/svg>\s*<span id="harness-notice-text"><\/span>\s*<button type="button" id="harness-notice-close" class="icon" aria-label="Close this message"/);
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(script, /\$\('#harness-notice-close'\)\.addEventListener\('click', dismissNotice\)/);
  assert.match(script, /reconcileNotice\(message, dismissedNotice, harness\.state\)/);
  assert.match(script, /localStorage\.setItem\(NOTICE_DISMISSED_KEY, message\)/);
});

test('notifications in the browser say what is new since the last look, once', () => {
  const ticket = (id, extra = {}) => ({ id, title: `T${id}`, project: '', ...extra });
  const quiet = { held: false, stopped: false, held_reason: null, questions: [], reviews: [ticket(1)], holds: [] };
  assert.deepEqual(harnessEvents(null, quiet), [], 'the first look has nothing to compare with');
  assert.deepEqual(harnessEvents(quiet, quiet), []);
  const busy = { ...quiet, questions: [ticket(2)], reviews: [ticket(1), ticket(3)], holds: [ticket(4, { reason: 'Its budget is used up: $1.10 of $1.00.' })] };
  assert.deepEqual(harnessEvents(quiet, busy), [
    'Ticket #2 "T2" needs your answer.',
    'Ticket #3 "T3" is ready for your review.',
    'Ticket #4 "T4" is on hold. Its budget is used up: $1.10 of $1.00.',
  ]);
  assert.deepEqual(harnessEvents(busy, busy), [], 'what was there at the last look is not said again');
  assert.deepEqual(harnessEvents(busy, quiet), [], 'and something going away is no news');
  assert.deepEqual(harnessEvents(quiet, { ...quiet, held: true }), ['The harness stopped with an error and will not start again by itself.']);
  assert.deepEqual(harnessEvents(quiet, { ...quiet, held: true, held_reason: 'The last 3 harness runs all failed.' }), ['The last 3 harness runs all failed.']);
  assert.deepEqual(harnessEvents(quiet, { ...quiet, held: true, stopped: true }), [], 'a stop by the human themselves is not news to them');
  // The page uses it for the Notification API, behind a switch the human sets in this browser.
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(script, /browserNotifications\(\) && harness\.configured\) for \(const text of harnessEvents\(lastHarness, harness\)\) new Notification\(/);
});

test('projects are listed in a panel at the left that can be resized and minimised to their initials', () => {
  // Minimised, a project is its initials: the first letters of two words, where a capital inside a name starts a word too.
  for (const [name, letters] of [['BotTheBuilder', 'BT'], ['webGame', 'WG'], ['web-game', 'WG'], ['my_new.project', 'MN'], ['notes', 'NO'], ['API', 'AP'], ['APIServer', 'AS'], ['shop2', 'S2'], ['x', 'X'], ['42', '42'], ['---', '--'], ['', '–']]) {
    assert.equal(projectInitials(name), letters, name);
  }
  assert.deepEqual([nameHue('alpha'), nameHue('alpha'), nameHue('') >= 0 && nameHue('beta') < 8], [nameHue('alpha'), nameHue('alpha'), true], 'a project keeps its colour');

  // The entries: every project folder, the one on screen marked, with what a pointer resting on it is told.
  const answer = { current: 'alpha', projects: [{ name: 'alpha', exists: true, tickets: 4, open: 3 }, { name: 'webGame', exists: true, tickets: 1, open: 1 }, { name: 'gone', exists: false, tickets: 2, open: 0 }, { name: '', exists: true, tickets: 0, open: 0 }] };
  assert.deepEqual(
    projectEntries(answer).map((entry) => [entry.name, entry.label, entry.initials, entry.current, entry.missing, entry.open, entry.title]),
    [
      ['alpha', 'alpha', 'AL', true, false, 3, 'alpha · 3 open tickets · on screen now'],
      ['webGame', 'webGame', 'WG', false, false, 1, 'webGame · 1 open ticket'],
      ['gone', 'gone', 'GO', false, true, 0, 'gone (folder missing) · 0 open tickets'],
    ],
    'tickets without a project are not listed while there are none',
  );
  // They are listed once there are some, or while the board shows them. And the project on screen is always there.
  const loose = { ...answer, projects: answer.projects.map((project) => (project.name === '' ? { ...project, tickets: 2, open: 2 } : project)) };
  assert.deepEqual(projectEntries(loose).at(-1).title, '(no project) · 2 open tickets');
  assert.deepEqual(projectEntries({ ...answer, current: '' }).map((entry) => [entry.label, entry.initials, entry.current]).at(-1), ['(no project)', '–', true]);
  assert.deepEqual(projectEntries({ current: 'new', projects: [] }).map((entry) => [entry.name, entry.current, entry.open]), [['new', true, 0]]);

  // The width: as it was left in this browser, within limits; nothing stored gives the width to start with.
  assert.deepEqual(storedLayout(), { width: SIDEBAR.initial, minimised: false });
  assert.deepEqual(storedLayout({ width: null, minimised: null }), { width: 220, minimised: false });
  assert.deepEqual(storedLayout({ width: '300', minimised: 'yes' }), { width: 300, minimised: true });
  assert.deepEqual([storedLayout({ width: '5' }).width, storedLayout({ width: '9999' }).width, storedLayout({ width: 'wide' }).width], [160, 480, 220]);
  // Dragging the edge: the width follows the pointer within the limits. Far to the left minimises, and the width is kept for later.
  const layout = { width: 300, minimised: false };
  assert.deepEqual(draggedLayout(250.4, layout), { width: 250, minimised: false });
  assert.deepEqual([draggedLayout(130, layout), draggedLayout(900, layout)], [{ width: 160, minimised: false }, { width: 480, minimised: false }]);
  assert.deepEqual(draggedLayout(109, layout), { width: 300, minimised: true });
  assert.deepEqual(draggedLayout(200, { width: 300, minimised: true }), { width: 200, minimised: false }, 'dragging out again opens it');
  // The same with the arrow keys, for those who do not use a mouse.
  assert.deepEqual(keyedLayout('ArrowRight', layout), { width: 316, minimised: false });
  assert.deepEqual(keyedLayout('ArrowLeft', layout), { width: 284, minimised: false });
  assert.deepEqual(keyedLayout('ArrowLeft', { width: 160, minimised: false }), { width: 160, minimised: true });
  assert.deepEqual(keyedLayout('ArrowRight', { width: 160, minimised: true }), { width: 160, minimised: false });
  assert.deepEqual(keyedLayout('ArrowRight', { width: 480, minimised: false }), { width: 480, minimised: false });
  assert.equal(keyedLayout('Enter', layout), layout, 'other keys are not for it');
  assert.equal(keyedLayout('ArrowLeft', { width: 300, minimised: true }).minimised, true);

  // The page: the list stands beside everything else, the dropdown is gone, and the pieces are wired up.
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const style = readFileSync(join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(page, /\n {2}<aside id="sidebar" class="sidebar" aria-label="BotTheBuilder and its projects">[^]*<div id="project-list" class="project-list" hidden>[^]*<ul id="projects" class="projects"><\/ul>[^]*<button type="button" id="new-project"[^]*<button type="button" id="harness-settings"[^]*<div id="sidebar-resize" class="sidebar-resize" role="separator" aria-orientation="vertical"[^]*<\/aside>\n\n {2}<div class="page">\n {4}<header id="toolbar" class="toolbar">/);
  // The name of the product heads the panel, not the top bar: it is there before there is any project, and minimised its mark is left.
  assert.match(page, /<aside id="sidebar"[^>]*>\n {4}<div class="sidebar-head">\n {6}<h1 class="brand" aria-label="BotTheBuilder" title="BotTheBuilder"><span class="brand-mark" aria-hidden="true">B<\/span><span class="sidebar-label">BotTheBuilder<\/span><\/h1>\n {6}<button type="button" id="sidebar-toggle"/);
  assert.equal(page.match(/<h1/g).length, 1);
  assert.ok(page.includes('<header id="toolbar" class="toolbar">'));
  assert.doesNotMatch(page.slice(page.indexOf('<header id="toolbar" class="toolbar">')), /<h1/);
  assert.match(script, /\$\('#project-list'\)\.hidden = !hasProjects\(\) && !harnessConfigured;/);
  assert.doesNotMatch(script, /\$\('#sidebar'\)\.hidden/, 'the panel itself is always there');
  assert.match(page, /<main id="board" class="board" aria-label="Kanban board"><\/main>\n\n {4}<section id="pipeline-view" class="pipeline-view" aria-label="Pipeline editor" hidden>[^]*?<\/section>\n {2}<\/div>\n/);
  assert.doesNotMatch(page, /<select id="project"|project-box/);
  assert.doesNotMatch(script, /\$\('#project'\)|project-box/);
  assert.match(script, /setSidebar\(draggedLayout\(move\.clientX - left, sidebarLayout\), \{ remember: false \}\)/);
  assert.match(script, /localStorage\.setItem\(SIDEBAR_WIDTH_KEY, String\(layout\.width\)\);\n\s*localStorage\.setItem\(SIDEBAR_MINIMISED_KEY, layout\.minimised \? 'yes' : 'no'\);/);
  // The panel floats above the board, so its width is a property of the whole page: the board and the toolbar start beside it.
  assert.equal(SIDEBAR.initial, 220);
});

test('every pop-up closes on a click outside its frame, as on Escape, and not on anything else', () => {
  const rect = { left: 100, top: 50, right: 500, bottom: 400 };
  assert.equal(outsideFrame(rect, { clientX: 99, clientY: 200 }), true);
  assert.equal(outsideFrame(rect, { clientX: 300, clientY: 401 }), true);
  for (const point of [{ clientX: 100, clientY: 50 }, { clientX: 500, clientY: 400 }, { clientX: 300, clientY: 200 }]) assert.equal(outsideFrame(rect, point), false, 'the frame and its border are inside');

  // A stand-in for a dialog: it keeps the listeners, so that events can be handed to them.
  const standIn = () => {
    const listeners = {};
    const closed = [];
    const dialog = { addEventListener: (type, listener) => (listeners[type] = listener), getBoundingClientRect: () => rect };
    closeOnOutsideClick(dialog, (which) => closed.push(which));
    const at = (target, clientX, clientY) => ({ target, clientX, clientY });
    return { dialog, closed, press: (...args) => listeners.pointerdown(at(...args)), click: (...args) => listeners.click(at(...args)) };
  };
  const field = { name: 'a field inside the dialog' };

  // Pressed and released on the dimmed area: closed. That area is reported as the dialog itself, outside its frame.
  let popup = standIn();
  popup.press(popup.dialog, 20, 20);
  popup.click(popup.dialog, 20, 20);
  assert.deepEqual(popup.closed, [popup.dialog]);
  // On the dialog's own padding, or on anything in it: not closed.
  popup = standIn();
  popup.press(popup.dialog, 110, 60);
  popup.click(popup.dialog, 110, 60);
  popup.press(field, 300, 200);
  popup.click(field, 300, 200);
  // A list that drops out beyond the frame belongs to its field.
  popup.press(field, 300, 450);
  popup.click(field, 300, 450);
  assert.deepEqual(popup.closed, []);
  // Text selected in a field, the mouse let go outside: the click is reported on the dialog, but it began inside.
  popup.press(field, 300, 200);
  popup.click(popup.dialog, 20, 20);
  assert.deepEqual(popup.closed, []);
  // Nor the other way round, nor a click without a press (the Enter key on a button), and one press serves one click.
  popup.press(popup.dialog, 20, 20);
  popup.click(field, 300, 200);
  popup.click(popup.dialog, 20, 20);
  assert.deepEqual(popup.closed, []);

  // Closing asks first, as Escape does: a dialog that refuses stays open, with or without requestClose in the browser.
  const asked = [];
  dismiss({ requestClose: () => asked.push('requestClose'), close: () => asked.push('close') });
  assert.deepEqual(asked, ['requestClose']);
  const old = (allows) => ({ events: [], dispatchEvent(event) { this.events.push([event.type, event.cancelable]); return allows; }, close() { this.events.push('closed'); } });
  const willing = old(true);
  dismiss(willing);
  assert.deepEqual(willing.events, [['cancel', true], 'closed']);
  const unwilling = old(false);
  dismiss(unwilling);
  assert.deepEqual(unwilling.events, [['cancel', true]]);

  // The page does this for every dialog there is, and every one of them is a modal dialog; the one for the board key refuses.
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(script, /for \(const dialog of document\.querySelectorAll\('dialog'\)\) closeOnOutsideClick\(dialog\);/);
  assert.match(script, /\$\('#unlock-dialog'\)\.addEventListener\('cancel', \(event\) => event\.preventDefault\(\)\);/);
  assert.equal(page.match(/<dialog /g).length, 14);
  assert.doesNotMatch(script, /\.show\(\)/, 'no dialog is opened without the dimmed area around it');
  // The reject and approve dialog takes being closed as "no": it resolves to null unless its form was confirmed.
  assert.match(script, /if \(moveDialog\.returnValue !== 'ok'\) resolve\(null\);/);
});

test('the pipeline editor offers a step the models that can be meant: those of the LLM server, or the short names its coding tool knows', () => {
  const names = (choices) => choices.groups.map((group) => [group.label, group.models.map((model) => model.name)]);
  const hosted = { tool: 'aider', model: 'sonnet', llm_url: '', llm: null, variables: [{ name: 'ANTHROPIC_API_KEY' }], env_names: ['DEEPSEEK_API_KEY'] };

  // Aider with a hosted model: the short names of the providers a key is stored for, here or in .env.
  let choices = modelChoices({ tool: '', model: '' }, hosted);
  assert.deepEqual([choices.tool, choices.inherited, choices.warning], ['aider', 'sonnet', '']);
  assert.deepEqual(names(choices), [['Anthropic (you have ANTHROPIC_API_KEY)', ['sonnet', 'opus', 'haiku']], ['DeepSeek (you have DEEPSEEK_API_KEY)', ['deepseek', 'r1']]]);
  assert.match(choices.hint, /^A short name stands for a model of that provider.*"Another model".*provider\/model/);
  // Without any key, all of them, each saying which key it needs. And without a model anywhere, that is said.
  choices = modelChoices({ tool: '', model: '' }, { ...hosted, model: '', variables: [], env_names: [] });
  assert.deepEqual(choices.groups.map((group) => group.label), ['Anthropic (needs ANTHROPIC_API_KEY in Settings)', 'OpenAI (needs OPENAI_API_KEY in Settings)', 'Google Gemini (needs GEMINI_API_KEY in Settings)', 'DeepSeek (needs DEEPSEEK_API_KEY in Settings)']);
  assert.match(choices.warning, /^No model is set in Settings, so this step has none\./);
  assert.equal(modelChoices({ tool: '', model: 'opus' }, { ...hosted, model: '' }).warning, '', 'a step that names its own has one');
  // What was used with this tool before is offered again, once, and not what the lists already hold.
  choices = modelChoices({ tool: '', model: '' }, hosted, ['openrouter/x/y', 'opus', 'sonnet', 'openrouter/x/y', '']);
  assert.deepEqual(names(choices).at(-1), ['Used here before', ['openrouter/x/y']]);
  assert.deepEqual(choices.names, ['sonnet', 'opus', 'haiku', 'deepseek', 'r1', 'openrouter/x/y']);

  // Aider with a local LLM server: that server's models, and nothing else, with the one in use marked.
  const server = { tool: 'aider', model: 'ignored-while-a-server-is-set', llm_url: 'http://localhost:9931', llm_model: '', llm: { url: 'http://localhost:9931', models: ['org/big:Q4', 'org/small:Q8'], model: 'org/big:Q4', vision: true, error: null }, variables: [], env_names: [] };
  choices = modelChoices({ tool: '', model: '' }, server, ['sonnet']);
  assert.deepEqual([choices.inherited, choices.warning], ['org/big:Q4', '']);
  assert.deepEqual(choices.groups, [{ label: 'On your LLM server (http://localhost:9931)', models: [{ name: 'org/big:Q4', note: 'the one in use now, accepts images' }, { name: 'org/small:Q8', note: '' }] }]);
  assert.match(choices.hint, /^Your LLM server offers 2 models\./);
  assert.match(modelChoices({ tool: '', model: 'sonnet' }, server).warning, /^"sonnet" is not among the models your LLM server offers right now\./);
  // One model: nothing to choose, and that is said rather than left as a puzzle.
  choices = modelChoices({ tool: '', model: '' }, { ...server, llm: { ...server.llm, models: ['org/big:Q4'], vision: false } });
  assert.deepEqual(choices.groups[0].models, [{ name: 'org/big:Q4', note: 'the one in use now' }]);
  assert.match(choices.hint, /^Your LLM server offers one model, so there is nothing to choose between/);
  // A server that does not answer: no list, but the reason, and a name can still be typed.
  choices = modelChoices({ tool: '', model: '' }, { ...server, llm: { url: server.llm_url, models: [], model: null, vision: false, error: 'The local LLM server at http://localhost:9931 does not answer (ECONNREFUSED).' } });
  assert.deepEqual(choices.groups, []);
  assert.match(choices.hint, /does not answer \(ECONNREFUSED\)\. Its models cannot be listed right now; you can still type a name/);

  // A step done with Claude Code: Anthropic's short names, whatever the settings say about a local server, and its key.
  choices = modelChoices({ tool: 'claude', model: '' }, server);
  assert.deepEqual([choices.tool, choices.inherited, names(choices)], ['claude', '', [['Short names Claude Code knows', ['sonnet', 'opus', 'haiku']]]]);
  assert.equal(choices.warning, 'No ANTHROPIC_API_KEY is stored in Settings. Claude Code needs one.');
  choices = modelChoices({ tool: '', model: '' }, { ...hosted, tool: 'claude' });
  assert.deepEqual([choices.tool, choices.inherited, choices.warning], ['claude', 'sonnet', '']);
  // A command of the host: nothing is known about what it takes.
  choices = modelChoices({ tool: 'custom', model: '' }, hosted, ['my-model']);
  assert.deepEqual([names(choices), /\$HARNESS_STEP_MODEL/.test(choices.hint)], [[['Used here before', ['my-model']]], true]);
  // Without the settings (they could not be read) the editor still has something to show.
  choices = modelChoices({ tool: '', model: '' }, null);
  assert.deepEqual([choices.tool, choices.inherited, choices.groups.length], ['aider', '', 4]);

  // The page builds the list from this: "As in Settings" first, "Another model" last, and the explanation under it.
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(OTHER_MODEL, '__other__');
  assert.match(script, /textContent: choices\.inherited \? `As in Settings: \$\{choices\.inherited\}` : 'As in Settings'/);
  assert.match(script, /el\('option', \{ value: OTHER_MODEL, textContent: 'Another model…' \}\)/);
  assert.match(script, /el\('p', \{ className: 'hint', textContent: choices\.hint \}\)/);
  assert.doesNotMatch(script, /placeholder: 'as in Settings'/, 'the bare text field is gone');
});

test('the search field and the filters in index.html are exactly the fields the filter logic expects', () => {
  const html = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  const form = html.match(/<form id="filters"[\s\S]*?<\/form>/)[0];
  // The search field stands in the toolbar and belongs to the form by name (form="filters"); the rest is in the popover.
  const search = html.match(/<input type="search" id="search" name="(\w+)" form="filters"/);
  const names = [search[1], ...[...form.matchAll(/<(?:input|select)[^>]*\sname="(\w+)"/g)].map((match) => match[1])];
  assert.deepEqual(names.sort(), Object.keys(DEFAULT_FILTERS).sort());
  const options = [...form.matchAll(/<option value="(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(options, ['active', 'archived', 'all']);
  assert.equal(options[0], DEFAULT_FILTERS.archived, 'archived tickets are hidden by default');

  // The filters hang under a toolbar button, closed to begin with. What is in force is said in a line under the
  // toolbar and on the button, so tickets are never missing from the board without a visible reason.
  assert.match(html, /<button type="button" id="filters-toggle" title="Filters" aria-label="Filters" aria-haspopup="dialog" aria-controls="filters" aria-expanded="false">/);
  assert.match(html.match(/<form id="filters"[^>]*>/)[0], /class="popover filters"[^>]* hidden/);
  assert.match(html, /<div id="scope" class="scope" role="status" hidden>\s*<span id="filter-summary" class="filter-summary"><\/span>\s*<span id="filter-tokens" class="tokens"><\/span>\s*<button type="button" id="scope-clear" class="plain">Clear Filters<\/button>/);
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.doesNotMatch(script, /FILTERS_SHOWN_KEY|filtersShown/, 'the bar that could be hidden is gone');

  // The words for what is in force.
  const day = (date) => `<${date}>`;
  assert.deepEqual(filterTokens(DEFAULT_FILTERS, day), []);
  assert.deepEqual(filterTokens({ ...DEFAULT_FILTERS, text: '  login  bug ' }, day), ['“login  bug”']);
  assert.deepEqual(
    filterTokens({ text: '#7', createdFrom: '2026-12-01', createdTo: '', updatedFrom: '2026-11-01', updatedTo: '2026-11-30', maxPriority: '2', archived: 'all' }, day),
    ['“#7”', 'Priority up to 2', 'Created from <2026-12-01>', 'Updated <2026-11-01> – <2026-11-30>', 'Active and archived'],
  );
  assert.deepEqual(filterTokens({ ...DEFAULT_FILTERS, createdTo: '2026-12-05', archived: 'archived' }, day), ['Created until <2026-12-05>', 'Archived tickets']);
  assert.equal(filterTokens({ ...DEFAULT_FILTERS, maxPriority: '0' }, day)[0], 'Priority up to 0', 'priority 0 is a filter too');
  assert.match(filterTokens({ ...DEFAULT_FILTERS, updatedFrom: '2026-12-01' })[0], /^Updated from .*2026/, 'without a formatter the day is written as the system writes dates');
});

test('the live log of the harness refreshes by itself every 1.5 seconds while its sheet is open', () => {
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(script, /const LOG_REFRESH_MS = 1500;/);
  // A timer asks again for as long as the sheet is open on the live log and the page is looked at; one request at a time.
  // However the sheet is closed, the asking stops; a stored log of an earlier run is not asked for again.
  // New text does not take away what the human reads or has marked: the log only follows its end if it was there.
  assert.match(script, /if \(!follow \|\| atEnd\) log\.scrollTop = log\.scrollHeight;/);
  assert.match(script, /const marked = auto && selectingInLog\(\);/);
  assert.match(script, /if \(!marked\) showLogText\(/);
});

test('comments are read as Markdown into a structure, and nothing in them becomes HTML', () => {
  const kinds = (text) => parseMarkdown(text).map((block) => block.type);
  // What agents write: a bold line, headings, lists, code, a quote, a rule.
  const blocks = parseMarkdown('**Step 1/6 · Plan**\n\n## Findings\nThe file `src/a_b.js` has *two* bugs.\nSee [the docs](https://example.com/x).\n\n- one\n  - nested **bold**\n- two\n\n1. first\n2) second\n\n```js\nconst a = 1;\n**not bold**\n```\n> quoted\n> more\n\n---\nlast');
  assert.deepEqual(blocks.map((block) => block.type), ['paragraph', 'heading', 'paragraph', 'list', 'list', 'code', 'quote', 'rule', 'paragraph']);
  assert.deepEqual(blocks[0].spans, [{ bold: true, text: 'Step 1/6 · Plan' }]);
  assert.deepEqual([blocks[1].level, blocks[1].spans], [2, [{ text: 'Findings' }]]);
  // Line ends inside a paragraph are kept: agents write one thought per line.
  assert.deepEqual(blocks[2].spans, [{ text: 'The file ' }, { text: 'src/a_b.js', code: true }, { text: ' has ' }, { italic: true, text: 'two' }, { text: ' bugs.\nSee ' }, { href: 'https://example.com/x', text: 'the docs' }, { text: '.' }]);
  assert.deepEqual([blocks[3].ordered, blocks[3].items.map((item) => [item.level, item.spans.map((span) => span.text).join('')])], [false, [[0, 'one'], [1, 'nested bold'], [0, 'two']]]);
  assert.deepEqual([blocks[4].ordered, blocks[4].items.length], [true, 2]);
  assert.deepEqual(blocks[5], { type: 'code', text: 'const a = 1;\n**not bold**', language: 'js' }, 'nothing inside a code block is read');
  assert.deepEqual(blocks[6].spans, [{ text: 'quoted\nmore' }]);
  // Names with underscores are not italic, a bare address is a link, and what a sentence ends with is not part of it.
  assert.deepEqual(parseInline('call snake_case_name and __init__ here'), [{ text: 'call snake_case_name and ' }, { bold: true, text: 'init' }, { text: ' here' }]);
  assert.deepEqual(parseInline('see https://example.org/a_b?c=1, then'), [{ text: 'see ' }, { text: 'https://example.org/a_b?c=1', href: 'https://example.org/a_b?c=1' }, { text: ', then' }]);
  assert.deepEqual(parseInline('**bold with `code` and _more_**'), [{ bold: true, text: 'bold with ' }, { bold: true, text: 'code', code: true }, { bold: true, text: ' and ' }, { bold: true, italic: true, text: 'more' }]);
  // A link may only lead to the web: anything else stays the text that was written. No span ever carries markup.
  for (const text of ['[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](/api/items/1)', '<img src=x onerror=alert(1)>', '<script>alert(1)</script>']) {
    const spans = parseMarkdown(text).flatMap((block) => block.spans ?? []);
    assert.ok(spans.every((span) => span.href === undefined), text);
    assert.equal(spans.map((span) => span.text).join(''), text, 'kept word for word');
  }
  // Forgiving: an open fence runs to the end, an empty text is nothing, other line ends are understood.
  assert.deepEqual(parseMarkdown('```\nopen'), [{ type: 'code', text: 'open', language: '' }]);
  assert.deepEqual([parseMarkdown(''), parseMarkdown(null), kinds('a\r\n\r\nb')], [[], [], ['paragraph', 'paragraph']]);
  assert.deepEqual(kinds('* a\n* b\n\ntext\n# H\n- - -'), ['list', 'paragraph', 'heading', 'rule']);
  assert.equal(parseMarkdown('1. a\n   goes on\n2. b')[0].items[0].spans[0].text, 'a\ngoes on');

  // The page builds elements from the structure with textContent only.
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.doesNotMatch(script, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\(/);
});

test('the inspector can be made wider or narrower within limits, and asks before typed text is lost', () => {
  assert.deepEqual([INSPECTOR.min, INSPECTOR.initial], [320, 400]);
  assert.deepEqual([inspectorWidth(500, 1440), inspectorWidth(100, 1440), inspectorWidth(5000, 1440), inspectorWidth(431.6, 1440)], [500, 320, 760, 432]);
  assert.equal(inspectorWidth(700, 800), 640, 'a strip of the board stays to be seen');
  assert.equal(inspectorWidth(700, 300), 320, 'but never narrower than its least');
  assert.deepEqual([inspectorWidth('x', 1440), inspectorWidth(undefined)], [400, 400]);
  assert.deepEqual([storedInspectorWidth(null), storedInspectorWidth('520'), storedInspectorWidth('9999'), storedInspectorWidth('junk')], [400, 520, 760, 400]);
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(page, /<div id="panel-resize" class="panel-resize" role="separator" aria-orientation="vertical"/);
  // Every way out of a ticket the human can take asks first: closing it, another ticket, a new one, another project, the pipeline editor, leaving the page.
  for (const way of ["$('#panel-close').addEventListener('click', leavePanel);", '} else leavePanel();', 'if (open.id === id || !(await mayLeaveTicket())) return;', 'if (pipelineChanged() || panelUnsaved()) event.preventDefault();']) assert.ok(script.includes(way), way);
});

test('menus and popovers open where there is room for them', () => {
  const viewport = { width: 1000, height: 700 };
  const menu = { width: 200, height: 300 };
  // At the pointer, moved only as far as it takes to stay inside the window.
  assert.deepEqual(placeAt({ x: 100.4, y: 50 }, menu, viewport), { left: 100, top: 50 });
  assert.deepEqual(placeAt({ x: 950, y: 600 }, menu, viewport), { left: 792, top: 392 });
  assert.deepEqual(placeAt({ x: -20, y: 2 }, menu, viewport), { left: 8, top: 8 });
  assert.deepEqual(placeAt({ x: 5, y: 5 }, { width: 2000, height: 900 }, viewport), { left: 8, top: 8 }, 'something larger than the window starts at its corner');
  // Under a button, centred on it; above it where there is no room below.
  const button = (left, top) => ({ left, right: left + 40, top, bottom: top + 30 });
  assert.deepEqual(placeUnder(button(400, 20), menu, viewport), { left: 320, top: 58 });
  assert.deepEqual(placeUnder(button(10, 20), menu, viewport), { left: 8, top: 58 });
  assert.deepEqual(placeUnder(button(980, 20), menu, viewport), { left: 792, top: 58 });
  assert.deepEqual(placeUnder(button(400, 600), menu, viewport), { left: 320, top: 292 });
  assert.deepEqual(placeUnder(button(400, 200), { width: 200, height: 600 }, viewport), { left: 320, top: 92 }, 'no room above either: under it, as far up as it has to go');

  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  for (const id of ['card-menu', 'more-menu']) assert.match(page, new RegExp(`<ul id="${id}" class="menu" role="menu" [^>]*hidden>`), id);
  assert.match(page, /<div id="harness-popover" class="popover" role="dialog" aria-label="Harness" hidden>/);
  // What used to be buttons of the top bar is in the More menu, under the ids the script knows.
  const more = page.match(/<ul id="more-menu"[\s\S]*?<\/ul>/)[0];
  for (const id of ['plans-open', 'suggestions-open', 'lessons-open', 'import-items', 'settings-open', 'shortcuts-open']) assert.match(more, new RegExp(`role="menuitem" id="${id}"`), id);
  assert.match(more, /<a role="menuitem" href="\/docs">/);
  assert.match(more, /<a role="menuitem" id="backup-download" href="\/api\/backup" download /);
  // The yellow line names the tickets whose project folder is gone.
  assert.match(script, /const stranded = harness\.no_folder \?\? \[\];/);
  // Settings has three ways in: the gear at the foot of the panel at the left, the More menu, and the popover of the harness.
  assert.match(page, /<div id="harness-popover"[^]*?<button type="button" id="harness-popover-settings"[^>]*>Harness Settings…<\/button>/);
  // A ticket's menu comes with a right-click; an archived ticket does not move, so its menu has no columns.
  assert.match(script, /\.\.\.\(archived \? \[\] : \[rule\(\), el\('li', \{ className: 'menu-label', textContent: 'Move To' \}\)/);
});

test('single keys are shortcuts while nothing is typed, and the list under "?" is made from the same table', () => {
  const key = (name, extra = {}) => ({ key: name, metaKey: false, ctrlKey: false, altKey: false, ...extra });
  const board = {};
  assert.deepEqual(['n', 'N', '/', ',', 'p', '?', '['].map((name) => shortcutFor(key(name), board)), ['new', 'new', 'search', 'settings', 'pipeline', 'shortcuts', 'sidebar']);
  assert.deepEqual(['x', 'Enter', 'Tab', ' '].map((name) => shortcutFor(key(name), board)), [null, null, null, null]);
  // Not while typing, not in a sheet, and not with a modifier that means something else.
  assert.equal(shortcutFor(key('n'), { typing: true }), null);
  assert.equal(shortcutFor(key('n'), { dialog: true }), null);
  assert.equal(shortcutFor(key('n', { altKey: true }), board), null);
  assert.equal(shortcutFor(key('n', { ctrlKey: true }), board), null, 'Control-N is the browser\'s');
  assert.equal(shortcutFor(key('p', { metaKey: true }), board), null, 'so is Command-P');
  // In the pipeline editor there is no ticket to create or search for; P leads back.
  assert.deepEqual(['n', '/', 'p', ',', '?'].map((name) => shortcutFor(key(name), { pipeline: true })), [null, null, 'pipeline', 'settings', 'shortcuts']);
  // Arrows move between tickets, on the board only and not through an open menu.
  assert.deepEqual(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].map((name) => shortcutFor(key(name), board)), ['move-left', 'move-right', 'move-up', 'move-down']);
  assert.equal(shortcutFor(key('ArrowDown'), { typing: true }), null, 'in a field the arrows move the cursor');
  assert.equal(shortcutFor(key('ArrowDown'), { pipeline: true }), null);
  assert.equal(shortcutFor(key('ArrowDown'), { floating: true }), null);
  // Command (or Control) with S saves what is open, also from inside a field; with F it searches.
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    assert.equal(shortcutFor(key('s', mod), { panel: true, typing: true }), 'save');
    assert.equal(shortcutFor(key('S', mod), { pipeline: true }), 'save');
    assert.equal(shortcutFor(key('s', mod), board), null, 'nothing is open to save: the browser keeps the key');
    assert.equal(shortcutFor(key('f', mod), { typing: true }), 'search');
    assert.equal(shortcutFor(key('f', mod), { pipeline: true }), null);
    assert.equal(shortcutFor(key('f', mod), { dialog: true }), null, 'a sheet keeps its keys: the browser searches it');
    assert.equal(shortcutFor(key('Enter', mod), { commenting: true, typing: true, panel: true }), 'comment');
    assert.equal(shortcutFor(key('Enter', mod), { typing: true, panel: true }), null);
  }
  assert.equal(shortcutFor(key('s', { metaKey: true, altKey: true }), { panel: true }), null);
  // Escape closes the menu or the ticket; a sheet closes by itself.
  assert.equal(shortcutFor(key('Escape'), { panel: true, typing: true }), 'close');
  assert.equal(shortcutFor(key('Escape'), { floating: true }), 'close');
  assert.equal(shortcutFor(key('Escape'), board), null);
  assert.equal(shortcutFor(key('Escape'), { dialog: true, panel: true }), null);

  // Arrow keys: up and down in the column, left and right to the nearest column that has cards.
  const columns = [[1, 2, 3], [], [4], [5, 6], []];
  assert.equal(nextCard(columns, null, 'down'), 1, 'with no card to start from, the first one');
  assert.equal(nextCard(columns, 99, 'left'), 1, 'also when the card is gone');
  assert.equal(nextCard([[], []], null, 'down'), null);
  assert.deepEqual([nextCard(columns, 1, 'down'), nextCard(columns, 3, 'down'), nextCard(columns, 2, 'up'), nextCard(columns, 1, 'up')], [2, 3, 1, 1]);
  assert.deepEqual([nextCard(columns, 1, 'right'), nextCard(columns, 3, 'right'), nextCard(columns, 4, 'right'), nextCard(columns, 6, 'left')], [4, 4, 5, 4]);
  assert.deepEqual([nextCard(columns, 1, 'left'), nextCard(columns, 6, 'right'), nextCard(columns, 4, 'left')], [1, 6, 1], 'at the edge it stays');

  // The table: every action once, each with a label and keys, and Command or Control as the keyboard has it.
  assert.equal(new Set(SHORTCUTS.map((shortcut) => shortcut.action)).size, SHORTCUTS.length);
  for (const shortcut of SHORTCUTS) assert.ok(shortcut.label && shortcut.keys.length > 0, shortcut.action);
  assert.deepEqual([keyLabels(['mod', 'S'], true), keyLabels(['mod', 'S'], false), keyLabels(['N'], true)], [['⌘', 'S'], ['Ctrl', 'S'], ['N']]);
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(page, /<dl id="shortcuts-list" class="shortcuts"><\/dl>/);
  // Every action the table and the keys can ask for is carried out by the page.
  for (const action of ['new', 'search', 'settings', 'pipeline', 'shortcuts', 'sidebar', 'save', 'comment', 'close']) assert.match(script, new RegExp(`\\n  ${action}: `), action);
});

test('the page asks in its own alerts and sheets, shows a ticket in an inspector with tabs, and Settings in panes', () => {
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const style = readFileSync(join(ROOT, 'public', 'style.css'), 'utf8');
  // No question is asked in a box of the browser any more.
  assert.doesNotMatch(script, /\b(confirm|prompt|alert)\(/);
  assert.match(page, /<dialog id="alert-dialog" class="alert" role="alertdialog" aria-labelledby="alert-title" aria-describedby="alert-message">/);
  // Cancel stands before the button that goes on, and something that cannot be undone is never what Return presses.
  assert.match(page, /<button type="button" id="alert-cancel">Cancel<\/button>\s*<button type="button" id="alert-confirm">OK<\/button>/);
  for (const title of ['`Delete ticket #${id}?`', "'Reset to the default steps?'", '`Remove the pipeline of ${pipelineProject}?`', '`Remove “${attachment.name}”?`']) {
    assert.ok(script.includes(`confirmAlert({ title: ${title}`), title);
  }

  // The inspector: a pane over the right of the board, the title above four tabs, and the actions at its foot.
  assert.match(page, /<aside id="panel" class="panel" aria-label="Ticket" hidden>/);
  assert.doesNotMatch(script + style, /panel-open/, 'nothing under it moves when it comes and goes');
  assert.deepEqual([...page.match(/<div id="panel-tabs"[\s\S]*?<\/div>\s*<\/div>/)[0].matchAll(/data-pane="(\w+)"/g)].map((match) => match[1]), ['details', 'work', 'comments', 'activity']);
  assert.deepEqual([...page.match(/<div class="panel-body">[\s\S]*?<footer/)[0].matchAll(/\n {6}<div data-pane="(\w+)"( hidden)?>/g)].map((match) => [match[1], match[2] === undefined]), [['details', true], ['work', false], ['comments', false], ['activity', false]]);
  // The title and Save stand outside the form they belong to, and say so.
  assert.match(page, /<input name="title" form="item-form" class="title-field" required/);
  assert.match(page, /<button type="submit" id="save-item" form="item-form" class="primary">Save<\/button>/);
  for (const [pane, ids] of Object.entries({ details: ['assignee-box', 'review-box', 'item-form', 'attachments-box'], work: ['changes-box', 'delivery-box', 'runs-box', 'replay-box'], comments: ['digest-box', 'comments', 'hold-note', 'question-note', 'comment-form'], activity: ['assignee-history', 'activity'] })) {
    const body = page.match(new RegExp(`<div data-pane="${pane}"[\\s\\S]*?\\n {6}</div>`))[0];
    for (const id of ids) assert.match(body, new RegExp(`id="${id}"`), `${id} is on the ${pane} tab`);
  }
  // A ticket that waits for the human's word opens on its comments; a ticket in Review has Approve as its one marked button.
  assert.match(script, /showPanelTab\(\(detail\.question_at \|\| detail\.hold_reason\) && !detail\.archived_at \? 'comments' : 'details'\);/);
  assert.match(script, /itemForm\.addEventListener\('invalid', \(\) => showPanelTab\('details'\), true\);/);

  // Settings: one window, a pane per subject, one Save for all of them.
  const tabs = [...page.match(/<div id="settings-tabs"[\s\S]*?<\/div>/)[0].matchAll(/data-pane="(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(tabs, ['general', 'models', 'budgets', 'github', 'notify', 'long', 'project']);
  const form = page.match(/<form id="settings-form"[\s\S]*?\n {4}<\/form>/)[0];
  assert.deepEqual([...form.matchAll(/\n {6}<div data-pane="(\w+)"/g)].map((match) => match[1]), tabs);
  // Every setting the script saves has its field, once, in the form; the fields of other forms in there say whose they are.
  const own = [...form.matchAll(/<(?:input|select)(?![^>]*\sform=)[^>]*\sname="(\w+)"/g)].map((match) => match[1]);
  const saved = [...script.match(/const saved = await saveSettings\(\s*\{[\s\S]*?\n\s*\},\s*\{ full: true \}/)[0].matchAll(/\n\s*(?:\.\.\.\(fields\.)?(\w+)(?::|\.value)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(own)].sort(), [...new Set([...saved.filter((name) => name !== 'notify_events'), 'notify_question', 'notify_review', 'notify_hold', 'notify_stopped'])].sort());
  assert.equal(new Set(own).size, own.length);
  assert.deepEqual([...form.matchAll(/\sform="([\w-]+)"/g)].map((match) => match[1]), ['variable-form', 'variable-form', 'variable-form', 'project-settings-form', 'project-settings-form', 'project-settings-form', 'project-settings-form']);
  assert.match(page, /<button type="submit" form="settings-form" id="settings-save" class="primary">Save<\/button>/);
  assert.match(script, /if \(!saved \|\| \(projects\.current !== '' && !\(await saveProjectSettings\(\)\)\)\) return;/);
  assert.match(script, /settingsForm\.addEventListener\('invalid', \(event\) => showSettingsPane\(/);

  // The symbols are the page's own, and every one the page or the script asks for is drawn.
  const drawn = new Set([...page.matchAll(/<symbol id="i-([\w-]+)"/g)].map((match) => match[1]));
  const asked = new Set([...page.matchAll(/<use href="#i-([\w-]+)"/g), ...script.matchAll(/icon\('([\w-]+)'\)/g)].map((match) => match[1]));
  for (const name of [...asked, 'report', 'code', 'test', 'camera', 'warning', 'check', 'none', 'open', 'archive', 'trash']) assert.ok(drawn.has(name), `the symbol ${name}`);
  // The look follows the system: light and dark, the accent colour, less transparency, more contrast, less motion.
  assert.match(style, /:root \{\n {2}color-scheme: light dark;/);
  assert.match(style, /@supports \(color: AccentColor\) \{\n {2}:root \{\n {4}--accent: AccentColor;/);
  for (const query of ['prefers-reduced-transparency: reduce', 'prefers-contrast: more', 'prefers-reduced-motion: reduce']) assert.ok(style.includes(`@media (${query})`), query);
  assert.doesNotMatch(style, /mock-guide|data-theme/, 'nothing of the mock-up is left in the stylesheet');
});

test('the pipeline editor is a page of its own: blocks from left to right, arrows for where a ticket goes, and the settings of the chosen step beside them', () => {
  // The line of an arrow, from the frames of two columns.
  const frame = (left, top = 100, width = 200, height = 60) => ({ left, right: left + width, top, bottom: top + height, mid: top + height / 2, centre: left + width / 2 });
  const [a, b, c] = [frame(0), frame(260), frame(520, 100, 200, 140)];
  assert.equal(arrowPath(a, b, 'done', true), 'M 200 130 L 253 130', 'to the column next door: a straight line that stops short of it, for the head');
  assert.equal(arrowPath(a, c, 'done'), 'M 116 100 C 116 36, 604 36, 604 93', 'skipping a column: an arch over the tops');
  assert.equal(arrowPath(c, a, 'back'), 'M 604 240 C 604 304, 116 304, 116 167', 'back: hanging under the lower of the two');
  assert.equal(arrowPath(a, b, 'back'), 'M 116 160 C 116 214.9, 344 214.9, 344 167', 'not satisfied can also lead on');
  assert.match(arrowPath(frame(0), frame(5000), 'done'), /^M 116 100 C 116 36, /, 'a long way is no higher than a short one beyond a point');

  // What a step still lacks, and what of it is stored.
  assert.deepEqual(stepGaps({ name: 'Plan', kind: 'analyse', prompt: 'p' }), []);
  assert.deepEqual(stepGaps({ name: ' ', kind: 'code', prompt: '' }), ['a name', 'instructions']);
  assert.deepEqual([stepGaps({ name: 'T', kind: 'test', command: '' }), stepGaps({ name: 'S', kind: 'screenshot', url: '' }), stepGaps({ name: 'S', kind: 'screenshot', url: 'http://localhost/' })], [['the command to run'], ['the pages to take a picture of'], []]);
  const draft = { id: 'n1', name: ' Review ', kind: 'analyse', prompt: 'Look.', command: 'left over', url: '', tool: '', model: 'opus', other: true, on_done: 'end' };
  assert.deepEqual(storedStep(draft), { name: 'Review', kind: 'analyse', prompt: 'Look.', model: 'opus', on_done: 'end' }, 'its own fields, and nothing the editor keeps for itself');
  assert.deepEqual(storedStep({ ...draft, kind: 'test', command: ' npm test ', parallel: true, on_done: undefined }), { name: 'Review', kind: 'test', command: 'npm test', parallel: true });
  assert.deepEqual(storedStep({ ...draft, kind: 'screenshot', url: ' http://localhost:1/ ', command: '', on_done: undefined, on_send_back: 0 }), { name: 'Review', kind: 'screenshot', url: 'http://localhost:1/', on_send_back: 0 });
  assert.deepEqual(storedStep({ name: 'B', kind: 'code', prompt: 'p', tool: 'claude', model: '' }), { name: 'B', kind: 'code', prompt: 'p', tool: 'claude' });

  // The page: the editor is a section beside the board, not a pop-up, with a place for the blocks and one for the settings.
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  const script = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const style = readFileSync(join(ROOT, 'public', 'style.css'), 'utf8');
  assert.doesNotMatch(page, /pipeline-dialog|pipeline-form|pipeline-steps/);
  for (const id of ['pipeline-view', 'pipeline-close', 'pipeline-scope', 'pipeline-dirty', 'pipeline-stats', 'pipeline-reset', 'pipeline-unset', 'pipeline-save', 'pipeline-error', 'pipeline-canvas', 'pipeline-flow', 'pipeline-problems', 'pipeline-inspector']) {
    assert.match(page, new RegExp(`id="${id}"`), id);
    assert.ok(script.includes(`$('#${id}')`), `${id} is used`);
  }
  // Blocks can be dragged: onto a gap for a place of their own, onto a column to stand beside what is there.
  // And everything a drag does can be done without one.
  assert.match(script, /el\('select', \{ name: 'beside', disabled: step\.kind === 'code' \}/);
  // Nothing reaches the harness before Save, and leaving with changes asks.
  assert.match(script, /if \(!\(await closePipeline\(\)\)\) return refresh\(\);/, 'also when another project is chosen');
  assert.match(script, /window\.addEventListener\('beforeunload', \(event\) => \{\s*if \(pipelineChanged\(\) \|\| panelUnsaved\(\)\) event\.preventDefault\(\);/);
  // The click-through of the page without a browser covers the rest (scripts/ui-smoke.mjs).
  assert.ok(existsSync(join(ROOT, 'scripts', 'ui-smoke.mjs')));
});
