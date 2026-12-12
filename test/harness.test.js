// harness.py end to end, with a stand-in for Aider: one ticket per run, branches, a board that restarts, time limits,
// failures. Needs python3 and git.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { DIFF_SCRIPT } from '../launcher.js';
import { ROOT, TOKEN, python, hasGit, start } from './helpers.js';

/**
 * A repository with one commit on `main` and a stand-in for Aider, for the tests of how harness.py deals with
 * branches and with things going wrong. The stand-in notes every call (the ticket, and whether it was asked for an
 * answer) and then does what STUB_MODE says: "work" (the default) commits a line to work-<ticket>.txt, "noop"
 * changes nothing. "hang" never finishes, and has started a program of its own that would leave the file
 * `still-alive` behind if it lived for two and a half seconds. "linger" does the work and ends, but leaves a program
 * running, in a session of its own, that keeps the output open for half a minute (its process id is in `linger.pid`).
 * "latin1" commits a text file that is not UTF-8, and "wreck" deletes the working copy it was started in.
 * Asked for an answer, it writes one into the chat history the way Aider does. Every call also notes which
 * work-<ticket>.txt files it found in its working copy (`files`).
 */
function harnessSetup(t, base) {
  const dir = mkdtempSync(join(tmpdir(), 'btb-harness-'));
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
  const stub = join(dir, 'stub-aider.mjs');
  const stubLog = join(dir, 'stub-log.jsonl');
  writeFileSync(stub, `
    import { execFileSync, spawn } from 'node:child_process';
    import { appendFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    const id = prompt.match(/ticket #(\\d+)/)[1];
    const ask = args[args.indexOf('--chat-mode') + 1] === 'ask';
    const mode = process.env.STUB_MODE ?? 'work';
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ id, ask, mode, prompt, files: readdirSync('.').filter((name) => name.startsWith('work-')).sort() }) + '\\n');
    if (mode === 'wreck') {
      console.log('tidying up');
      rmSync(process.cwd(), { recursive: true, force: true });
      process.exit(0);
    }
    if (mode === 'hang') {
      spawn('sh', ['-c', 'sleep 2.5 && touch "$STUB_DIR/still-alive"'], { stdio: 'inherit' });
      console.log('thinking, for ever');
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
    if (mode === 'linger') {
      const left = spawn('sleep', ['30'], { stdio: 'inherit', detached: true });
      writeFileSync(process.env.STUB_DIR + '/linger.pid', String(left.pid));
      left.unref();
    }
    if (ask) {
      appendFileSync(args[args.indexOf('--chat-history-file') + 1], '\\n# aider chat started at 2026-12-05 10:00:00\\n\\n#### the prompt\\n\\nREPORT for ticket ' + id + ': all is well.\\n\\n> Tokens: 10 sent, 10 received.  \\n');
    } else if (mode === 'latin1') {
      writeFileSync('menu.txt', Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from(' au lait\\n')]));
      execFileSync('git', ['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', 'stub: a file in Latin-1']);
    } else if (mode === 'work' || mode === 'linger') {
      appendFileSync('work-' + id + '.txt', 'a round of work\\n');
      execFileSync('git', ['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', 'stub: work on ticket ' + id]);
    }
  `);
  const stubCalls = () => (existsSync(stubLog) ? readFileSync(stubLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  const runHarness = async (extraEnv = {}) => {
    const env = { ...gitEnv, BOTTHEBUILDER_URL: base, AGENT_TOKEN: TOKEN, AGENT_NAME: 'aider', HARNESS_REPO_DIR: repo, HARNESS_WORK_DIR: join(dir, 'work'), HARNESS_AIDER_CMD: `"${process.execPath}" "${stub}"`, STUB_LOG: stubLog, STUB_DIR: dir, ...extraEnv };
    try {
      return { code: 0, stdout: (await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env })).stdout };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };
  return { dir, repo, git, runHarness, stubCalls };
}

/**
 * Stands between harness.py and the board, and can play the board being restarted: a request for which `down`
 * answers "cut" gets no answer (the connection is closed), one for which it answers a number gets that status.
 * Everything else is passed on to the board at `base`.
 */
async function boardFront(t, base) {
  const front = { requests: [], down: () => null };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = `${req.method} ${req.url}`;
    front.requests.push(request);
    const down = front.down(request);
    if (down === 'cut') return req.socket.destroy();
    if (down) return res.writeHead(down).end('restarting');
    const headers = Object.fromEntries(['authorization', 'content-type'].filter((name) => req.headers[name]).map((name) => [name, req.headers[name]]));
    const answer = await fetch(base + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    return res.writeHead(answer.status, { 'Content-Type': answer.headers.get('content-type') ?? 'application/json' }).end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  front.url = `http://127.0.0.1:${server.address().port}`;
  return front;
}

test('harness.py does one ticket per run, starts each from scratch, and hands back branches', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  // This test is about one harness run per ticket; the multi-step pipeline has its own test below.
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Write the code', kind: 'code', prompt: 'Implement the ticket.' }] });
  const dir = mkdtempSync(join(tmpdir(), 'botthebuilder-harness-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  // Keep every git call, including the harness's own, away from the real user configuration.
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
  const mainHead = git('rev-parse', 'HEAD');

  // Plays the part of Aider: reads the prompt, changes files, commits.
  const stub = join(dir, 'stub-aider.mjs');
  const stubLog = join(dir, 'stub-log.jsonl');
  writeFileSync(stub, `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    const id = prompt.match(/ticket #(\\d+)/)[1];
    // What is already lying around when "Aider" starts on this ticket?
    const history = args[args.indexOf('--chat-history-file') + 1];
    const leftovers = readdirSync('.').filter((name) => name.startsWith('leftover-') || name.startsWith('.aider'));
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ id, args, prompt, cwd: process.cwd(), historyExisted: existsSync(history), leftovers }) + '\\n');
    appendFileSync(history, 'chat about ticket ' + id + '\\n');
    writeFileSync('leftover-' + id + '.tmp', 'untracked junk from ticket ' + id);
    writeFileSync('.aider.cache-' + id, 'cache');
    if (process.env.STUB_MODE === 'fail') { console.log('boom from the stub'); process.exit(3); }
    if (process.env.STUB_MODE === 'nochange') { console.log('nothing to do'); process.exit(0); }
    appendFileSync('feature-' + id + '.txt', 'one round of work\\n');
    if (prompt.includes('with docs')) appendFileSync('docs/NOTES.md', 'notes for ticket ' + id + '\\n');
    execFileSync('git', ['add', 'feature-' + id + '.txt', 'docs']);
    execFileSync('git', ['commit', '--quiet', '-m', 'stub: work on ticket ' + id]);
    console.log('stub aider finished ticket ' + id);
  `);
  const runHarness = async (mode, extraEnv = {}) => {
    const env = {
      ...gitEnv,
      BOTTHEBUILDER_URL: base,
      AGENT_TOKEN: TOKEN,
      AGENT_NAME: 'aider',
      HARNESS_REPO_DIR: repo,
      HARNESS_WORK_DIR: join(dir, 'work'),
      HARNESS_AIDER_CMD: `"${process.execPath}" "${stub}"`,
      STUB_LOG: stubLog,
      STUB_MODE: mode,
      ...extraEnv,
    };
    try {
      const { stdout } = await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env });
      return { code: 0, stdout };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const stubCalls = () => readFileSync(stubLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  // Nothing to do: it exits straight away.
  const idle = await runHarness('ok');
  assert.equal(idle.code, 0, idle.stdout);
  assert.match(idle.stdout, /To Do is empty/);

  // Two tickets, the more urgent one second in the column.
  const second = await itemIn('To Do', { title: 'Second thing!', priority: 2 });
  const first = await itemIn('To Do', { title: 'Add export with docs', priority: 1, acceptance_criteria: '- a file exists' });
  const run = await runHarness('ok');
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual([(await item(first)).status, (await item(second)).status], ['Review', 'To Do'], 'one run does exactly one ticket, the most urgent');
  assert.match(run.stdout, /Exiting so that the next step gets a fresh container/);
  const run2 = await runHarness('ok');
  assert.equal(run2.code, 0, run2.stdout);

  const [a, b] = [await item(first), await item(second)];
  assert.deepEqual([a.status, a.claimed_by, b.status, b.claimed_by], ['Review', null, 'Review', null]);
  assert.deepEqual([a.docs_updated, a.docs_files], [true, ['docs/NOTES.md']], 'doc files are detected from the diff');
  assert.equal(b.docs_updated, false);
  assert.match(b.docs_skipped_reason, /No documentation file was changed/);
  const summary = a.comments.at(-1);
  assert.equal(summary.author, 'aider');
  assert.match(summary.body, new RegExp(`Branch: \`botthebuilder/${first}-add-export-with-docs\``));
  assert.match(summary.body, /- stub: work on ticket/);
  assert.match(summary.body, /- docs\/NOTES\.md\n- feature-\d+\.txt/);
  assert.match(a.comments[0].body, /^\*\*Step 1\/1 · Write the code\*\*\n\nCommitted to `botthebuilder\/\d+-add-export-with-docs`:\n- stub: work on ticket/);

  // Sequential, most urgent first: the first ticket is in Review before the second is claimed.
  const order = stubCalls().map((call) => Number(call.id));
  assert.deepEqual(order, [first, second]);
  const reviewedFirst = a.activity.find((entry) => entry.to_status === 'Review').created_at;
  const claimedSecond = b.activity.find((entry) => entry.to_status === 'In Progress').created_at;
  assert.ok(reviewedFirst <= claimedSecond, 'no overlap between tickets');

  // The work arrives as branches; the human's checkout is untouched.
  assert.deepEqual(git('branch', '--format=%(refname:short)').split('\n').sort(), ['main', `botthebuilder/${first}-add-export-with-docs`, `botthebuilder/${second}-second-thing`].sort());
  assert.deepEqual([git('rev-parse', '--abbrev-ref', 'HEAD'), git('rev-parse', 'HEAD'), git('status', '--porcelain')], ['main', mainHead, '']);
  assert.equal(git('log', '--format=%an|%s', `main..botthebuilder/${first}-add-export-with-docs`), 'Test Human|stub: work on ticket ' + first);
  assert.equal(git('show', `botthebuilder/${second}-second-thing:feature-${second}.txt`), 'one round of work');
  assert.equal(git('rev-list', '--count', `main..botthebuilder/${second}-second-thing`), '1', 'each ticket starts from the base branch, not from the previous ticket');

  // How Aider is invoked: unattended, no shell commands, conventions read-only, never inside the mounted repository.
  const call = stubCalls()[0];
  for (const flag of ['--yes-always', '--no-suggest-shell-commands', '--no-detect-urls', '--no-gitignore', '--no-check-update']) assert.ok(call.args.includes(flag), flag);
  assert.equal(call.args[call.args.indexOf('--read') + 1], 'docs/CONVENTIONS.md');
  assert.ok(!call.cwd.startsWith(repo) && call.cwd.endsWith(join('work', 'repo')), 'works in its own clone');
  assert.match(call.prompt, /This is step 1 of 1 of the work on this ticket: "Write the code"\.\n\n# Your task in this step\nImplement the ticket\.\n/);
  assert.match(call.prompt, /# Ticket title\nAdd export with docs\n/);
  assert.match(call.prompt, /# Acceptance criteria\n- a file exists\n/);

  // Rejected: the next round continues on the same branch and sees the feedback.
  await human('POST', `/api/items/${first}/move`, { status: 'To Do', comment: 'Please also handle the empty case.' });
  const again = await runHarness('ok', { HARNESS_AIDER_ARGS: '--model test-model' });
  assert.equal(again.code, 0, again.stdout);
  assert.equal((await item(first)).status, 'Review');
  assert.equal(git('rev-list', '--count', `main..botthebuilder/${first}-add-export-with-docs`), '2', 'second commit on top of the first');
  const round2 = stubCalls().at(-1);
  assert.match(round2.prompt, /human wrote:\nPlease also handle the empty case\./);
  assert.deepEqual(round2.args.slice(-2), ['--model', 'test-model'], 'extra Aider arguments are appended');

  // The human has the ticket's branch checked out: git refuses the delivery and the harness says so.
  git('checkout', '--quiet', `botthebuilder/${first}-add-export-with-docs`);
  await human('POST', `/api/items/${first}/move`, { status: 'To Do', comment: 'One more thing.' });
  const blocked = await runHarness('ok');
  assert.equal(blocked.code, 1, blocked.stdout);
  assert.match((await item(first)).comments.at(-1).body, /The harness stopped on this ticket at step 1\/1 "Write the code": git push .* failed/);
  assert.equal(git('status', '--porcelain'), '', 'the checked-out branch was not changed under the human');
  git('checkout', '--quiet', 'main');
  assert.equal((await runHarness('ok')).code, 0, 'after switching away, Start delivers it');
  assert.equal((await item(first)).status, 'Review');
  assert.equal(git('rev-list', '--count', `main..botthebuilder/${first}-add-export-with-docs`), '3');

  // Aider fails: the ticket stays In Progress with an explanation, and the harness exits with an error.
  const third = await itemIn('To Do', { title: 'Third' });
  const waiting = await itemIn('To Do', { title: 'Waits its turn', priority: 9 });
  const failed = await runHarness('fail');
  assert.equal(failed.code, 1, failed.stdout);
  let c = await item(third);
  assert.deepEqual([c.status, c.claimed_by], ['In Progress', 'aider']);
  assert.match(c.comments.at(-1).body, /The harness stopped on this ticket at step 1\/1 "Write the code": Aider exited with code 3\.[\s\S]*boom from the stub/);
  assert.equal((await item(waiting)).status, 'To Do', 'it stops instead of moving on to the next ticket');

  // Aider "succeeds" without changing anything: also a stop, never an empty review.
  const empty = await runHarness('nochange');
  assert.equal(empty.code, 1, empty.stdout);
  assert.match((await item(third)).comments.at(-1).body, /without committing any change/);
  assert.equal((await item(third)).status, 'In Progress');

  // Started again, it first resumes its own In Progress ticket, then takes the rest.
  const resumed = await runHarness('ok');
  assert.equal(resumed.code, 0, resumed.stdout);
  assert.match(resumed.stdout, new RegExp(`ticket #${third}: Third, step 1/1`), 'it continues its own In Progress ticket first');
  c = await item(third);
  assert.deepEqual([c.status, (await item(waiting)).status], ['Review', 'To Do'], 'the resumed ticket is this run\'s one ticket');
  assert.equal((await runHarness('ok')).code, 0);
  assert.equal((await item(waiting)).status, 'Review');
  assert.deepEqual(stubCalls().slice(-2).map((entry) => Number(entry.id)), [third, waiting]);

  // Every ticket started from scratch: no files, caches or chat history from any earlier ticket.
  const calls = stubCalls();
  assert.ok(calls.length >= 9, 'the stub ran many times in the same work directory');
  assert.deepEqual(calls.filter((entry) => entry.historyExisted || entry.leftovers.length > 0), []);
  assert.equal(git('ls-files', '--others', '--exclude-standard'), '', 'none of that junk reached the repository');
  for (const branch of git('branch', '--format=%(refname:short)').split('\n')) {
    assert.doesNotMatch(git('ls-tree', '-r', '--name-only', branch), /leftover-|\.aider/, `${branch} carries no junk`);
  }

  // Started for one particular ticket (as BotTheBuilder does), it takes that one, not the most urgent.
  const urgent = await itemIn('To Do', { title: 'Urgent', priority: 0 });
  const chosen = await itemIn('To Do', { title: 'Chosen', priority: 9 });
  const forOne = await runHarness('ok', { HARNESS_TICKET: String(chosen) });
  assert.equal(forOne.code, 0, forOne.stdout);
  assert.deepEqual([(await item(chosen)).status, (await item(urgent)).status], ['Review', 'To Do']);
  // If that ticket is no longer waiting (the human moved it meanwhile), it does nothing rather than take another.
  const before = stubCalls().length;
  const stale = await runHarness('ok', { HARNESS_TICKET: String(chosen) });
  assert.equal(stale.code, 0, stale.stdout);
  assert.match(stale.stdout, new RegExp(`ticket #${chosen} is not waiting for this agent any more \\(it is Review\\)`));
  assert.deepEqual([stubCalls().length, (await item(urgent)).status], [before, 'To Do']);
  await human('POST', `/api/items/${urgent}/move`, { status: 'Done' });

  // Configuration problems are reported as such.
  const noRepo = await runHarness('ok', { HARNESS_REPO_DIR: join(dir, 'missing') });
  assert.equal(noRepo.code, 2);
  assert.match(noRepo.stdout, /CONFIGURATION PROBLEM: .*is not a git repository/);
  const badToken = await runHarness('ok', { AGENT_TOKEN: 'wrong' });
  assert.equal(badToken.code, 2);
  assert.match(badToken.stdout, /rejected the agent token/);
});

test('harness.py runs one pipeline step per run and passes results on through the ticket', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', {
    steps: [
      { name: 'Plan', kind: 'analyse', prompt: 'Write the plan. PLAN-INSTRUCTIONS' },
      { name: 'Write the code', kind: 'code', prompt: 'Follow the plan. CODE-INSTRUCTIONS' },
      { name: 'Review', kind: 'analyse', prompt: 'Review the diff. REVIEW-INSTRUCTIONS' },
      { name: 'Fix findings', kind: 'code', prompt: 'Fix what the review found. FIX-INSTRUCTIONS' },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), 'btb-pipeline-test-'));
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

  // Plays Aider. In ask mode it writes an answer into the chat history the way Aider does; otherwise it commits.
  const stub = join(dir, 'stub-aider.mjs');
  const stubLog = join(dir, 'stub-log.jsonl');
  writeFileSync(stub, `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(args[args.indexOf('--message-file') + 1], 'utf8');
    const id = prompt.match(/ticket #(\\d+)/)[1];
    const step = Number(prompt.match(/This is step (\\d+) of/)[1]);
    const ask = args[args.indexOf('--chat-mode') + 1] === 'ask';
    const settingsAt = args.indexOf('--model-settings-file');
    const settings = settingsAt === -1 ? null : readFileSync(args[settingsAt + 1], 'utf8');
    appendFileSync(process.env.STUB_LOG, JSON.stringify({ id, step, ask, prompt, settings }) + '\\n');
    if (process.env.STUB_ANSWERS === 'loop') {
      // A model stuck in a loop: the same fifteen lines for ever. It must be stopped, not waited for.
      for (let round = 0; round < 40; round++) for (let n = 0; n < 15; n++) console.log('Potential bug: styles.css has no rule number ' + n + '. yes.\\n');
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
    const history = args[args.indexOf('--chat-history-file') + 1];
    const quoted = prompt.split('\\n').map((line) => '#### ' + line + '  ').join('\\n');
    // Real answers contain markdown that looks like Aider's own markers ("#### " and "> "); it must survive.
    const report = 'REPORT of step ' + step + ' for ticket ' + id + '.\\n\\n#### A heading inside the answer\\n> and a quoted line\\n\\n1. A first point that is long enough to be a real answer.\\n2. A second point.';
    const note = 'Yes, please also add the main file.';
    // A reasoning model's thinking is recorded by Aider inside a tag; it must not end up on the ticket.
    const thinking = '<thinking-content-7bbeb8e1>\\n\\nLet me think. PRIVATE-THOUGHTS\\n\\n</thinking-content-7bbeb8e1>\\n\\n';
    const turns = { one: [thinking + report], followup: [report, note], refined: [note, report + '\\n3. Refined after reading the files.'], empty: [], thinkingonly: [thinking] }[process.env.STUB_ANSWERS ?? 'one'];
    if (ask) {
      let text = '\\n# aider chat started at 2026-11-29 15:00:00\\n\\n> Aider v0.86.2  \\n> Model: stub with ask edit format  \\n\\n' + quoted + '\\n';
      for (const turn of turns) text += '\\n' + turn + '\\n\\n> Tokens: 10 sent, 10 received.  \\n> README.md  \\n> Add file to the chat? (Y)es/(N)o [Yes]: y  \\n';
      appendFileSync(history, text);
      console.log('stub answered step ' + step);
    } else if (process.env.STUB_CODE !== 'noop') {
      appendFileSync('feature-' + id + '.txt', 'work of step ' + step + '\\n');
      execFileSync('git', ['add', '-A']);
      execFileSync('git', ['commit', '--quiet', '-m', 'stub: step ' + step + ' of ticket ' + id]);
    }
  `);
  const runHarness = async (extraEnv = {}) => {
    const env = { ...gitEnv, BOTTHEBUILDER_URL: base, AGENT_TOKEN: TOKEN, AGENT_NAME: 'aider', HARNESS_REPO_DIR: repo, HARNESS_WORK_DIR: join(dir, 'work'), HARNESS_AIDER_CMD: `"${process.execPath}" "${stub}"`, STUB_LOG: stubLog, ...extraEnv };
    try {
      return { code: 0, stdout: (await promisify(execFile)(python, [join(ROOT, 'harness.py')], { env })).stdout };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const stubCalls = () => readFileSync(stubLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const branches = () => git('branch', '--format=%(refname:short)').split('\n').sort();

  const id = await itemIn('To Do', { title: 'Add export', acceptance_criteria: '- it exports' });
  const branch = `botthebuilder/${id}-add-export`;

  // Run 1: the plan. A written answer, no code, and the ticket stays with the harness.
  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  let ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.claimed_by, ticket.pipeline_step], ['In Progress', 'aider', 1]);
  assert.deepEqual(ticket.comments.map((c) => [c.author, c.body]), [['aider', `**Step 1/4 · Plan**\n\nREPORT of step 1 for ticket ${id}.\n\n#### A heading inside the answer\n> and a quoted line\n\n1. A first point that is long enough to be a real answer.\n2. A second point.`]]);
  assert.deepEqual(branches(), ['main'], 'a report step delivers no branch');
  assert.deepEqual(stubCalls().map((call) => [call.step, call.ask]), [[1, true]], 'exactly one step per run');
  assert.match(stubCalls()[0].prompt, /# Your task in this step\nWrite the plan\. PLAN-INSTRUCTIONS\n/);
  assert.match(stubCalls()[0].prompt, /\(no code has been changed for this ticket yet\)/);
  assert.match(stubCalls()[0].prompt, /Do not change any file\./);

  // Run 2: the code. It is given the plan, commits, and the branch appears.
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pipeline_step], ['In Progress', 2]);
  assert.match(ticket.comments.at(-1).body, new RegExp(`^\\*\\*Step 2/4 · Write the code\\*\\*\\n\\nCommitted to \`${branch}\`:\\n- stub: step 2 of ticket ${id}\\n\\nFiles changed in this step:\\n- feature-${id}\\.txt$`));
  assert.deepEqual(branches(), [branch, 'main']);
  let call = stubCalls().at(-1);
  assert.deepEqual([call.step, call.ask], [2, false]);
  assert.match(call.prompt, /Follow the plan\. CODE-INSTRUCTIONS/);
  assert.match(call.prompt, /aider wrote:\n\*\*Step 1\/4 · Plan\*\*\n\nREPORT of step 1 for ticket/, 'the plan reaches the next step through the ticket');
  assert.doesNotMatch(call.prompt, /Do not change any file\./);

  // Run 3: the review sees the diff. Aider asked a follow-up question after the answer; the answer is what counts.
  run = await runHarness({ STUB_ANSWERS: 'followup' });
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(id);
  assert.equal(ticket.pipeline_step, 3);
  assert.match(ticket.comments.at(-1).body, /^\*\*Step 3\/4 · Review\*\*\n\nREPORT of step 3 for ticket \d+\.\n\n#### A heading inside the answer\n> and a quoted line\n\n1\. A first point[\s\S]*2\. A second point\.$/);
  call = stubCalls().at(-1);
  assert.deepEqual([call.step, call.ask], [3, true]);
  assert.match(call.prompt, new RegExp(`# Changes made for this ticket so far[^\\n]*\\ndiff --git a/feature-${id}\\.txt b/feature-${id}\\.txt[\\s\\S]*\\n\\+work of step 2\\n`), 'the diff of the branch is in the prompt');
  assert.equal(git('rev-list', '--count', `main..${branch}`), '1', 'a report step commits nothing');

  // Run 4: the last step finds nothing to fix. That is fine for a later code step, and the ticket is handed over.
  run = await runHarness({ STUB_CODE: 'noop' });
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.claimed_by, ticket.pipeline_step], ['Review', null, null]);
  assert.deepEqual(ticket.comments.slice(-2).map((c) => c.body.split('\n')[0]), ['**Step 4/4 · Fix findings**', `The harness finished ticket #${id}: all 4 pipeline steps are done.`]);
  assert.match(ticket.comments.at(-2).body, /No changes were needed in this step\./);
  assert.match(ticket.comments.at(-1).body, new RegExp(`Branch: \`${branch}\`[\\s\\S]*Commits on the branch:\\n- stub: step 2 of ticket ${id}\\n[\\s\\S]*- feature-${id}\\.txt`));
  assert.equal(ticket.docs_updated, false);
  assert.equal(stubCalls().length, 4);
  assert.deepEqual([(await runHarness()).code, stubCalls().length], [0, 4], 'nothing left to do');

  // Rejected: the pipeline starts over from step 1, with the feedback and the earlier results in view.
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Handle the empty case too.' });
  // The model first asks for a file and only then gives the real answer: the later, fuller answer counts.
  run = await runHarness({ STUB_ANSWERS: 'refined' });
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pipeline_step], ['In Progress', 1]);
  assert.match(ticket.comments.at(-1).body, /^\*\*Step 1\/4 · Plan\*\*\n\nREPORT of step 1[\s\S]*3\. Refined after reading the files\.$/);
  call = stubCalls().at(-1);
  assert.match(call.prompt, /human wrote:\nHandle the empty case too\./);
  assert.match(call.prompt, /\+work of step 2\n/, 'the earlier round\'s code is shown to the planner');

  // The first code step of the pipeline must leave work on the ticket's branch. For a new ticket that means a commit
  // of its own (the test above); here the branch holds the work of the first round, so finding nothing more to do
  // is an answer, not a failure.
  run = await runHarness({ STUB_CODE: 'noop' });
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pipeline_step], ['In Progress', 2]);
  assert.equal(ticket.comments.at(-1).body, `**Step 2/4 · Write the code**\n\nNo changes were needed in this step. The ticket's branch \`${branch}\` already holds 1 commit(s) that \`main\` does not have.`);
  assert.equal(git('rev-list', '--count', `main..${branch}`), '1');

  // A report step with no answer fails the same way, whether the model returned nothing or only its thinking.
  run = await runHarness({ STUB_ANSWERS: 'thinkingonly' });
  assert.equal(run.code, 1, run.stdout);
  assert.doesNotMatch(JSON.stringify((await item(id)).comments), /PRIVATE-THOUGHTS/);
  run = await runHarness({ STUB_ANSWERS: 'empty' });
  assert.equal(run.code, 1, run.stdout);
  ticket = await item(id);
  assert.equal(ticket.pipeline_step, 2);
  assert.match(ticket.comments.at(-1).body, /at step 3\/4 "Review": Aider finished without writing an answer\./);

  // A model that keeps printing the same lines is stopped at once instead of being waited for until the time limit.
  const loopStarted = Date.now();
  run = await runHarness({ STUB_ANSWERS: 'loop' });
  assert.equal(run.code, 1, run.stdout);
  assert.ok(Date.now() - loopStarted < 30_000, 'stopped long before the stand-in would have finished');
  ticket = await item(id);
  assert.equal(ticket.pipeline_step, 2, 'the step is not counted as done');
  assert.match(ticket.comments.at(-1).body, /at step 3\/4 "Review": The model got stuck repeating the same lines over and over and was stopped\./);
  assert.equal(stubCalls().at(-1).settings, null, 'no sampling override unless a local model server is in use');

  // With a local model server, Aider is told to leave the temperature to that server.
  run = await runHarness({ HARNESS_SERVER_SAMPLING: '1', AIDER_MODEL: 'openai/org/Model-GGUF:Q4' });
  assert.equal(run.code, 0, run.stdout);
  assert.equal(stubCalls().at(-1).settings, '- name: "openai/org/Model-GGUF:Q4"\n  use_temperature: false\n');
  assert.equal((await item(id)).pipeline_step, 3);

  // The human shortens the pipeline while the ticket is in it: the next run simply hands it over.
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Write the code', kind: 'code', prompt: 'c' }] });
  const before = stubCalls().length;
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(id);
  assert.deepEqual([ticket.status, stubCalls().length - before], ['Review', 0]);
  assert.match(ticket.comments.at(-1).body, /all 2 pipeline steps are done/);
});

test('harness.py never takes a ticket\'s branch as the base branch, even while the human has one checked out', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Write the code', kind: 'code', prompt: 'Implement the ticket.' }] });
  const { git, runHarness } = harnessSetup(t, base);
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;

  const first = await itemIn('To Do', { title: 'First' });
  assert.equal((await runHarness()).code, 0);
  // The human checks the work out to try it, and leaves it checked out while the next ticket is worked on.
  git('checkout', '--quiet', `botthebuilder/${first}-first`);
  const second = await itemIn('To Do', { title: 'Second' });
  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /working copy ready, base branch: main\n/);
  assert.equal(git('log', '--format=%s', `main..botthebuilder/${second}-second`), `stub: work on ticket ${second}`, 'the new ticket starts from main, not from the ticket that is checked out');
  assert.match((await item(second)).comments.at(-1).body, new RegExp(`Branch: \`botthebuilder/${second}-second\` \\(pushed to your repository; based on \`main\`\\)`));

  // A repository whose main branch is called master.
  git('branch', '-m', 'main', 'master');
  const third = await itemIn('To Do', { title: 'Third' });
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /working copy ready, base branch: master\n/);
  assert.equal(git('rev-list', '--count', `master..botthebuilder/${third}-third`), '1');

  // Neither: it does not guess. Nothing is claimed, and the human is told what to set.
  git('branch', '-m', 'master', 'trunk');
  const fourth = await itemIn('To Do', { title: 'Fourth' });
  run = await runHarness();
  assert.equal(run.code, 2, run.stdout);
  assert.match(run.stdout, new RegExp(`CONFIGURATION PROBLEM: The repository has a ticket's branch checked out \\(botthebuilder/${first}-first\\), and has neither a branch main nor a branch master to take as the base branch instead\\. Set the base branch in Settings\\.`));
  assert.equal((await item(fourth)).status, 'To Do');
  run = await runHarness({ HARNESS_BASE_BRANCH: 'trunk' });
  assert.equal(run.code, 0, run.stdout);
  assert.equal(git('rev-list', '--count', `trunk..botthebuilder/${fourth}-fourth`), '1');
});

test('harness.py keeps a ticket on the branch it began on when the ticket is renamed', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Write the code', kind: 'code', prompt: 'Implement.' }, { name: 'Polish', kind: 'code', prompt: 'Polish.' }] });
  const { git, runHarness } = harnessSetup(t, base);
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const ticketBranches = () => git('for-each-ref', '--format=%(refname:short)', 'refs/heads/botthebuilder').split('\n');

  const id = await itemIn('To Do', { title: 'Add export' });
  const branch = `botthebuilder/${id}-add-export`;
  assert.equal((await runHarness()).code, 0);
  assert.deepEqual(ticketBranches(), [branch]);

  // The human gives the ticket a better title while it is under way. The next step goes on where the first left off.
  assert.equal((await human('PATCH', `/api/items/${id}`, { title: 'Export the board as CSV' })).status, 200);
  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(ticketBranches(), [branch], 'no second branch under the new title');
  assert.equal(git('rev-list', '--count', `main..${branch}`), '2', 'the second step built on the first');
  let ticket = await item(id);
  assert.equal(ticket.status, 'Review');
  assert.match(ticket.comments.at(-2).body, new RegExp(`Committed to \`${branch}\``));
  assert.match(ticket.comments.at(-1).body, new RegExp(`Branch: \`${branch}\` [\\s\\S]*- stub: work on ticket ${id}\n- stub: work on ticket ${id}\n`), 'the summary names the branch that holds the work, all of it');

  // The same after a rejection, with yet another title.
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Also the archive.' });
  await human('PATCH', `/api/items/${id}`, { title: 'CSV export, archive included' });
  assert.equal((await runHarness()).code, 0);
  assert.deepEqual([ticketBranches(), git('rev-list', '--count', `main..${branch}`)], [[branch], '3']);

  // Two branches for the ticket (as an older version left them): it does not choose, and says so on the ticket.
  git('branch', `botthebuilder/${id}-csv-export-archive-included`, 'main');
  run = await runHarness();
  assert.equal(run.code, 1, run.stdout);
  ticket = await item(id);
  assert.match(ticket.comments.at(-1).body, new RegExp(`The harness stopped on this ticket at step 2/2 "Polish": Ticket #${id} has more than one branch in the repository \\(${branch} botthebuilder/${id}-csv-export-archive-included\\), so it is not clear which one holds its work\\. Delete the ones that do not \\(git branch -D <name>\\), then try again\\.`));
  git('branch', '-D', `botthebuilder/${id}-csv-export-archive-included`);
  assert.equal((await runHarness()).code, 0);
  assert.equal((await item(id)).status, 'Review');
});

test('harness.py waits out a restart of the board, and gives up in the way that lets its ticket be tried again', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Write the code', kind: 'code', prompt: 'Implement.' }, { name: 'Review', kind: 'analyse', prompt: 'Review.' }] });
  const { git, runHarness, stubCalls } = harnessSetup(t, base);
  const front = await boardFront(t, base);
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const quick = { BOTTHEBUILDER_URL: front.url, HARNESS_BOARD_RETRY_SECONDS: '0.05', HARNESS_BOARD_WAIT_SECONDS: '20' };
  const reports = () => front.requests.filter((request) => /^POST .*\/step$/.test(request)).length;

  // The board goes away just as the step is to be reported, and is back a few tries later: first it does not
  // answer at all, then it answers that it is not ready. The step is reported all the same, once.
  const first = await itemIn('To Do', { title: 'First' });
  let failures = 0;
  front.down = (request) => (request.endsWith('/step') && ++failures <= 4 ? (failures <= 2 ? 'cut' : 503) : null);
  let run = await runHarness(quick);
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /BotTheBuilder at http:\/\/127\.0\.0\.1:\d+ cannot be reached \(.+\); trying again for up to 20 seconds\n[\s\S]*BotTheBuilder answers again\n/);
  assert.deepEqual([reports(), (await item(first)).pipeline_step, (await item(first)).comments.length], [5, 1, 1], 'four tries in vain, then the report arrived');

  // An answer that says the request itself is wrong (4xx) is not asked for again.
  front.requests.length = 0;
  front.down = () => null;
  run = await runHarness({ ...quick, AGENT_TOKEN: 'wrong' });
  assert.deepEqual([run.code, front.requests], [2, ['GET /api/agent/pipeline']]);
  assert.match(run.stdout, /rejected the agent token/);
  await human('POST', `/api/items/${first}/move`, { status: 'Backlog' });

  // The board stays away for longer than the harness waits. The run ends with the exit code for "it may pass" (3),
  // on which BotTheBuilder tries this ticket again later; 2 would hold every harness container.
  const second = await itemIn('To Do', { title: 'Second' });
  front.down = (request) => (request.endsWith('/step') ? 'cut' : null);
  run = await runHarness({ ...quick, HARNESS_BOARD_WAIT_SECONDS: '0.3' });
  assert.equal(run.code, 3, run.stdout);
  assert.match(run.stdout, /FAILED, BUT IT MAY PASS: BotTheBuilder at http:\S+ could not be reached for 0\.3 seconds \(.+\)\.\n$/);
  let ticket = await item(second);
  assert.deepEqual([ticket.status, ticket.claimed_by, ticket.pipeline_step, ticket.comments.length], ['In Progress', 'aider', 0, 0], 'the board knows nothing of the step');
  assert.equal(git('log', '--format=%s', `main..botthebuilder/${second}-second`), `stub: work on ticket ${second}`, 'but its commit had been handed over already');

  // Tried again, the step finds its work done: the model changes nothing. What the branch holds counts, so this is
  // not "the first code step changed nothing", and the ticket moves on.
  front.down = () => null;
  run = await runHarness({ ...quick, STUB_MODE: 'noop' });
  assert.equal(run.code, 0, run.stdout);
  ticket = await item(second);
  assert.equal(ticket.pipeline_step, 1);
  assert.equal(ticket.comments.at(-1).body, `**Step 1/2 · Write the code**\n\nNo changes were needed in this step. The ticket's branch \`botthebuilder/${second}-second\` already holds 1 commit(s) that \`main\` does not have.`);
  assert.deepEqual(stubCalls().slice(-2).map((call) => [Number(call.id), call.mode]), [[second, 'work'], [second, 'noop']]);
  // A ticket whose branch holds nothing is another matter: there, a first code step without a commit has failed.
  await human('POST', `/api/items/${second}/move`, { status: 'Backlog' });
  const third = await itemIn('To Do', { title: 'Third' });
  run = await runHarness({ ...quick, STUB_MODE: 'noop' });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(third)).comments.at(-1).body, /Aider finished without committing any change\./);

  // A board that is not there at all when the harness starts: the same exit code, after the same wait.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const nowhere = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));
  run = await runHarness({ ...quick, BOTTHEBUILDER_URL: nowhere, HARNESS_BOARD_WAIT_SECONDS: '0.2' });
  assert.equal(run.code, 3, run.stdout);
  assert.match(run.stdout, /could not be reached for 0\.2 seconds/);
});

test('harness.py stops a step with everything it started when its time is up, and is not held up by what a tool leaves running', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Write the code', kind: 'code', prompt: 'Implement.' }, { name: 'Tests', kind: 'test', command: 'echo started; (sleep 2.5 && touch "$TMPDIR/mark") & sleep 60' }] });
  const { dir, runHarness } = harnessSetup(t, base);
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // The coding tool does not finish, and has started a program of its own. When the time limit is up both are
  // stopped, and the harness does not wait for either. (Whether the program got to leave its mark is looked at
  // further down, when it would have had the time to.)
  const first = await itemIn('To Do', { title: 'Hangs' });
  const hangBegan = Date.now();
  let run = await runHarness({ STUB_MODE: 'hang', HARNESS_TIMEOUT_MINUTES: '0.02' });
  assert.equal(run.code, 1, run.stdout);
  assert.ok(Date.now() - hangBegan < 20_000, 'stopped at the time limit, not when the stand-in would have finished');
  assert.match((await item(first)).comments.at(-1).body, /at step 1\/2 "Write the code": The step did not finish within its time limit of 0\.02 minutes, and Aider was stopped\.[\s\S]*thinking, for ever/);

  // The tool does its work and ends, but leaves something running that keeps its output open (a server it started
  // in the background, say). The step is done when the tool is done.
  const lingerBegan = Date.now();
  run = await runHarness({ STUB_MODE: 'linger' });
  assert.equal(run.code, 0, run.stdout);
  assert.ok(Date.now() - lingerBegan < 20_000, 'not held up until the program that was left running ends');
  assert.match(run.stdout, /the program has ended, but something it started keeps its output open; that is not waited for/);
  assert.equal((await item(first)).pipeline_step, 1);
  process.kill(Number(readFileSync(join(dir, 'linger.pid'), 'utf8')));
  await pause(Math.max(0, 4500 - (Date.now() - hangBegan)));
  assert.equal(existsSync(join(dir, 'still-alive')), false, 'what the tool that hung had started was stopped with it');

  // The command of a test step is stopped the same way, with what it started.
  const commandBegan = Date.now();
  run = await runHarness({ HARNESS_TIMEOUT_MINUTES: '0.02', TMPDIR: dir });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(first)).comments.at(-1).body, /at step 2\/2 "Tests": The command `.*` did not finish within 0\.02 minutes and was stopped\.[\s\S]*started/);

  // The time limit is for the step, not for each call of the tool: a step that calls its tool several times (a
  // summary first, a long diff in parts) has one limit for all of them. Here the first call is quick, the second
  // is stopped when the limit is up, and the third is not started any more.
  const code = `
import json, time
from harness_lib import process
process.start_clock()
runs = []
for seconds in ("0.2", "30", "30"):
    began = time.monotonic()
    code, _, stopped = process.run_process(["sleep", seconds], "The tool", cwd=".")
    runs.append([code, stopped, time.monotonic() - began])
print("RUNS " + json.dumps(runs))
`;
  const { stdout } = await promisify(execFile)(python, ['-c', code], { cwd: ROOT, env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', HARNESS_TIMEOUT_MINUTES: '0.03' } });
  const runs = JSON.parse(stdout.split('RUNS ')[1]);
  const outOfTime = 'The step did not finish within its time limit of 0.03 minutes, and The tool was stopped.';
  assert.deepEqual(runs.map(([exit, stopped]) => [exit, stopped]), [[0, null], [null, outOfTime], [null, outOfTime]]);
  assert.ok(runs[1][2] < 5 && runs[2][2] < 1, `the second call got what was left of the limit, the third nothing: ${runs.map((entry) => entry[2].toFixed(1))}`);

  await pause(Math.max(0, 4500 - (Date.now() - commandBegan)));
  assert.equal(existsSync(join(dir, 'mark')), false, 'what the command of the test step had started was stopped with it');
});

test('harness.py says on the ticket why it stopped, also for an error nobody foresaw', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Write the code', kind: 'code', prompt: 'Implement.' }, { name: 'Review', kind: 'analyse', prompt: 'Review.' }] });
  const { runHarness, stubCalls } = harnessSetup(t, base);
  const front = await boardFront(t, base);
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;

  // The ticket's changes hold a byte that is not UTF-8 (a file in another encoding). The diff is read all the same,
  // with the byte replaced, and the step that is shown the diff runs.
  const first = await itemIn('To Do', { title: 'Menu' });
  assert.equal((await runHarness({ STUB_MODE: 'latin1' })).code, 0);
  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.match(stubCalls().at(-1).prompt, /\n\+caf\ufffd au lait\n/, 'the diff reached the prompt, with the byte it could not read replaced');
  assert.equal((await item(first)).status, 'Review');

  // Something goes wrong that the harness has no message for: here the tool deletes the working copy, so the git
  // command after it cannot even be started. The ticket says so, the log has the traceback, and the run ends as a
  // failed step (exit code 1), which sets the ticket aside.
  const second = await itemIn('To Do', { title: 'Wrecked' });
  run = await runHarness({ STUB_MODE: 'wreck' });
  assert.equal(run.code, 1, run.stdout);
  let ticket = await item(second);
  assert.deepEqual([ticket.status, ticket.pipeline_step], ['In Progress', 0]);
  assert.match(
    ticket.comments.at(-1).body,
    /^The harness stopped on this ticket at step 1\/2 "Write the code": The harness ran into an error it did not expect \(FileNotFoundError: .*\)\. The log of this run has the details; the fault may well be in BotTheBuilder and not in the ticket\.\n\nLast output:\n```\ntidying up\n```\n\nThe ticket is still In Progress at this step, and BotTheBuilder has set it aside/,
  );
  assert.match(run.stdout, /\[harness\] an error the harness did not expect:\nTraceback \(most recent call last\):[\s\S]*FileNotFoundError[\s\S]*\[harness\] FAILED: The harness ran into an error it did not expect/);

  // A step that was done but that the board does not take (anything but "the ticket is gone") is said on the ticket too.
  front.down = (request) => (request.endsWith('/step') ? 422 : null);
  run = await runHarness({ BOTTHEBUILDER_URL: front.url });
  assert.equal(run.code, 1, run.stdout);
  assert.match((await item(second)).comments.at(-1).body, new RegExp(`^The harness stopped on this ticket at step 1/2 "Write the code": Reporting step 1/2 "Write the code" of ticket #${second} failed \\(HTTP 422\\)`));
  front.down = () => null;
  assert.equal((await runHarness({ BOTTHEBUILDER_URL: front.url, STUB_MODE: 'noop' })).code, 0);
  // So is a hand-over for review that fails, after the last step was done and reported.
  front.down = (request) => (request.endsWith('/review') ? 400 : null);
  run = await runHarness({ BOTTHEBUILDER_URL: front.url });
  assert.equal(run.code, 1, run.stdout);
  ticket = await item(second);
  assert.deepEqual([ticket.status, ticket.pipeline_step], ['In Progress', 2]);
  assert.match(ticket.comments.at(-1).body, new RegExp(`^The harness stopped on this ticket at the hand-over for review: Submitting ticket #${second} for review failed \\(HTTP 400\\)`));
  front.down = () => null;
  assert.equal((await runHarness({ BOTTHEBUILDER_URL: front.url })).code, 0);
  assert.equal((await item(second)).status, 'Review');
});

test('a ticket built on work in Review starts from that work, and only its own changes count as its own', { skip: !python || !hasGit ? 'needs python3 and git' : false }, async (t) => {
  const { human, base, itemIn, db } = await start(t);
  db.setSetting('harness_config', JSON.stringify({ build_on_review: true }));
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'Plan it.' }, { name: 'Write the code', kind: 'code', prompt: 'Implement the ticket.' }] });
  const { dir, repo, git, runHarness, stubCalls } = harnessSetup(t, base);
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const twice = async (env) => [await runHarness(env), await runHarness(env)];
  const mainHead = git('rev-parse', 'main');
  const model = await itemIn('To Do', { title: 'Data model' });
  const ui = await itemIn('To Do', { title: 'UI', blocked_by: [model] });
  const modelBranch = `botthebuilder/${model}-data-model`;
  const uiBranch = `botthebuilder/${ui}-ui`;

  // The model: planned, written and handed over, with the commit its branch stands at.
  for (const run of await twice()) assert.equal(run.code, 0, run.stdout);
  assert.deepEqual([(await item(model)).status, (await item(model)).submitted_head], ['Review', git('rev-parse', modelBranch)]);

  // The UI is taken although the model is not Done. Its plan is made with the model's work in the working copy,
  // and that work is not called a change of this ticket.
  let run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual([(await item(ui)).status, (await item(ui)).pipeline_step, (await item(ui)).stacked_on], ['In Progress', 1, [model]]);
  const plan = stubCalls().at(-1);
  assert.deepEqual([plan.id, plan.ask, plan.files], [String(ui), true, [`work-${model}.txt`]]);
  assert.match(plan.prompt, new RegExp(`# Work this ticket is built on\\n[^#]*\\n- ticket #${model}, branch \`${modelBranch}\`\\nThat work has been merged into this ticket's branch`));
  assert.ok(plan.prompt.includes('(no code has been changed for this ticket yet)'), plan.prompt);
  assert.equal(git('branch', '--list', `botthebuilder/${ui}*`), '', 'a step that writes no code pushes nothing');

  // The code step: the model's work is merged into the new branch, and the UI's own commit goes on top.
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  const done = await item(ui);
  assert.equal(done.status, 'Review');
  assert.equal(
    done.comments.at(-2).body,
    `**Step 2/2 · Write the code**\n\nThe work of ticket #${model} (\`${modelBranch}\`) holds 1 commit(s) that this ticket's branch did not have yet and was merged into \`${uiBranch}\` first.\n\n` +
      `Committed to \`${uiBranch}\`:\n- stub: work on ticket ${ui}\n\nFiles changed in this step:\n- work-${ui}.txt`,
  );
  const summary = done.comments.at(-1).body;
  assert.ok(summary.includes(`Built on the work of #${model}, which is in Review and not on \`main\` yet.`), summary);
  assert.ok(summary.includes(`Commits on the branch:\n- stub: work on ticket ${ui}\n\nFiles changed on the branch:\n- work-${ui}.txt\n`), summary);
  assert.ok(!summary.includes(`work-${model}.txt`) && !summary.includes(`ticket ${model}\n`), 'the model\'s commit and file are not listed as this ticket\'s');
  assert.equal(git('show', `${uiBranch}:work-${model}.txt`), 'a round of work', 'the branch holds the model\'s work');
  const firstHead = git('rev-parse', uiBranch);
  assert.deepEqual([done.submitted_head, git('rev-parse', 'main')], [firstHead, mainHead]);

  // A first code step that commits nothing has failed, also when the work it is built on was merged in: that is not the ticket's.
  const empty = await itemIn('To Do', { title: 'Nothing done', blocked_by: [model] });
  const [planned, coded] = await twice({ STUB_MODE: 'noop' });
  assert.deepEqual([planned.code, coded.code], [0, 1], coded.stdout);
  assert.match((await item(empty)).comments.at(-1).body, /Aider finished without committing any change\./);
  await human('POST', `/api/items/${empty}/move`, { status: 'Backlog' });

  // The model is rejected. The UI goes back and waits; when the model has been reworked, the UI is taken again at
  // its code step, and what the model gained is merged into its branch first.
  await human('POST', `/api/items/${model}/move`, { status: 'To Do', comment: 'One more line.' });
  assert.deepEqual([(await item(ui)).status, (await item(ui)).resume_step, (await item(ui)).blockers_open], ['To Do', 1, [model]]);
  for (const again of await twice()) assert.equal(again.code, 0, again.stdout);
  assert.equal((await item(model)).status, 'Review');
  run = await runHarness();
  assert.equal(run.code, 0, run.stdout);
  const reworked = await item(ui);
  assert.equal(reworked.status, 'Review');
  assert.match(reworked.comments.at(-2).body, new RegExp(`^\\*\\*Step 2/2 · Write the code\\*\\*\\n\\nThe work of ticket #${model} \\(\`${modelBranch}\`\\) holds 1 commit\\(s\\) that this ticket's branch did not have yet and was merged into \`${uiBranch}\` first\\.\\n\\nCommitted to `));
  assert.equal(git('show', `${uiBranch}:work-${model}.txt`), 'a round of work\na round of work');
  const code = stubCalls().at(-1);
  assert.deepEqual([code.id, code.ask], [String(ui), false]);
  assert.match(code.prompt, /Comments by "BotTheBuilder" are the board's own/);
  assert.ok(code.prompt.includes(`work-${ui}.txt`) && !code.prompt.includes(`work-${model}.txt`), 'what was changed for this ticket so far: its own file, not the model\'s');

  // What the human is shown of it: the launcher's diff of the same repository, told what the ticket is built on.
  const diff = (extra) => spawnSync('sh', ['-euc', DIFF_SCRIPT], { env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', REPO_DIR: repo, TICKET_ID: String(ui), WORK_BASE: '', BUILT_ON: String(model), ...extra }, encoding: 'utf8' }).stdout.split('\nPATCH:\n')[0].split('\n').slice(1);
  assert.deepEqual(diff({}), [`2\t0\twork-${ui}.txt`], 'all of its own work, none of the model\'s');
  assert.deepEqual(diff({ SINCE: firstHead }), ['NOTE: since', `1\t0\twork-${ui}.txt`], 'since it was first handed over: its second round, not what it took in from the model');
});
