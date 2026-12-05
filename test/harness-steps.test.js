// harness.py end to end, step by step: the shape of a pipeline, long tickets, sending back, the coding tools,
// screenshots. Needs python3 and git.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { pipelineShape, stageExits, stagesOf } from '../public/pipeline.js';
import { DEFAULT_PIPELINE, sendBackTarget } from '../server.js';
import { ROOT, TOKEN, python, hasGit, MEDIA, start, fakeLauncher, SHAPED } from './helpers.js';

/** The model harness.py would pass to Claude Code for a step that names none, with this environment; null if it passes none. */
function claudeCommandModel(env) {
  const code = 'import json; from harness_lib import tools; command = tools.claude_command("code"); print(json.dumps(command[command.index("--model") + 1] if "--model" in command else None))';
  return JSON.parse(execFileSync(python, ['-c', code], { cwd: ROOT, env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', ...env }, encoding: 'utf8' }));
}

/** Evaluates a Python expression against the modules `diffparts` and `pipeline` of harness.py, with `data` as the variable of that name. Sets come back as sorted lists. */
function harnessEval(expression, data = null, env = {}) {
  const code = `import json, sys\nfrom harness_lib import diffparts, pipeline\ndata = json.load(sys.stdin)\nprint(json.dumps(${expression}, default=sorted))`;
  return JSON.parse(execFileSync(python, ['-c', code], { cwd: ROOT, input: JSON.stringify(data), env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', ...env }, encoding: 'utf8' }));
}

/**
 * A repository and a stand-in for Aider for the tests of long tickets. The stand-in records every call (STUB_LOG) and
 * answers by what it is asked: a summary of the conversation, notes on one part of a diff, or the result of a step.
 * A code step writes two files that are long enough to need several parts.
 */
function longTicketSetup(t, base) {
  const dir = mkdtempSync(join(tmpdir(), 'btb-long-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  writeFileSync(join(repo, 'docs', 'CONVENTIONS.md'), 'Be tidy.\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');
  const stub = join(dir, 'stub-aider.mjs');
  const stubLog = join(dir, 'stub-log.jsonl');
  writeFileSync(stub, `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    const ask = args[args.indexOf('--chat-mode') + 1] === 'ask';
    const summary = prompt.startsWith('You keep the notes on ticket');
    const step = summary ? 0 : Number(prompt.match(/This is step (\\d+) of/)[1]);
    const part = Number(prompt.match(/Write your notes on part (\\d+)\\./)?.[1] ?? 0);
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ step, ask, summary, part, prompt, args, cwd: process.cwd() }) + '\\n');
    const history = args[args.indexOf('--chat-history-file') + 1];
    const say = (text) => {
      appendFileSync(history, '\\n# aider chat started at 2026-12-03 10:00:00\\n\\n#### the prompt\\n\\n' + text + '\\n\\n> Tokens: 1.0k sent, 100 received. Cost: $0.01 message, $0.01 session.  \\n');
      console.log('Tokens: 1.0k sent, 100 received. Cost: $0.01 message, $0.01 session.');
    };
    if (summary) {
      if (process.env.STUB_SUMMARY === 'fail') process.exit(1);
      say(process.env.STUB_SUMMARY ?? 'SUMMARY-ONE: the plan is to add an export.');
    } else if (part) {
      say('NOTES-' + part + ': load' + part + '() looks wrong.\\nSTEP RESULT: DONE');
    } else if (ask) {
      say('REPORT-' + step + ' ' + 'detail '.repeat(100).trim() + '.' + (process.env.STUB_VERDICT ? '\\n\\nSTEP RESULT: ' + process.env.STUB_VERDICT : ''));
    } else {
      const lines = (make) => Array.from({ length: 40 }, (_, i) => make(i)).join('');
      writeFileSync('store.js', lines((i) => 'export function load' + i + '(db) {\\n  return db.get(' + i + ');\\n}\\n'));
      writeFileSync('view.js', lines((i) => 'export function show' + i + '(el) {\\n  el.textContent = load' + i + '(el.db);\\n}\\n'));
      appendFileSync('log.txt', 'step ' + step + '\\n');
      execFileSync('git', ['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', 'stub: step ' + step]);
    }
  `);
  const runHarness = async (extraEnv = {}) => {
    const env = { ...gitEnv, BOTTHEBUILDER_URL: base, AGENT_TOKEN: TOKEN, AGENT_NAME: 'aider', HARNESS_REPO_DIR: repo, HARNESS_WORK_DIR: join(dir, 'work'), HARNESS_AIDER_CMD: `"${process.execPath}" "${stub}"`, STUB_LOG: stubLog, ...extraEnv };
    const before = existsSync(stubLog) ? readFileSync(stubLog, 'utf8').trim().split('\n').length : 0;
    let result;
    try {
      result = { code: 0, stdout: (await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env })).stdout };
    } catch (err) {
      result = { code: err.code, stdout: err.stdout };
    }
    // What the stand-in was asked in this run, in order.
    result.calls = existsSync(stubLog) ? readFileSync(stubLog, 'utf8').trim().split('\n').slice(before).map((line) => JSON.parse(line)) : [];
    return result;
  };
  return { dir, runHarness };
}

test('harness.py does the step it is started for, or the first that is waiting, and words the ways to finish by where they lead', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, agent, base, itemIn } = await start(t);
  // Build; then Review and a command side by side; Fix only if one of them is not satisfied.
  await human('PUT', '/api/harness/pipeline', {
    steps: [
      { name: 'Build', kind: 'code', prompt: 'Build it.' },
      { name: 'Review', kind: 'analyse', prompt: 'Review it.', on_done: 'end', on_send_back: 3 },
      { name: 'Tests', kind: 'test', command: 'test -f store.js', parallel: true },
      { name: 'Fix', kind: 'code', prompt: 'Fix it.' },
    ],
    max_returns: 0,
  });
  const { runHarness } = longTicketSetup(t, base);
  const id = await itemIn('To Do', { title: 'Shaped', acceptance_criteria: '- it works' });
  const item = async (which = id) => (await human('GET', `/api/items/${which}`)).data;

  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask]), [[1, false]]);
  // Not told which step: it does the first of the two that is waiting. Not satisfied leads on, so the limit of 0 send-backs does not forbid it.
  run = await runHarness({ STUB_VERDICT: 'NOT SATISFIED' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask]), [[2, true]]);
  assert.match(run.calls[0].prompt, /\nSTEP RESULT: DONE\n {4}if the requirements of this step are met\. The ticket is then handed to the human for review once the steps that run beside this one are done too\.\n/);
  assert.match(run.calls[0].prompt, /\nSTEP RESULT: NOT SATISFIED\n {4}if they are not met\. Above that line, say precisely what is wrong or missing, so that it can be\n {4}put right\. The ticket then goes on to step 4 \("Fix"\), which is given what you wrote\.\n/);
  assert.doesNotMatch(run.calls[0].prompt, /STEP RESULT: SEND BACK/);
  assert.match(run.stdout, /ticket #\d+: step 2\/4 "Review" was not satisfied; the ticket waits for the steps that run beside it\n/);
  let ticket = await item();
  assert.deepEqual([ticket.pipeline_step, ticket.stage_done], [1, { 1: 'send_back' }]);
  // Started for a step that has reported: nothing to do, and nothing is done.
  run = await runHarness({ HARNESS_STEP: '1' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls, []);
  assert.match(run.stdout, /Step 1 of ticket #\d+ is not waiting to be done \(the ticket is at step 2\)\. Nothing to do\.\n/);
  // Started for the other one: the command passes, the stage is complete, and the ticket goes on to Fix.
  run = await runHarness({ HARNESS_STEP: '2' });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /ticket #\d+: step 3\/4 "Tests" done, but a step beside it was not satisfied: the ticket goes on to step 4\n/);
  ticket = await item();
  assert.deepEqual([ticket.pipeline_step, ticket.stage_done, ticket.pipeline_returns], [3, {}, 0]);
  assert.equal(ticket.comments.at(-1).body, '**Steps 2 to 3 ran side by side · not satisfied: on to step 4 (Fix)**\n\nNot satisfied: "Review". Their comments above say what has to be put right: address every point of each of them.');
  // Fix is the last step: the ticket is handed over.
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask]), [[4, false]]);
  assert.match(run.calls[0].prompt, /Steps 2 to 3 ran side by side · not satisfied: on to step 4 \(Fix\)/);
  assert.equal((await item()).status, 'Review');

  // Another ticket, and both are satisfied: Fix is skipped and the ticket handed over by the step that reports last.
  const second = await itemIn('To Do', { title: 'Second', acceptance_criteria: '- it works' });
  run = await runHarness();
  run = await runHarness({ HARNESS_STEP: '2' });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /step 3\/4 "Tests" done; the ticket waits for the steps that run beside it\n/);
  run = await runHarness({ STUB_VERDICT: 'DONE' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask]), [[2, true]]);
  ticket = await item(second);
  assert.equal(ticket.status, 'Review', run.stdout);
  assert.ok(ticket.comments.some((comment) => comment.body === '**Steps 2 to 3 ran side by side · satisfied: the remaining steps are skipped**'));
  assert.ok(!ticket.comments.some((comment) => /Step 4\/4 · Fix/.test(comment.body)));

  // The rules are written once, in public/pipeline.js. The board sends what follows from them with the pipeline,
  // and the Python side answers from what it was sent: for a pipeline with stages, and for the default one.
  const sent = (await agent('GET', '/pipeline')).data;
  assert.deepEqual(sent.shape, pipelineShape(sent.steps));
  assert.deepEqual(sent.shape.stages, stagesOf(sent.steps).map((stage) => stage.steps));
  const read = '[pipeline.use(data["shape"]), pipeline.stages_of(None), [list(pipeline.stage_exits(None, n)) for n in range(len(pipeline.stages_of(None)))], [pipeline.send_back_target(None, i) for i in range(data["count"])]][1:]';
  for (const steps of [SHAPED, DEFAULT_PIPELINE]) {
    assert.deepEqual(harnessEval(read, { shape: pipelineShape(steps), count: steps.length }), [stagesOf(steps).map((stage) => stage.steps), stageExits(steps).map((exit) => [exit.done, exit.back]), steps.map((step, index) => sendBackTarget(steps, index))]);
  }
  // A board that sends no shape is older than the harness: said as a configuration problem, not guessed around.
  assert.doesNotMatch(readFileSync(join(ROOT, 'harness_lib', 'pipeline.py'), 'utf8'), /parallel|on_send_back|on_done/, 'no rule is written a second time in Python');
});

test('harness.py breaks a long diff into parts that can each be read alone, and indexes what every part defines, calls and uses of the others', { skip: !python ? 'needs python3' : false }, () => {
  const fileA = [
    'diff --git a/a.js b/a.js',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/a.js',
    '@@ -0,0 +1,6 @@',
    '+export const MAX_ITEMS = 50;',
    '+export function loadItems(db) {',
    '+  return db.all();',
    '+}',
    '+export const saveItem = (db, item) => {',
    '+};',
    '',
  ].join('\n');
  const fileB = [
    'diff --git a/b.js b/b.js',
    'index 2222222..3333333 100644',
    '--- a/b.js',
    '+++ b/b.js',
    '@@ -10,4 +10,6 @@ function handle(req) {',
    '   const db = open();',
    '-  oldHelper();',
    '+  const items = loadItems(db);',
    '+  if (items.length > MAX_ITEMS) throw new TooMany();',
    '+  audit(items);',
    '   return db;',
    '@@ -40,3 +42,1 @@ function other() {',
    '-function oldHelper() {',
    '-}',
    ' // end',
    '',
  ].join('\n');
  const diff = fileA + fileB;

  // Short enough: one part. Too long for one: cut where a file ends, and nothing is lost.
  assert.deepEqual(harnessEval('diffparts.split_diff(data, 100000)', diff), [diff]);
  const parts = harnessEval('diffparts.split_diff(data[0], data[1])', [diff, Math.max(fileA.length, fileB.length)]);
  assert.deepEqual(parts, [fileA, fileB]);

  // The index: per part its files and lines, what it defines, where it changes, what it removes, and what it needs from elsewhere.
  const index = harnessEval('diffparts.diff_index(data)', parts);
  const lines = ({ path, added, removed, first, last, new: created, deleted }) => ({ path, added, removed, first, last, new: created, deleted });
  assert.deepEqual(index[0].files.map(lines), [{ path: 'a.js', added: 6, removed: 0, first: 1, last: 6, new: true, deleted: false }]);
  assert.deepEqual([index[0].functions, index[0].variables, index[0].uses, index[0].outside], [['loadItems', 'saveItem'], ['MAX_ITEMS'], {}, ['all']]);
  assert.deepEqual(index[1].files.map(lines), [{ path: 'b.js', added: 3, removed: 3, first: 11, last: 13, new: false, deleted: false }]);
  assert.deepEqual([index[1].functions, index[1].variables, index[1].inside, index[1].removes], [[], ['items'], ['handle', 'other'], ['oldHelper']]);
  assert.deepEqual(index[1].uses, { MAX_ITEMS: 1, loadItems: 1 }, 'the names part 2 takes from part 1');
  assert.deepEqual(index[1].elsewhere.loadItems, [1, 'a.js', 2, 'export function loadItems(db) {'], 'with the line that defines each');
  assert.deepEqual(index[1].outside, ['TooMany', 'audit'], 'and what it calls that the ticket does not touch; "if" is not a call');
  assert.equal(
    harnessEval('diffparts.render_index(diffparts.diff_index(data), current=2)', parts),
    [
      `Part 1 of 2 (${fileA.length} characters)`,
      '  a.js (new file, +6 -0)',
      '    defines: MAX_ITEMS, loadItems(), saveItem()',
      '    calls, not changed by this ticket: all()',
      `Part 2 of 2 (${fileB.length} characters)   <- the part in front of you`,
      '  b.js (lines 11-13, +3 -3)',
      '    defines: items',
      '    changes inside: handle(), other()',
      '    removes: oldHelper',
      '    uses from other parts: MAX_ITEMS [part 1], loadItems() [part 1]',
      '    calls, not changed by this ticket: TooMany(), audit()',
    ].join('\n'),
  );
  // Other languages name things differently.
  const py = ['diff --git a/m.py b/m.py', '--- a/m.py', '+++ b/m.py', '@@ -1,0 +1,6 @@', '+LIMIT = 3', '+total = 0', '+class Store:', '+    def save(self, item):', '+        count = len(item)', '+async def fetch(url):', ''].join('\n');
  const go = ['diff --git a/m.go b/m.go', '--- a/m.go', '+++ b/m.go', '@@ -1,0 +1,2 @@', '+func (s *Store) Save(item Item) error {', '+pub fn parse(input: &str) -> Ast {', ''].join('\n');
  const other = harnessEval('[diffparts.index_part(text) for text in data]', [py, go]);
  assert.deepEqual([other[0].functions, other[0].variables], [['Store', 'fetch', 'save'], ['LIMIT', 'total']], 'an indented assignment is a local, not worth the index');
  assert.deepEqual(other[1].functions, ['Save', 'parse']);

  // One file too long for a part: cut between its hunks, and each piece carries the file's header.
  const hunk = (start, n) => `@@ -${start},0 +${start},${n} @@\n${Array.from({ length: n }, (_, i) => `+const value${start + i} = compute(${start + i});\n`).join('')}`;
  const header = 'diff --git a/big.js b/big.js\nindex 1..2 100644\n--- a/big.js\n+++ b/big.js\n';
  const hunks = [hunk(1, 15), hunk(101, 15), hunk(201, 15)];
  const pieces = harnessEval('diffparts.split_diff(data, 1000)', header + hunks.join(''));
  assert.deepEqual(pieces, hunks.map((text) => header + text));
  // One hunk too long for a part: cut inside it, and the next piece says at which line it goes on.
  const long = header + hunk(1, 60);
  const cut = harnessEval('diffparts.split_diff(data, 1000)', long);
  assert.ok(cut.length >= 3 && cut.every((piece) => piece.length <= 1000 && piece.startsWith(header)), `${cut.length} pieces`);
  assert.equal(cut.flatMap((piece) => piece.split('\n').filter((line) => line.startsWith('+const'))).join('\n'), long.split('\n').filter((line) => line.startsWith('+const')).join('\n'), 'no line lost, none twice');
  assert.match(cut[1], /\n@@ -1 \+\d+ @@ \(the same hunk, continued\)\n\+const value/);
  const ranges = harnessEval('[[e["files"][0]["first"], e["files"][0]["last"]] for e in diffparts.diff_index(data)]', cut);
  assert.equal(ranges[0][0], 1);
  assert.equal(ranges.at(-1)[1], 60);
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1, 'the line numbers of a continued hunk go on where the piece before stopped');

  // Beyond the limit of parts: indexed, marked as not read, and the step is told to say so. With the limit 0, the old cut.
  const env = { HARNESS_DIFF_CHARS: '1000', HARNESS_DIFF_PARTS: '2', HARNESS_BASE_BRANCH: 'main' };
  const section = (reading, extra = {}) => harnessEval('(setattr(diffparts, "full_diff", lambda: data), "\\n".join(diffparts.changes_section(diffparts.branch_changes(), True, False, ' + reading + ', ["NOTE-ONE"])))[1]', long, { ...env, ...extra });
  const first = section(2);
  assert.match(first, /^\n# Changes made for this ticket so far: part 2 of \d\n/);
  assert.match(first, /\nPart 3 of \d \(\d+ characters\) {3}\(not read: beyond the limit of 2 parts\)\n/);
  assert.match(first, /Say in the result of this step that it does not cover\nthe changes in: big\.js\./);
  assert.match(first, /\n## Your notes on the parts before this one\n\n### Part 1\nNOTE-ONE\n\n## Part 2 of \d\ndiff --git a\/big\.js/);
  const whole = section(0, { HARNESS_DIFF_PARTS: '0' });
  assert.match(whole, /^\n# Changes made for this ticket so far \(diff against the base branch\)\n/);
  assert.match(whole, /\n\[\.\.\. diff cut off after 1000 characters \.\.\.\]$/);
  // An agent reads the diff itself; it is given the index and the command.
  const agentic = harnessEval('(setattr(diffparts, "full_diff", lambda: data), "\\n".join(diffparts.changes_section(diffparts.branch_changes(), True, True)))[1]', long, env);
  assert.match(agentic, /Read it yourself, a file at\na time: `git diff origin\/main\.\.\.HEAD -- <file>`/);
  assert.match(agentic, /\n {2}big\.js \(lines 1-60, \+60 -0\)\n {4}defines: value1, value10,/);
  assert.doesNotMatch(agentic, /\+const value1 =/);
});

test('harness.py has a report step read a long diff part by part, with the index, and write its result from its notes', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', {
    steps: [
      { name: 'Plan', kind: 'analyse', prompt: 'Write the plan.' },
      { name: 'Write the code', kind: 'code', prompt: 'Follow the plan.' },
      { name: 'Review', kind: 'analyse', prompt: 'Review the diff. REVIEW-INSTRUCTIONS' },
      { name: 'Fix findings', kind: 'code', prompt: 'Fix what the review found.' },
    ],
  });
  const { runHarness } = longTicketSetup(t, base);
  const id = await itemIn('To Do', { title: 'Add a store', acceptance_criteria: '- it stores' });
  const small = { HARNESS_DIFF_CHARS: '1500' };

  let run = await runHarness(small);
  assert.equal(run.code, 0, run.stdout);
  run = await runHarness(small);
  assert.equal(run.code, 0, run.stdout);
  // The first code step has nothing to build on, and is told nothing of the kind.
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask]), [[2, false]]);
  assert.doesNotMatch(run.calls[0].prompt, /# What has been changed for this ticket so far/);

  // The review: some 6,000 characters of diff, 1,500 at a time. One call per part, then one for the result.
  run = await runHarness(small);
  assert.equal(run.code, 0, run.stdout);
  const total = run.calls.length - 1;
  assert.ok(total >= 4, `${total} parts`);
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask, call.part]), [...Array.from({ length: total }, (_, i) => [3, true, i + 1]), [3, true, 0]]);
  assert.match(run.stdout, new RegExp(`the changes for this ticket are \\d+ characters long: reading them in ${total} parts of at most 1500\\n`));
  const [one, two] = run.calls;
  // Part 1: the task and the ticket as always, the index of all parts, the part itself, and what to write.
  assert.match(one.prompt, /# Your task in this step\nReview the diff\. REVIEW-INSTRUCTIONS\n/);
  assert.match(one.prompt, new RegExp(`\\n# Changes made for this ticket so far: part 1 of ${total}\\nThe diff against the base branch is \\d+ characters long, too long to read at once\\.`));
  assert.match(one.prompt, new RegExp(`\\nPart 1 of ${total} \\(\\d+ characters\\) {3}<- the part in front of you\\n {2}log\\.txt \\(new file, \\+1 -0\\)\\n {2}store\\.js \\(new file, \\+\\d+ -0\\)\\n {4}defines: load0\\(\\), load1\\(\\),`));
  assert.match(one.prompt, new RegExp(`\\n## Part 1 of ${total}\\ndiff --git a/log\\.txt b/log\\.txt\\n`));
  assert.match(one.prompt, /\n\+export function load0\(db\) \{\n/);
  assert.match(one.prompt, /\n# What to write now\nNot the result of this step: that comes after the last part\. Write your notes on part 1\.\n/);
  assert.doesNotMatch(one.prompt, /STEP RESULT: DONE|## Your notes on the parts|# Rules/);
  // Part 2: the notes on part 1 come along, without the line that would end the step.
  assert.match(two.prompt, /\n## Your notes on the parts before this one\n\n### Part 1\nNOTES-1: load1\(\) looks wrong\.\n\n## Part 2 of/);
  // The part in which view.js begins calls what store.js defines: it is given those definitions.
  const view = run.calls.find((call) => call.prompt.includes('\n+export function show0(el) {'));
  assert.match(view.prompt, /\n {2}view\.js \(new file, \+\d+ -0\)\n {4}defines: show0\(\),/);
  assert.match(view.prompt, /\n {4}uses from other parts: load0\(\) \[part 1\], load1\(\) \[part 1\],/);
  assert.match(view.prompt, /\n## Defined in other parts and used in this one\n- `export function load0\(db\) \{` {2}\(store\.js line 1, part 1\)\n/);
  // The last call: the index and every note, not the diff, and the usual way to finish.
  const last = run.calls.at(-1);
  assert.match(last.prompt, new RegExp(`\\n# Changes made for this ticket so far \\(read in ${total} parts\\)\\n`));
  for (let part = 1; part <= total; part++) assert.ok(last.prompt.includes(`\n### Part ${part}\nNOTES-${part}: load${part}() looks wrong.\n`), `the notes on part ${part}`);
  assert.doesNotMatch(last.prompt, /\n\+export function load0|## Part 1 of|# What to write now/);
  assert.match(last.prompt, /\n# Rules\n- Do not change any file\./);
  // The result says how it was arrived at, and what the calls cost is added up.
  let ticket = (await human('GET', `/api/items/${id}`)).data;
  assert.match(ticket.comments.at(-1).body, new RegExp(`^\\*\\*Step 3/4 · Review\\*\\*\\n\\n_The changes for this ticket \\(\\d+ characters of diff\\) were read in ${total} parts\\._\\n\\nREPORT-3 detail`));
  assert.match(run.stdout, new RegExp(`this run used ${(total + 1) * 1000} tokens sent, ${(total + 1) * 100} received, \\$0\\.0${total + 1}00\\n`));

  // The code step after it works in the files; it is given the index of what was changed, so that it knows where.
  run = await runHarness(small);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.ask]), [[4, false]]);
  assert.match(run.calls[0].prompt, /\n# What has been changed for this ticket so far\nEarlier steps changed these files on the ticket's branch \(\d+ characters of diff against `main`\)\./);
  assert.match(run.calls[0].prompt, /\n {2}store\.js \(new file, \+120 -0\)\n {4}defines: load0\(\), load1\(\), load10\(\),.* and 20 more\n {4}calls, not changed by this ticket: get\(\)\n {2}view\.js \(new file, \+120 -0\)\n/);
  assert.doesNotMatch(run.calls[0].prompt, /\n\+export function load0/);

  // A diff that fits is shown whole, in one call, as it always was.
  const short = await itemIn('To Do', { title: 'Second', acceptance_criteria: '- it works' });
  for (let i = 0; i < 2; i++) run = await runHarness();
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.part]), [[3, 0]]);
  assert.match(run.calls[0].prompt, /\n# Changes made for this ticket so far \(diff against the base branch\)\ndiff --git a\/log\.txt b\/log\.txt\n/);
  ticket = (await human('GET', `/api/items/${short}`)).data;
  assert.match(ticket.comments.at(-1).body, /^\*\*Step 3\/4 · Review\*\*\n\nREPORT-3 detail/);
});

test('harness.py replaces the older part of a long conversation by a summary, which is kept with the ticket', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, agent, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', {
    steps: [
      { name: 'Plan', kind: 'analyse', prompt: 'Write the plan.' },
      { name: 'Check', kind: 'analyse', prompt: 'Check the plan.' },
      { name: 'Write the code', kind: 'code', prompt: 'Follow the plan.' },
      { name: 'Review', kind: 'analyse', prompt: 'Review the diff.' },
    ],
  });
  const { runHarness } = longTicketSetup(t, base);
  const id = await itemIn('To Do', { title: 'Add export', description: 'Export the list.', acceptance_criteria: '- it exports' });
  await human('POST', `/api/items/${id}/comments`, { body: 'Use tabs, not spaces. HUMAN-WISH' });
  const item = async () => (await human('GET', `/api/items/${id}`)).data;
  const limit = { HARNESS_HISTORY_CHARS: '1500' };

  // Two report steps: the conversation is still short, and every step is given all of it.
  let run = await runHarness(limit);
  assert.equal(run.code, 0, run.stdout);
  run = await runHarness(limit);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.summary]), [[2, false]]);
  assert.match(run.calls[0].prompt, /REPORT-1 detail/);
  assert.equal((await item()).digest, null);

  // Now it is past the limit. Before the step, the model summarises all but the newest comment.
  run = await runHarness(limit);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.summary]), [[0, true], [3, false]]);
  assert.match(run.stdout, /the conversation on this ticket is \d+ characters long \(the limit is 1500\): summarising 2 comment\(s\); the newest 1 stay as they are\n/);
  const [asked, coded] = run.calls;
  assert.match(asked.prompt, /^You keep the notes on ticket #\d+ of a project board: "Add export"\./);
  assert.match(asked.prompt, /\n# Ticket description\nExport the list\.\n\n# Acceptance criteria\n- it exports\n\n# Comments to take into the summary \(oldest first\)\n\n\[[^\]]+\] human wrote:\nUse tabs, not spaces\. HUMAN-WISH\n\n\[[^\]]+\] aider wrote:\n\*\*Step 1\/4 · Plan\*\*\n\nREPORT-1 detail/);
  assert.doesNotMatch(asked.prompt, /REPORT-2|# The summary so far/, 'the newest comment is not summarised');
  // A summary needs no code: Aider is run without the repository, its map and its files.
  assert.ok(asked.args.includes('--no-git') && asked.args.join(' ').includes('--map-tokens 0') && !asked.args.includes('--read'), asked.args.join(' '));
  assert.equal(asked.cwd.endsWith(join('work', 'empty')), true);
  assert.ok(coded.args.join(' ').includes('--read docs/CONVENTIONS.md') && !coded.args.includes('--no-git'));
  // The step is given the summary, what the human said word for word, and the newest comment in full.
  assert.match(
    coded.prompt,
    /\n# Conversation on this ticket so far \(oldest first\)\n\nThe first 2 comment\(s\) are not shown in full, to save room\. This is a summary of them:\n\nSUMMARY-ONE: the plan is to add an export\.\n\nWhat "human" and "github" wrote in those comments, word for word:\n\n\[[^\]]+\] human wrote:\nUse tabs, not spaces\. HUMAN-WISH\n\nThe comments since then, in full:\n\n\[[^\]]+\] aider wrote:\n\*\*Step 2\/4 · Check\*\*\n\nREPORT-2 detail/,
  );
  assert.doesNotMatch(coded.prompt, /REPORT-1/);
  // BotTheBuilder keeps it with the ticket, and the human still has every comment.
  let ticket = await item();
  assert.deepEqual(ticket.comments.map((c) => c.author), ['human', 'aider', 'aider', 'aider']);
  assert.deepEqual({ ...ticket.digest, created_at: null }, { upto: ticket.comments[1].id, created_at: null, chars: 42, body: 'SUMMARY-ONE: the plan is to add an export.', comments: 2 });
  assert.equal(ticket.activity.at(-2).detail, 'summarised the first 2 of 3 comments for the model (42 characters)');
  const listed = (await human('GET', '/api/items')).data.find((entry) => entry.id === id);
  assert.deepEqual(Object.keys(listed.digest), ['upto', 'created_at', 'chars'], 'the board list carries no summary texts');

  // The next step is given the stored summary; with it the conversation fits, so nothing is summarised again.
  run = await runHarness(limit);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => [call.step, call.summary]), [[4, false]]);
  assert.match(run.calls[0].prompt, /SUMMARY-ONE: the plan is to add an export\.\n\nWhat "human"/);
  assert.match(run.calls[0].prompt, /The comments since then, in full:\n\n\[[^\]]+\] aider wrote:\n\*\*Step 2\/4 · Check\*\*[^]*\n\[[^\]]+\] aider wrote:\n\*\*Step 3\/4 · Write the code\*\*/);
  run = await runHarness(limit);
  assert.equal((await item()).status, 'Review', run.stdout);

  // What the agent may hand in: a text, up to a comment of this item, never back behind what is covered.
  ticket = await item();
  const other = await itemIn('Backlog', { title: 'Other' });
  for (const [body, status, pattern] of [
    [{ summary: '', upto: ticket.comments[2].id }, 422, /summary is required/],
    [{ summary: 'x'.repeat(20001), upto: ticket.comments[2].id }, 422, /summary/],
    [{ summary: 'S' }, 422, /upto is required/],
  ]) {
    const refused = await agent('POST', `/items/${id}/digest`, body);
    assert.equal(refused.status, status, JSON.stringify(refused.data));
    assert.match(refused.data.error, pattern);
  }
  assert.equal((await agent('POST', `/items/${id}/digest`, { summary: 'S', upto: ticket.comments[2].id })).status, 409, 'not while the item is in Review');
  assert.equal((await agent('POST', `/items/${other}/digest`, { summary: 'S', upto: 1 })).status, 409);

  // The human asks for a summary and rejects the work. However short the conversation, all but the newest comment is summarised,
  // and the summary there was is brought up to date rather than thrown away.
  assert.equal((await human('POST', `/api/items/${other}/digest`)).status, 409, 'nothing to summarise');
  assert.equal((await human('DELETE', `/api/items/${other}/digest`)).status, 409, 'nothing to discard');
  const wanted = await human('POST', `/api/items/${id}/digest`);
  assert.deepEqual([wanted.status, wanted.data.digest_wanted, wanted.data.digest.body], [200, true, 'SUMMARY-ONE: the plan is to add an export.']);
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Not polite enough. HUMAN-NOTE-2' });
  run = await runHarness({ HARNESS_HISTORY_CHARS: '100000', STUB_SUMMARY: 'SUMMARY-TWO: export added, review done.' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => call.summary), [true, false], run.stdout);
  assert.match(run.stdout, /the human asked for a summary: summarising 4 comment\(s\) together with the summary there was; the newest 1 stay as they are\n/);
  assert.match(run.calls[0].prompt, /\n# The summary so far\n[^]*\nSUMMARY-ONE: the plan is to add an export\.\n\n# Comments to take into the summary \(oldest first\)\n\n\[[^\]]+\] aider wrote:\n\*\*Step 2\/4 · Check\*\*/);
  assert.match(run.calls[1].prompt, /The first 6 comment\(s\) are not shown in full, to save room\. This is a summary of them:\n\nSUMMARY-TWO: export added, review done\.\n\nWhat "human" and "github" wrote in those comments, word for word:\n\n\[[^\]]+\] human wrote:\nUse tabs, not spaces\. HUMAN-WISH\n\nThe comments since then, in full:\n\n\[[^\]]+\] human wrote:\nNot polite enough\. HUMAN-NOTE-2\n/);
  assert.doesNotMatch(run.calls[1].prompt, /REPORT-\d|SUMMARY-ONE/);
  ticket = await item();
  assert.deepEqual([ticket.digest.body, ticket.digest.comments, ticket.digest_wanted], ['SUMMARY-TWO: export added, review done.', 6, false]);
  const behind = await agent('POST', `/items/${id}/digest`, { summary: 'S', upto: ticket.comments[1].id });
  assert.deepEqual([behind.status, /not lie before what the summary there is covers/.test(behind.data.error)], [422, true]);
  assert.equal((await agent('POST', `/items/${id}/digest`, { summary: 'S', upto: 99999 })).status, 422);

  // The human discards it: the model is given everything again. And if a summary cannot be written, the step is done without one.
  const cleared = await human('DELETE', `/api/items/${id}/digest`);
  assert.deepEqual([cleared.status, cleared.data.digest, cleared.data.activity.at(-1).detail], [200, null, 'discarded the summary of the conversation']);
  run = await runHarness({ ...limit, STUB_SUMMARY: 'fail' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => call.summary), [true, false]);
  assert.match(run.stdout, /the summary could not be written \(Aider exited with code 1\); this step is given the conversation as it is\n/);
  assert.match(run.calls[1].prompt, /REPORT-1 detail[^]*REPORT-2 detail[^]*HUMAN-NOTE-2/);
  assert.equal((await item()).digest, null);
  // A summary that is no shorter than what it stands for is of no use.
  run = await runHarness({ ...limit, STUB_SUMMARY: 'LONG '.repeat(4000) });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /the summary came out no shorter than what it summarises \(\d+ characters for \d+\); it is not used\n/);
  assert.equal((await item()).digest, null);
  // Switched off: never by itself.
  run = await runHarness({ HARNESS_HISTORY_CHARS: '0' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.calls.map((call) => call.summary), [false]);

  // Done: nothing will run on it any more, so a summary cannot be asked for.
  await human('POST', `/api/items/${other}/comments`, { body: 'one' });
  await human('POST', `/api/items/${other}/comments`, { body: 'two' });
  assert.equal((await human('POST', `/api/items/${other}/digest`)).status, 200);
  const withdrawn = await human('DELETE', `/api/items/${other}/digest`);
  assert.deepEqual([withdrawn.status, withdrawn.data.digest_wanted, withdrawn.data.activity.at(-1).detail], [200, false, 'withdrew the request for a summary']);
});

test('harness.py sends a ticket back a step when a step is not satisfied, within the limit', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t, { launcher: fakeLauncher() });
  const steps = [
    { name: 'Plan', kind: 'analyse', prompt: 'Write the plan.' },
    { name: 'Build', kind: 'code', prompt: 'Follow the plan.' },
    { name: 'QA', kind: 'analyse', prompt: 'Check the acceptance criteria.' },
  ];
  await human('PUT', '/api/harness/pipeline', { steps, max_returns: 2 });
  const dir = mkdtempSync(join(tmpdir(), 'btb-loop-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');

  // Plays Aider. STUB_SEND_BACK names the step numbers that are "not satisfied" in this run.
  const stub = join(dir, 'stub-aider.mjs');
  const stubLog = join(dir, 'stub-log.jsonl');
  writeFileSync(stub, `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    const id = prompt.match(/ticket #(\\d+)/)[1];
    const step = Number(prompt.match(/This is step (\\d+) of/)[1]);
    const ask = args[args.indexOf('--chat-mode') + 1] === 'ask';
    const back = (process.env.STUB_SEND_BACK ?? '').split(',').includes(String(step));
    const question = (process.env.STUB_QUESTION ?? '').split(',').includes(String(step));
    // Files handed over with merge conflicts: "resolve" them by dropping the marker lines, unless told to leave them.
    const conflictFiles = args.filter((arg) => arg.startsWith('--file=')).map((arg) => arg.slice(7));
    if (process.env.STUB_RESOLVE !== 'no') {
      for (const file of conflictFiles) writeFileSync(file, readFileSync(file, 'utf8').split('\\n').filter((line) => !/^(<<<<<<<|=======|>>>>>>>)/.test(line)).join('\\n'));
    }
    // What was handed over read-only (the images attached to the ticket), and what Aider is told about the model.
    const reads = args.flatMap((arg, i) => (arg === '--read' ? [args[i + 1]] : []));
    const readBytes = reads.map((path) => readFileSync(path).length);
    const metadataAt = args.indexOf('--model-metadata-file');
    const metadata = metadataAt === -1 ? null : JSON.parse(readFileSync(args[metadataAt + 1], 'utf8'));
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ id, step, ask, prompt, conflictFiles, reads, readBytes, metadata }) + '\\n');
    const proposals = (process.env.STUB_FOLLOW_UP ?? '').split(';;').join('\\n');
    const answer = question
      ? 'Should the export be CSV or JSON? The ticket does not say.\\n\\nSTEP RESULT: QUESTION'
      : back
      ? 'Requirement not met in step ' + step + ': REASON-' + step + '.\\n\\n**STEP RESULT: SEND BACK**'
      : 'All good in step ' + step + '.\\n' + proposals + '\\nSTEP RESULT: DONE';
    appendFileSync(args[args.indexOf('--chat-history-file') + 1], '\\n#### prompt  \\n\\n' + answer + '\\n\\n> Tokens: 1 sent, 1 received.  \\n');
    if (!ask && !back && !question) {
      appendFileSync('feature-' + id + '.txt', 'work of step ' + step + '\\n');
      execFileSync('git', ['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', 'stub: build ticket ' + id]);
    }
  `);
  let stubEnv = {}; // further settings for the stand-in, for the next runs
  const runHarness = async (sendBack = '', question = '', resolve = '') => {
    const env = { ...gitEnv, BOTTHEBUILDER_URL: base, AGENT_TOKEN: TOKEN, AGENT_NAME: 'aider', HARNESS_REPO_DIR: repo, HARNESS_WORK_DIR: join(dir, 'work'), HARNESS_AIDER_CMD: `"${process.execPath}" "${stub}"`, STUB_LOG: stubLog, STUB_SEND_BACK: sendBack, STUB_QUESTION: question, STUB_RESOLVE: resolve, ...stubEnv };
    try {
      return { code: 0, stdout: (await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env })).stdout };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const stubCalls = () => readFileSync(stubLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const where = async (id) => {
    const ticket = await item(id);
    return [ticket.status, ticket.pipeline_step, ticket.pipeline_returns];
  };
  const ok = async (sendBack, question) => {
    const run = await runHarness(sendBack, question);
    assert.equal(run.code, 0, run.stdout);
    return run;
  };

  const id = await itemIn('To Do', { title: 'Looping ticket' });
  await ok(); // Plan
  await ok(); // Build
  assert.deepEqual(await where(id), ['In Progress', 2, 0]);
  assert.doesNotMatch(stubCalls()[0].prompt, /SEND BACK/, 'the first step has no step to send back to, so it is not offered');
  assert.match(stubCalls()[0].prompt, /# How to finish this step[\s\S]*STEP RESULT: DONE[\s\S]*STEP RESULT: QUESTION\n\s+if you cannot do this step without a decision from the human/, 'but it may ask');
  assert.match(stubCalls()[1].prompt, /# How to finish this step[\s\S]*STEP RESULT: DONE[\s\S]*STEP RESULT: SEND BACK\n\s+if they are not met[\s\S]*previous step \("Plan"\)/);

  // QA is not satisfied: the ticket goes back to Build instead of on to Review.
  let run = await ok('3');
  assert.match(run.stdout, /step 3\/3 "QA" was not satisfied and sent the ticket back to step 2/);
  assert.deepEqual(await where(id), ['In Progress', 1, 1]);
  let ticket = await item(id);
  assert.equal(ticket.comments.at(-1).body, '**Step 3/3 · QA · sent back to step 2 (Build), send-back 1 of 2**\n\nRequirement not met in step 3: REASON-3.\n\n**STEP RESULT: SEND BACK**');

  // Build runs again, in a fresh run, and is told why.
  await ok();
  assert.deepEqual(await where(id), ['In Progress', 2, 1]);
  const rebuild = stubCalls().at(-1);
  assert.deepEqual([rebuild.step, rebuild.ask], [2, false]);
  assert.match(rebuild.prompt, /sent back to step 2 \(Build\), send-back 1 of 2\*\*\n\nRequirement not met in step 3: REASON-3\./);
  assert.match(rebuild.prompt, /If the latest of them says the ticket was "sent back to step 2", you are repeating this step/);
  assert.equal(git('rev-list', '--count', `main..botthebuilder/${id}-looping-ticket`), '2', 'the repeated step adds to the same branch');

  // A code step can send back too: it changes nothing and says what the plan lacks. That is not a failure.
  await ok('3'); // QA sends back again (2 of 2)
  run = await ok('2'); // Build cannot work with the plan
  assert.deepEqual(await where(id), ['In Progress', 2, 2], 'the limit is used up, so Build could not send it back to Plan and the ticket moved on to QA');
  ticket = await item(id);
  assert.match(ticket.comments.at(-1).body, /^\*\*Step 2\/3 · Build · NOT SATISFIED, but the limit of 2 send-backs is used up: moving on\*\*\n\nRequirement not met in step 2: REASON-2\.[\s\S]*No code was changed in this step\.$/);
  assert.match(run.stdout, /send-back limit is used up; moving on/);
  assert.equal(ticket.pipeline_unresolved, true);

  // QA, still unhappy, cannot send back any more either: the ticket reaches Review, clearly marked.
  await ok('3');
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pipeline_returns, ticket.pipeline_unresolved], ['Review', 2, true]);
  assert.match(ticket.comments.at(-2).body, /^\*\*Step 3\/3 · QA · NOT SATISFIED, but the limit of 2 send-backs is used up: moving on\*\*/);
  assert.match(ticket.comments.at(-1).body, /all 3 pipeline steps are done\.\n\nWARNING: not every step was satisfied\./);
  assert.deepEqual(stubCalls().map((call) => call.step), [1, 2, 3, 2, 3, 2, 3], 'one step per run, back and forth');

  // A ticket whose steps are satisfied after one send-back says so, without a warning.
  const second = await itemIn('To Do', { title: 'Second' });
  await ok();
  await ok();
  await ok('3');
  await ok();
  await ok();
  ticket = await item(second);
  assert.deepEqual([ticket.status, ticket.pipeline_returns, ticket.pipeline_unresolved], ['Review', 1, false]);
  assert.match(ticket.comments.at(-1).body, /The ticket was sent back a step 1 time\(s\) on the way, and every step was satisfied in the end\./);
  assert.doesNotMatch(ticket.comments.at(-1).body, /WARNING/);

  // Rejected with "start again from Build": the next run does step 2 straight away, on the same branch, told what to fix.
  await human('POST', `/api/items/${second}/move`, { status: 'To Do', comment: 'Handle the empty case.', restart_step: 1 });
  await ok();
  assert.deepEqual(await where(second), ['In Progress', 2, 0]);
  const resumed = stubCalls().at(-1);
  assert.deepEqual([resumed.step, resumed.ask], [2, false]);
  assert.match(resumed.prompt, /\] human wrote:\nHandle the empty case\./);
  assert.equal(git('rev-list', '--count', `main..botthebuilder/${second}-second`), '3', 'it continued the branch it had');
  await human('POST', `/api/items/${second}/move`, { status: 'Backlog' });

  // Sending back from the first code step when it is allowed: back to Plan, nothing committed, no failure.
  const third = await itemIn('To Do', { title: 'Third' });
  await ok();
  await ok('2');
  assert.deepEqual(await where(third), ['In Progress', 0, 1]);
  assert.deepEqual(git('branch', '--list', `botthebuilder/${third}-*`), '', 'no branch yet');
  await human('POST', `/api/items/${third}/move`, { status: 'Done' });

  // A test step runs a command instead of the model. While the command fails, the ticket returns to the code step.
  const command = 'echo "checking as CI=$CI"; test -z "$AGENT_TOKEN$STUB_LOG" && test "$(cat feature-*.txt | wc -l)" -ge 2';
  await human('PUT', '/api/harness/pipeline', { steps: [steps[1], { name: 'Run the tests', kind: 'test', command }], max_returns: 2 });
  const tested = await itemIn('To Do', { title: 'Tested' });
  await ok(); // Build
  const modelRuns = stubCalls().length;
  run = await ok(); // the command fails: one line of work is not enough
  assert.match(run.stdout, /running the command: echo "checking[\s\S]*checking as CI=1[\s\S]*sent the ticket back to step 1/);
  assert.deepEqual(await where(tested), ['In Progress', 0, 1]);
  ticket = await item(tested);
  assert.equal(
    ticket.comments.at(-1).body,
    `**Step 2/2 · Run the tests · sent back to step 1 (Build), send-back 1 of 2**\n\nThe command \`${command}\` failed with exit code 1.\n\nLast output:\n\`\`\`\nchecking as CI=1\n\`\`\`\n\nFix the code so that this command passes.`,
  );
  assert.equal(stubCalls().length, modelRuns, 'a test step does not run the model');
  await ok(); // Build again, told why
  assert.match(stubCalls().at(-1).prompt, /failed with exit code 1\.[\s\S]*Fix the code so that this command passes\./);
  await ok(); // now the command passes, and that was the last step
  ticket = await item(tested);
  assert.deepEqual([ticket.status, ticket.pipeline_returns, ticket.pipeline_unresolved], ['Review', 1, false]);
  assert.match(ticket.comments.at(-2).body, /^\*\*Step 2\/2 · Run the tests\*\*\n\nThe command `.*` passed\.\n\nLast output:\n```\nchecking as CI=1\n```$/);
  assert.equal(stubCalls().length, modelRuns + 1);

  // A command that cannot be run at all is a setup problem, not something to send back and loop on.
  await human('PUT', '/api/harness/pipeline', { steps: [steps[1], { name: 'Run the tests', kind: 'test', command: 'no-such-test-runner --all' }], max_returns: 2 });
  const broken = await itemIn('To Do', { title: 'Broken setup' });
  await ok();
  const failed = await runHarness();
  assert.equal(failed.code, 1, failed.stdout);
  assert.deepEqual(await where(broken), ['In Progress', 1, 0], 'it stays on the test step');
  assert.match((await item(broken)).comments.at(-1).body, /could not be run \(exit code 127\)\. It runs inside the harness container, so the program it calls has to be installed in the harness image/);
  await human('POST', `/api/items/${broken}/move`, { status: 'Done' });

  // A ticket of a project with its own pipeline goes through that one: here a single step, so one run hands it over.
  await human('PUT', '/api/harness/pipeline', { steps, max_returns: 2 });
  assert.doesNotMatch(stubCalls().at(-1).prompt, /# General instructions/, 'a pipeline without general instructions adds no such section');
  await human('PATCH', '/api/projects/alpha/settings', { pipeline: { steps: [{ name: 'Only step', kind: 'code', prompt: 'Do it.' }], max_returns: 0, general_prompt: 'ALWAYS-APPLIES: keep it small.\nAnswer in English.' } });
  const own = await itemIn('To Do', { title: 'Own pipeline', project: 'alpha' });
  await ok();
  ticket = await item(own);
  assert.equal(ticket.status, 'Review');
  assert.match(ticket.comments.at(-2).body, /^\*\*Step 1\/1 · Only step\*\*/);
  assert.match(stubCalls().at(-1).prompt, /This is step 1 of 1 of the work on this ticket: "Only step"\./);
  // The general instructions of the pipeline come first, the step's own instructions right after them.
  assert.match(stubCalls().at(-1).prompt, /\n# General instructions \(they apply to every step of the work on this ticket\)\nALWAYS-APPLIES: keep it small\.\nAnswer in English\.\n\n# Your task in this step\nDo it\.\n/);

  // A step that cannot go on without a decision asks. The ticket waits; nothing is reported, pushed or repeated.
  await human('PUT', '/api/harness/pipeline', { steps, max_returns: 2 });
  const asking = await itemIn('To Do', { title: 'Asking' });
  await ok(); // Plan
  run = await ok('', '2'); // Build asks instead of building
  assert.match(run.stdout, /step 2\/3 "Build" asked the human a question; the ticket waits for the answer/);
  ticket = await item(asking);
  assert.deepEqual([ticket.status, ticket.pipeline_step, ticket.claimed_by, typeof ticket.question_at], ['In Progress', 1, 'aider', 'string']);
  assert.equal(ticket.comments.at(-1).body, '**Step 2/3 · Build · QUESTION for the human**\n\nShould the export be CSV or JSON? The ticket does not say.\n\nSTEP RESULT: QUESTION');
  assert.deepEqual(git('branch', '--list', `botthebuilder/${asking}-*`), '', 'a step that asks pushes nothing');
  // While it waits, a run finds nothing to do: the waiting ticket is not taken up again.
  const waitingRuns = stubCalls().length;
  const idle = await runHarness();
  assert.match(idle.stdout, /To Do is empty\. Exiting\./);
  assert.equal(stubCalls().length, waitingRuns);
  // The human answers in a comment; the same step runs again and is shown the answer.
  await human('POST', `/api/items/${asking}/comments`, { body: 'CSV, please.' });
  assert.equal((await item(asking)).question_at, null);
  await ok();
  assert.deepEqual(await where(asking), ['In Progress', 2, 0]);
  const answered = stubCalls().at(-1);
  assert.equal(answered.step, 2);
  assert.match(answered.prompt, /QUESTION for the human\*\*\n\nShould the export be CSV or JSON\?[\s\S]*\] human wrote:\nCSV, please\./);
  await human('POST', `/api/items/${asking}/move`, { status: 'Done' });

  // Images attached to a ticket are handed to the model, outside the working copy; a video is not, and the model is told so.
  const pictured = await itemIn('To Do', { title: 'Pictured' });
  const attach = (name, data) => fetch(`${base}/api/items/${pictured}/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data });
  const image = await (await attach('Screen Shot 1.png', MEDIA.png)).json();
  await attach('demo.mp4', MEDIA.mp4);
  stubEnv = { HARNESS_IMAGES: '1', HARNESS_VISION: '1', AIDER_MODEL: 'openai/local-model' };
  await ok(); // Plan
  let shown = stubCalls().at(-1);
  assert.deepEqual(shown.reads, [join(dir, 'work', 'attachments', `${image.id}-Screen-Shot-1.png`)]);
  assert.deepEqual(shown.readBytes, [MEDIA.png.length], 'the file the human attached, byte for byte in length');
  assert.deepEqual(shown.metadata, { 'openai/local-model': { supports_vision: true } }, 'Aider is told that this local model accepts images');
  assert.match(shown.prompt, new RegExp(`# Images attached to the ticket\\n[\\s\\S]*\\n- ${image.id}-Screen-Shot-1\\.png \\(attached as "Screen Shot 1\\.png"\\)\\n`));
  assert.match(shown.prompt, /# Attachments you cannot see\nThese files are attached to the ticket but are not shown to you: demo\.mp4\.\n/);
  await ok(); // Build, with the images again: every step starts from nothing
  shown = stubCalls().at(-1);
  assert.deepEqual([shown.step, shown.reads.length], [2, 1]);
  assert.doesNotMatch(git('ls-tree', '-r', '--name-only', `botthebuilder/${pictured}-pictured`), /Screen|attachments/, 'the image did not end up in the repository');
  // A hosted model: the images are passed on, and Aider is left to know whether the model can see.
  stubEnv = { HARNESS_IMAGES: '1' };
  await ok('3'); // QA sends back, so that there is another step to look at
  shown = stubCalls().at(-1);
  assert.deepEqual([shown.reads.length, shown.metadata], [1, null]);
  // A model that cannot see: nothing is fetched, and the prompt says what it is missing.
  stubEnv = {};
  await ok();
  shown = stubCalls().at(-1);
  assert.deepEqual([shown.reads, shown.metadata], [[], null]);
  assert.doesNotMatch(shown.prompt, /# Images attached to the ticket/);
  assert.match(shown.prompt, /not shown to you: Screen Shot 1\.png, demo\.mp4\.\nDo not guess what they contain\./);
  await human('POST', `/api/items/${pictured}/move`, { status: 'Backlog' });

  // What the model proposes as follow-up work becomes suggestions for the human: at most three per step, none twice.
  const noticing = await itemIn('To Do', { title: 'Noticing' });
  stubEnv = { STUB_FOLLOW_UP: 'FOLLOW-UP: Add a changelog | The project has none.;;- **follow-up:** Lint the tests;;FOLLOW-UP: add a CHANGELOG | Again.;;FOLLOW-UP: Fourth idea | Too many.' };
  run = await ok(); // Plan
  stubEnv = {};
  assert.match(stubCalls().at(-1).prompt, /do not do it\. Propose it instead, each on a line of its own, at most 3, in exactly this form:\n  FOLLOW-UP: <short title> \| <one or two sentences on what and why>/);
  assert.match(run.stdout, /suggested a follow-up ticket: Add a changelog[\s\S]*suggested a follow-up ticket: Lint the tests[\s\S]*follow-up not stored, the project has it already: add a CHANGELOG/);
  const suggested = (await human('GET', '/api/suggestions')).data;
  assert.deepEqual(suggested.map((entry) => [entry.title, entry.description, entry.author, entry.item_id]), [
    ['Add a changelog', 'The project has none.', 'aider', noticing],
    ['Lint the tests', '', 'aider', noticing],
  ]);
  assert.deepEqual(await where(noticing), ['In Progress', 1, 0], 'and the step itself went on as usual');
  await human('POST', `/api/items/${noticing}/move`, { status: 'Backlog' });

  // The main branch moves on while a ticket waits in Review. A code step first merges it into the ticket's branch.
  const clash = await itemIn('To Do', { title: 'Clash' });
  await ok();
  await ok();
  await ok();
  assert.equal((await item(clash)).status, 'Review');
  const clashBranch = `botthebuilder/${clash}-clash`;
  const contains = (branch, commit) => spawnSync('git', ['merge-base', '--is-ancestor', commit, branch], { cwd: repo, env: gitEnv }).status === 0;
  writeFileSync(join(repo, 'elsewhere.txt'), 'unrelated work by the human\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'human: unrelated');
  await human('POST', `/api/items/${clash}/move`, { status: 'To Do', comment: 'One more line, please.', restart_step: 1 });
  await ok(); // Build: no conflict, the merge just happens
  assert.equal(contains(clashBranch, 'main'), true, 'the branch now contains what happened on main');
  assert.deepEqual(stubCalls().at(-1).conflictFiles, []);
  assert.doesNotMatch(stubCalls().at(-1).prompt, /Merge conflicts to resolve/);
  assert.match((await item(clash)).comments.at(-1).body, /^\*\*Step 2\/3 · Build\*\*\n\nThe base branch `main` had moved on by 1 commit\(s\) and was merged into `botthebuilder\/\d+-clash` first\.\n\nCommitted to/);
  await ok(); // QA
  // Now the human changes the very file the ticket changed: a conflict. The board sends the ticket back to the code step.
  writeFileSync(join(repo, `feature-${clash}.txt`), 'the human wrote this meanwhile\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'human: the same file');
  await human('POST', `/api/items/${clash}/move`, { status: 'To Do', comment: 'The branch conflicts with main. Resolve the conflicts.', restart_step: 1 });
  const pushedBefore = git('rev-parse', clashBranch);
  // If the model leaves the conflict markers in, the step fails and nothing is pushed.
  const markersLeft = await runHarness('', '', 'no');
  assert.equal(markersLeft.code, 1, markersLeft.stdout);
  assert.match((await item(clash)).comments.at(-1).body, new RegExp(`was merged into the ticket's branch, but Aider left conflict markers in: feature-${clash}\\.txt\\. Nothing was pushed\\.`));
  assert.equal(git('rev-parse', clashBranch), pushedBefore);
  // The next try resolves them: the model is given the files and told what to do.
  await ok();
  const resolving = stubCalls().at(-1);
  assert.deepEqual(resolving.conflictFiles, [`feature-${clash}.txt`]);
  assert.match(resolving.prompt, new RegExp(`# Merge conflicts to resolve first\\nThe base branch \`main\` has changed since this ticket was started\\.[\\s\\S]*\\n- feature-${clash}\\.txt\\nThey are in the chat and contain conflict markers`));
  assert.equal(contains(clashBranch, 'main'), true);
  const resolved = git('show', `${clashBranch}:feature-${clash}.txt`);
  assert.doesNotMatch(resolved, /<<<<<<<|>>>>>>>/);
  assert.match(resolved, /the human wrote this meanwhile/);
  assert.match((await item(clash)).comments.at(-1).body, new RegExp(`had moved on by 1 commit\\(s\\) and was merged into \`${clashBranch}\` first\\. That gave conflicts in \`feature-${clash}\\.txt\`, which were resolved in this step\\.`));
  await human('POST', `/api/items/${clash}/move`, { status: 'Backlog' });

  // With sending back and questions switched off, no verdict is asked for or acted on.
  await human('PUT', '/api/harness/pipeline', { steps, max_returns: 0, questions: false });
  const fourth = await itemIn('To Do', { title: 'Fourth' });
  await ok();
  const notAllowed = await runHarness('', '2'); // Build "asks", but asking is off: with nothing committed that is an ordinary failure
  assert.equal(notAllowed.code, 1, notAllowed.stdout);
  ticket = await item(fourth);
  assert.equal(ticket.question_at, null, 'no question was posted');
  await human('POST', `/api/items/${fourth}/move`, { status: 'Done' });
  const fifth = await itemIn('To Do', { title: 'Fifth' });
  await ok();
  await ok();
  await ok('3');
  ticket = await item(fifth);
  assert.deepEqual([ticket.status, ticket.pipeline_returns, ticket.pipeline_unresolved], ['Review', 0, false]);
  assert.doesNotMatch(stubCalls().at(-1).prompt, /# How to finish this step/);
  assert.match(stubCalls().at(-1).prompt, /- Do not ask questions\. Make reasonable assumptions and state them\./);
});

test('harness.py does a step with the coding tool it names: Aider, Claude Code or a command of the host', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn, db } = await start(t);
  await human('PUT', '/api/harness/pipeline', {
    steps: [
      { name: 'Plan', kind: 'analyse', prompt: 'Write the plan.', tool: 'claude', model: 'opus' },
      { name: 'Build', kind: 'code', prompt: 'Build it.', tool: 'custom' },
      { name: 'Review', kind: 'analyse', prompt: 'Review it.', model: 'big-model' },
      { name: 'Fix', kind: 'code', prompt: 'Fix it.', tool: 'claude' },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), 'btb-tools-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  writeFileSync(join(repo, 'docs', 'CONVENTIONS.md'), 'Be tidy.\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');

  const stubLog = join(dir, 'stub-log.jsonl');
  // Plays Claude Code in print mode: reads the prompt from standard input, prints one JSON object per line, and
  // (in a step that may edit) leaves a changed file behind without committing it.
  const claude = join(dir, 'stub-claude.mjs');
  writeFileSync(claude, `
    import { appendFileSync, readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(0, 'utf8');
    const step = Number(prompt.match(/This is step (\\d+) of/)[1]);
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'claude', step, args, prompt, configDir: process.env.CLAUDE_CONFIG_DIR, quiet: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC }) + '\\n');
    const say = (event) => console.log(JSON.stringify(event));
    say({ type: 'system', subtype: 'init', session_id: 's1', tools: ['Read'] });
    if (process.env.STUB_CLAUDE === 'error') {
      say({ type: 'system', subtype: 'api_retry', error: 'rate_limit', attempt: 10 });
      say({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Request rejected (429)'], num_turns: 1 });
      process.exit(1);
    }
    say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look at the README first.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
    say({ type: 'user', message: { content: [{ type: 'tool_result', content: '# Project' }] } });
    console.log('a warning that is not JSON');
    if (args.includes('acceptEdits')) appendFileSync('fixed-by-claude.txt', 'fixed in step ' + step + '\\n');
    say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ANSWER of step ' + step + '.' }] } });
    say({ type: 'result', subtype: 'success', is_error: false, result: 'ANSWER of step ' + step + '.\\n\\nSTEP RESULT: DONE', num_turns: 2, total_cost_usd: 0.0421, usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 250 } });
  `);
  // Plays any other agent, started by a command of the host: prompt on standard input, answer into a file.
  const custom = join(dir, 'stub-agent.mjs');
  writeFileSync(custom, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const prompt = readFileSync(0, 'utf8');
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'custom', prompt, sameInFile: readFileSync(process.env.HARNESS_PROMPT_FILE, 'utf8') === prompt, kind: process.env.HARNESS_STEP_KIND, model: process.env.HARNESS_STEP_MODEL }) + '\\n');
    appendFileSync('built-by-agent.txt', 'built\\n');
    console.log('chatter that is not the answer');
    if (process.env.STUB_AGENT !== 'noanswerfile') writeFileSync(process.env.HARNESS_ANSWER_FILE, 'Built the thing.');
    if (process.env.STUB_AGENT !== 'noanswerfile') writeFileSync(process.env.HARNESS_USAGE_FILE, JSON.stringify({ tokens_sent: 10, tokens_received: 5 }));
  `);
  const aider = join(dir, 'stub-aider.mjs');
  writeFileSync(aider, `
    import { appendFileSync, readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'aider', args, prompt }) + '\\n');
    if (process.env.STUB_AIDER === 'ratelimit') {
      // What Aider prints when the provider turns it away; it then gives up and exits as if nothing were wrong.
      console.log('litellm.RateLimitError: AnthropicException - {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit."}}');
      process.exit(0);
    }
    appendFileSync(args[args.indexOf('--chat-history-file') + 1], '\\n#### prompt\\n\\n' + (process.env.STUB_ANSWER ?? 'Aider reviewed it. No findings.') + '\\n\\n> Tokens: 10 sent, 10 received.\\n');
    // What Aider prints after each reply of the model; the session cost is a running total.
    console.log('Tokens: 4.2k sent, 1.1k cache hit, 350 received. Cost: $0.02 message, $0.02 session.');
    console.log('Tokens: 12k sent, 1,234 received. Cost: $0.03 message, $0.05 session.');
  `);
  const node = `"${process.execPath}"`;
  const runHarness = async (extraEnv = {}) => {
    const env = { ...gitEnv, BOTTHEBUILDER_URL: base, AGENT_TOKEN: TOKEN, AGENT_NAME: 'aider', HARNESS_REPO_DIR: repo, HARNESS_WORK_DIR: join(dir, 'work'), STUB_LOG: stubLog, AIDER_MODEL: 'sonnet', HARNESS_AIDER_CMD: `${node} "${aider}"`, HARNESS_CLAUDE_CMD: `${node} "${claude}"`, HARNESS_AGENT_CMD: `${node} "${custom}"`, ...extraEnv };
    try {
      return { code: 0, stdout: (await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env })).stdout };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const calls = () => readFileSync(stubLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const flag = (args, name) => args[args.indexOf(name) + 1];
  const id = await itemIn('To Do', { title: 'Add export' });
  const branch = `botthebuilder/${id}-add-export`;

  // Step 1, a report by Claude Code: it may only read, gets the prompt on standard input, and its final answer is the result.
  // As when BotTheBuilder starts the harness, a run is under way for the ticket; what the tool used is noted on it.
  const underWay = (step) => db.startRun({ item_id: id, project: '', step, step_name: '', step_kind: '', returns: 0, started_at: new Date().toISOString() });
  const used = () => {
    const last = db.listRuns(id).at(-1);
    db.finishRun(last.id, { ended_at: new Date().toISOString(), exit_code: 0, outcome: 'done', log: null });
    return [last.tokens_sent, last.tokens_received, last.cost_usd];
  };
  underWay(0);
  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /this run used 1500 tokens sent, 250 received, \$0\.0421/);
  assert.deepEqual(used(), [1500, 250, 0.0421], 'Claude Code says in its result what the run used, cached input included');
  let call = calls().at(-1);
  assert.deepEqual([call.tool, call.step], ['claude', 1]);
  assert.deepEqual(call.args.slice(0, 4), ['--print', '--output-format', 'stream-json', '--verbose']);
  assert.deepEqual([flag(call.args, '--allowedTools'), flag(call.args, '--model'), call.args.includes('--permission-mode')], ['Read,Glob,Grep', 'opus', false], 'a report step cannot edit, and uses the model the step names');
  assert.ok(!call.args.some((arg) => /skip-permissions|bypassPermissions/.test(arg)), 'it is never given a free hand');
  assert.deepEqual([call.configDir, call.quiet], [join(dir, 'work', 'claude-config'), '1'], 'its own files stay with this run, and it does not phone home');
  assert.match(call.prompt, /# How you work here\n[\s\S]*Find and read the files you need yourself\.\nRead these first; they hold for all work in this repository: docs\/CONVENTIONS\.md\.\nDo not change any file in this step/);
  assert.doesNotMatch(call.prompt, /added to the chat/);
  let ticket = await item(id);
  assert.equal(ticket.pipeline_step, 1);
  assert.equal(ticket.comments.at(-1).body, '**Step 1/4 · Plan**\n\nANSWER of step 1.\n\nSTEP RESULT: DONE');
  // The log is readable: what the model wrote and which tools it used, not the raw JSON.
  assert.match(run.stdout, /Let me look at the README first\.\n\[Read\] \{"file_path": "README\.md"\}\na warning that is not JSON\nANSWER of step 1\.\n\[result: success, 2 turn\(s\)\]/);
  assert.doesNotMatch(run.stdout, /"type"|tool_result/);

  // Step 2, code by the host's own agent command: what it changed is committed for it, and its answer file is the result.
  underWay(1);
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(used(), [10, 5, null], 'a command can report its usage in a file; without a price there is no cost');
  call = calls().at(-1);
  assert.deepEqual([call.tool, call.kind, call.model, call.sameInFile], ['custom', 'code', 'sonnet', true]);
  assert.match(call.prompt, /keep going until it does\.\nDo not commit, push, switch branches/);
  assert.equal(git('log', '-1', '--format=%s', branch), `Build (ticket #${id}: Add export)`);
  assert.equal(git('show', `${branch}:built-by-agent.txt`), 'built');
  ticket = await item(id);
  assert.match(ticket.comments.at(-1).body, /^\*\*Step 2\/4 · Build\*\*\n\nCommitted to `botthebuilder\/1-add-export`:\n- Build \(ticket #1: Add export\)\n\nFiles changed in this step:\n- built-by-agent\.txt$/);

  // Step 3, a report by Aider with a model of its own: on a local LLM server, addressed like that server's other models.
  underWay(2);
  run = await runHarness({ HARNESS_MODEL_PREFIX: 'openai/' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(used(), [4200 + 1100 + 12000, 350 + 1234, 0.05], 'Aider reports after every reply: tokens add up, the session cost is the last one');
  call = calls().at(-1);
  assert.deepEqual([call.tool, flag(call.args, '--model'), flag(call.args, '--chat-mode')], ['aider', 'openai/big-model', 'ask']);
  assert.doesNotMatch(call.prompt, /How you work here/);
  assert.match(call.prompt, /added to the chat/);

  // Step 4, code by Claude Code: it may edit and run commands, with the model of the settings; then the ticket is handed over.
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  call = calls().at(-1);
  assert.deepEqual([flag(call.args, '--allowedTools'), flag(call.args, '--permission-mode'), flag(call.args, '--model')], ['Read,Glob,Grep,Edit,Write,Bash', 'acceptEdits', 'sonnet']);
  assert.equal(claudeCommandModel({ AIDER_MODEL: 'openai/org/local:Q4', HARNESS_MODEL_PREFIX: 'openai/' }), null, 'a model of the local LLM server is Aider\'s, not Claude Code\'s');
  assert.equal(claudeCommandModel({ AIDER_MODEL: 'sonnet' }), 'sonnet');
  assert.equal(git('show', `${branch}:fixed-by-claude.txt`), 'fixed in step 4');
  ticket = await item(id);
  assert.equal(ticket.status, 'Review');
  assert.match(ticket.comments.at(-2).body, /Committed to `botthebuilder\/1-add-export`:\n- Fix \(ticket #1: Add export\)/);

  // When Claude Code fails, the ticket says why in its own words.
  const second = await itemIn('To Do', { title: 'Second' });
  // Here it is the provider that refused: a failure that may pass, which the exit code says, so that it is tried again later.
  run = await runHarness({ STUB_CLAUDE: 'error' });
  assert.equal(run.code, 3, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, /stopped on this ticket at step 1\/4 "Plan": Claude Code ended with an error: Request rejected \(429\) This looks like trouble at the model provider \("Request rejected \(429\)"\), which may pass\.\n[\s\S]*BotTheBuilder tries the step again by itself after a pause/);
  // A tool that is not in the harness image is named as the problem.
  run = await runHarness({ HARNESS_CLAUDE_CMD: join(dir, 'no-such-program') });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, /Claude Code could not be started \(.*\)\. The program has to be installed in the harness image[\s\S]*has set it aside \(on hold\)[\s\S]*press Resume in the ticket to retry the step/);

  // The tool of the settings serves steps that name none; "custom" without a command on the host is a configuration problem.
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Just do it', kind: 'code', prompt: 'Do it.' }] });
  await human('POST', `/api/items/${second}/move`, { status: 'To Do' });
  run = await runHarness({ HARNESS_TOOL: 'custom', HARNESS_AGENT_CMD: '' });
  assert.equal(run.code, 2, run.stdout);
  assert.match(run.stdout, /CONFIGURATION PROBLEM: The coding tool "custom" needs the command to run: set HARNESS_AGENT_CMD/);
  run = await runHarness({ HARNESS_TOOL: 'custom', STUB_AGENT: 'noanswerfile' });
  assert.equal(run.code, 0, run.stdout);
  assert.equal(calls().at(-1).tool, 'custom');
  assert.equal((await item(second)).status, 'Review');

  // With Aider, provider trouble shows in what it printed before it gave up without a result.
  const third = await itemIn('To Do', { title: 'Third' });
  run = await runHarness({ STUB_AIDER: 'ratelimit' });
  assert.equal(run.code, 3, run.stdout);
  assert.match(run.stdout, /FAILED, BUT IT MAY PASS: Aider finished without committing any change\. This looks like trouble at the model provider \("RateLimitError"\)/);
  assert.equal((await item(third)).status, 'In Progress');

  // Started for a plan instead of a ticket, it has the model break the goal down and hands the proposal in.
  const planFor = (goal) => {
    const plan = db.createPlan({ project: '', goal });
    db.startPlan(plan.id, 0, new Date().toISOString());
    return plan.id;
  };
  const proposal = [
    { title: 'Add the export module', description: 'Create export.js with toCsv().', acceptance_criteria: '- toCsv exists', priority: 2, depends_on: [] },
    { title: 'Add an Export button', description: 'Call toCsv() from the toolbar.', acceptance_criteria: '- the button downloads a file', depends_on: [1] },
  ];
  let plan = planFor('Let people export the board as CSV.');
  const before = git('rev-parse', 'main');
  run = await runHarness({ HARNESS_PLAN: String(plan), HARNESS_TICKET: '', STUB_ANSWER: 'I looked at the code. Two tickets will do.\n\n```json\n' + JSON.stringify(proposal, null, 2) + '\n```' });
  assert.equal(run.code, 0, run.stdout);
  call = calls().at(-1);
  assert.equal(flag(call.args, '--chat-mode'), 'ask', 'planning changes nothing');
  assert.match(call.prompt, /# The goal\nLet people export the board as CSV\.\n\n# Tickets the project already has \(do not propose what they cover\)\n- #\d+ /);
  assert.match(call.prompt, /End your answer with the tickets as one JSON array in a ```json block/);
  let written = db.getPlan(plan);
  assert.deepEqual([written.status, written.error, written.tokens_sent], ['ready', null, 16200 + 1100]);
  assert.deepEqual(written.tickets, [{ ...proposal[0] }, { ...proposal[1], priority: 3 }]);
  assert.match(run.stdout, /plan \d+: proposed 2 ticket\(s\)/);
  assert.equal(git('rev-parse', 'main'), before, 'and nothing is pushed');
  // An answer without the tickets fails the plan, in words the human can read; so does a proposal that makes no sense.
  plan = planFor('Something vague.');
  run = await runHarness({ HARNESS_PLAN: String(plan), HARNESS_TICKET: '', STUB_ANSWER: 'I am not sure what you want.' });
  assert.equal(run.code, 0, run.stdout);
  written = db.getPlan(plan);
  assert.equal(written.status, 'failed');
  assert.match(written.error, /^The model did not end its answer with the tickets as a JSON list\. The end of what it wrote:\n\nI am not sure what you want\./);
  plan = planFor('Circular.');
  run = await runHarness({ HARNESS_PLAN: String(plan), HARNESS_TICKET: '', STUB_ANSWER: '[{"title": "A", "depends_on": [2]}, {"title": "B"}]' });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual([db.getPlan(plan).status, db.getPlan(plan).error], ['failed', "The agent's proposal could not be used: ticket 1: depends_on must list positions of tickets before it in the list (1 to 0)."]);
  // A plan the human discarded meanwhile is left alone.
  plan = planFor('Changed my mind.');
  db.discardPlan(plan);
  run = await runHarness({ HARNESS_PLAN: String(plan), HARNESS_TICKET: '' });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /plan \d+ is not waiting to be written any more \(it is discarded\)/);

  // What the project has learned is part of every prompt; what the model says it learned is proposed to the human.
  // And a ticket that names its own model (a replay does) is done with that one, whatever the step says.
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Think', kind: 'analyse', prompt: 'Think.', model: 'step-model' }] });
  db.addLesson({ project: '', text: 'Indent with two spaces, never with tabs.' });
  db.addLesson({ project: '', text: 'Not kept yet.', source: 'agent', status: 'pending' });
  const fourth = await itemIn('To Do', { title: 'Fourth', run_model: 'ticket-model' });
  for (const other of [second, third]) await human('POST', `/api/items/${other}/move`, { status: 'Backlog' });
  run = await runHarness({ STUB_ANSWER: 'Thought about it.\n\nLESSON: Quote every CSV field that contains a comma.\nLESSON: **Dates are stored in UTC.**\nLESSON: A third one is one too many.' });
  assert.equal(run.code, 0, run.stdout);
  call = calls().at(-1);
  assert.equal(flag(call.args, '--model'), 'ticket-model');
  assert.match(call.prompt, /# Lessons from earlier tickets of this project \(keep to every one of them\)\n- Indent with two spaces, never with tabs\.\n\n# Your task in this step\nThink\./);
  assert.doesNotMatch(call.prompt, /Not kept yet/);
  assert.match(call.prompt, /LESSON: <the rule, in one sentence, without reference to this ticket>/);
  assert.deepEqual(db.listLessons({ project: '' }).filter((lesson) => lesson.item_id === fourth).map((lesson) => [lesson.text, lesson.status, lesson.source]), [
    ['Quote every CSV field that contains a comma.', 'pending', 'agent'],
    ['Dates are stored in UTC.', 'pending', 'agent'],
  ]);
});

test('harness.py does a screenshot step: it starts the app, takes a picture of each page and attaches them', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  // A port nobody uses, for the app the step starts.
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  const steps = [
    { name: 'Build', kind: 'code', prompt: 'Build it.' },
    { name: 'Look at it', kind: 'screenshot', command: `${python} -m http.server ${port} --bind 127.0.0.1`, url: `http://127.0.0.1:${port}/ http://127.0.0.1:${port}/page.html` },
    { name: 'QA', kind: 'analyse', prompt: 'Check it.' },
  ];
  await human('PUT', '/api/harness/pipeline', { steps });
  const dir = mkdtempSync(join(tmpdir(), 'btb-shots-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');

  const stubLog = join(dir, 'stub-log.jsonl');
  // Plays Aider: the code step adds a page; the report step answers.
  const aider = join(dir, 'stub-aider.mjs');
  writeFileSync(aider, `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'aider', args, prompt }) + '\\n');
    if (args[args.indexOf('--chat-mode') + 1] === 'ask') {
      appendFileSync(args[args.indexOf('--chat-history-file') + 1], '\\n#### prompt\\n\\nIt looks right.\\n\\n> Tokens: 10 sent, 10 received.\\n');
    } else {
      appendFileSync('page.html', '<h1>Hello</h1>\\n'); // appended, so that a repeated step changes something too
      execFileSync('git', ['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', 'add a page']);
    }
  `);
  // Plays the browser: asks the app for the page, to prove it runs, and writes a "picture" that says what it got.
  const camera = join(dir, 'stub-camera.mjs');
  writeFileSync(camera, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    const [url, file] = process.argv.slice(2);
    const res = await fetch(url);
    const text = await res.text();
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'camera', url, status: res.status, sawPage: text.includes('<h1>Hello</h1>') }) + '\\n');
    writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(' picture of ' + url)]));
    if (url.endsWith('page.html')) console.log('console error: favicon.ico not found');
  `);
  const node = `"${process.execPath}"`;
  const runHarness = async (extraEnv = {}) => {
    const env = { ...gitEnv, BOTTHEBUILDER_URL: base, AGENT_TOKEN: TOKEN, AGENT_NAME: 'aider', HARNESS_REPO_DIR: repo, HARNESS_WORK_DIR: join(dir, 'work'), STUB_LOG: stubLog, HARNESS_IMAGES: '1', HARNESS_AIDER_CMD: `${node} "${aider}"`, HARNESS_SCREENSHOT_CMD: `${node} "${camera}"`, ...extraEnv };
    try {
      return { code: 0, stdout: (await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env })).stdout };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const calls = () => readFileSync(stubLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const answering = () => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
  const id = await itemIn('To Do', { title: 'Add a page' });

  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  // The screenshot step: the app is started from the ticket's branch, each page is photographed, and the app is stopped.
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(calls().filter((call) => call.tool === 'camera'), [
    { tool: 'camera', url: `http://127.0.0.1:${port}/`, status: 200, sawPage: false },
    { tool: 'camera', url: `http://127.0.0.1:${port}/page.html`, status: 200, sawPage: true },
  ], 'the app served the page the code step had just added');
  assert.equal(await answering(), false, 'the app is not left running');
  let ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pipeline_step], ['In Progress', 2]);
  assert.deepEqual(ticket.attachments.map((entry) => [entry.name, entry.mime, entry.source, entry.step]), [['step-2-page-1.png', 'image/png', 'agent', 1], ['step-2-page-2.png', 'image/png', 'agent', 1]]);
  assert.equal(
    ticket.comments.at(-1).body,
    `**Step 2/3 · Look at it**\n\nStarted the app with \`${steps[1].command}\` and took 2 screenshots, attached to the ticket:\n- \`step-2-page-1.png\`: http://127.0.0.1:${port}/\n- \`step-2-page-2.png\`: http://127.0.0.1:${port}/page.html\n  - console error: favicon.ico not found`,
  );
  const picture = await fetch(`${base}/api/items/${id}/attachments/${ticket.attachments[1].id}`);
  assert.match(Buffer.from(await picture.arrayBuffer()).toString('latin1'), /picture of http:\/\/127\.0\.0\.1:\d+\/page\.html$/);

  // The step after it is shown the pictures, and told what they are.
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  const qa = calls().at(-1);
  assert.equal(qa.args.filter((arg, index) => qa.args[index - 1] === '--read' && /attachments\/\d+-step-2-page-\d\.png$/.test(arg)).length, 2);
  assert.match(qa.prompt, /Those marked as screenshots of the running app show what the work on this ticket looks like so far:\n- \d+-step-2-page-1\.png \(attached as "screenshot of the running app, taken in step 2"\)/);
  assert.equal((await item(id)).status, 'Review');

  // An app that does not come up is the code's problem: the ticket goes back to the code step with what the app printed.
  await human('PUT', '/api/harness/pipeline', { steps: [steps[0], { ...steps[1], command: 'echo "Error: Cannot find module express"; exit 1' }, steps[2]] });
  const second = await itemIn('To Do', { title: 'Second' });
  await runHarness();
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(second);
  assert.deepEqual([ticket.pipeline_step, ticket.pipeline_returns, ticket.attachments.length], [0, 1, 0]);
  assert.match(ticket.comments.at(-1).body, /sent back to step 1 \(Build\)[\s\S]*ended with exit code 1 before nothing answered at http:\/\/127\.0\.0\.1:\d+\/, so no screenshot could be taken\.\n\nWhat it printed:\n```\nError: Cannot find module express\n```\n\nFix the code so that the app starts/);
  // So is one that starts but never answers; the wait has a limit.
  await human('PUT', '/api/harness/pipeline', { steps: [steps[0], { ...steps[1], command: 'sleep 30' }, steps[2]] });
  await runHarness();
  run = await runHarness({ HARNESS_SHOT_WAIT_SECONDS: '1' });
  assert.equal(run.code, 0, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, /was started, but after 1 seconds nothing answered at/);
  // Without a browser in the image the step cannot be done at all, which is said, and is not the code's fault.
  await human('PUT', '/api/harness/pipeline', { steps });
  await runHarness();
  run = await runHarness({ HARNESS_SCREENSHOT_CMD: '' });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, /A screenshot step needs a browser: Playwright with Chromium, as the default harness image has it\./);
  assert.equal(await answering(), false);
  // A command for the pictures that does not finish is stopped when the step's time is up, and one that cannot be
  // started is named. Both are said on the ticket, and the app is not left running.
  run = await runHarness({ HARNESS_SCREENSHOT_CMD: 'sh -c "sleep 30"', HARNESS_TIMEOUT_MINUTES: '0.04' });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, /at step 2\/3 "Look at it": The screenshot command did not finish within \d+ seconds for http:\/\/127\.0\.0\.1:\d+\/ and was stopped\./);
  run = await runHarness({ HARNESS_SCREENSHOT_CMD: join(dir, 'no-such-camera') });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, /The screenshot command \(HARNESS_SCREENSHOT_CMD\) could not be started: .*No such file or directory/);
  assert.equal(await answering(), false);

  // The project's download cache: if one is mounted, the package managers are pointed at it, also in the commands
  // of test steps, which otherwise see next to nothing of the harness's environment.
  await human('POST', `/api/items/${second}/move`, { status: 'Backlog' });
  await human('PUT', '/api/harness/pipeline', { steps: [steps[0], { name: 'Tests', kind: 'test', command: 'echo "npm=$npm_config_cache pip=$PIP_CACHE_DIR token=${AGENT_TOKEN:-none}"' }] });
  const cache = join(dir, 'cache');
  mkdirSync(cache);
  const third = await itemIn('To Do', { title: 'Third' });
  await runHarness({ HARNESS_CACHE_DIR: cache });
  run = await runHarness({ HARNESS_CACHE_DIR: cache });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /using the project's download cache at /);
  assert.match((await item(third)).comments.at(-2).body, new RegExp(`npm=${cache}/npm pip=${cache}/pip token=none`), 'the step before the review summary');
  // Without one, nothing is set.
  const fourth = await itemIn('To Do', { title: 'Fourth' });
  await runHarness({ HARNESS_CACHE_DIR: join(dir, 'no-such-folder') });
  run = await runHarness({ HARNESS_CACHE_DIR: join(dir, 'no-such-folder') });
  assert.match((await item(fourth)).comments.at(-2).body, /npm= pip= token=none/);
  assert.doesNotMatch(run.stdout, /download cache/);
  // Nor when the harness is not told of one at all, as when the setting is off.
  const fifth = await itemIn('To Do', { title: 'Fifth' });
  await runHarness();
  run = await runHarness();
  assert.match((await item(fifth)).comments.at(-2).body, /npm= pip= token=none/);
  assert.doesNotMatch(run.stdout, /download cache/);
});
