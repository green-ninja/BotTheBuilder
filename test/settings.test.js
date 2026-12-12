// What the human sets: the harness settings, projects and their own settings, the local LLM server, long tickets.
import { pipelineShape } from '../public/pipeline.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestNote } from '../public/digest.js';
import { detectLlm, harnessEnv, imageEnv, llmEnv } from '../server.js';
import { ROOT, TOKEN, GOOD_REVIEW, start, fakeLauncher, runFinished, pageScript } from './helpers.js';

/** A tiny HTTP server that answers GET requests from a { path: body | status } table. */
async function fakeLlmServer(t, routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const answer = routes[req.url];
    if (answer === undefined || typeof answer === 'number') return res.writeHead(answer ?? 404, { 'Content-Type': 'application/json' }).end('{"error":{"message":"File Not Found"}}');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(typeof answer === 'string' ? answer : JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('harness settings are edited in the board, keys are write-only, and they reach the launcher', async (t) => {
  const launcher = fakeLauncher();
  launcher.defaultRepo = null; // nothing pinned in .env
  let clock = 0;
  const { human, agent, itemIn, harness, db } = await start(t, { launcher, now: () => clock });
  const orphan = await itemIn('To Do'); // created before any project exists for it: it belongs to none

  // A ticket without a project has no folder to be worked on in: not ready, and nothing is started.
  clock += 60_000;
  let view = await harness.tick();
  assert.deepEqual([view.state, view.project], ['needs_config', '']);
  assert.match(view.detail, /do not belong to a project/);
  assert.deepEqual(launcher.starts, []);
  const early = await human('POST', '/api/harness/start');
  assert.equal(early.status, 409);
  assert.match(early.data.error, /do not belong to a project/);

  const initial = await human('GET', '/api/harness/config');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data, {
    repo: '',
    llm_url: '',
    llm_model: '',
    llm: null,
    model: '',
    tool: 'aider',
    base_branch: '',
    read_files: 'docs/CONVENTIONS.md',
    aider_args: '',
    timeout_minutes: 60,
    max_parallel: 1,
    max_parallel_limit: 1,
    budget_ticket_usd: 0,
    budget_ticket_tokens: 0,
    budget_day_usd: 0,
    budget_day_tokens: 0,
    delivery: 'merge',
    github_token_set: false,
    pr_ci_reject: false,
    dep_cache: false,
    history_chars: 30000,
    diff_chars: 20000,
    diff_parts: 8,
    require_ready: false,
    build_on_review: false,
    retry_limit: 2,
    notify_url_set: false,
    notify_events: ['question', 'review', 'hold', 'stopped'],
    merge_on_done: true,
    images: 'auto',
    variables: [],
    repos: ['alpha', 'beta'],
    projects_dir: '/Users/me/code',
    default_repo: null,
    env_names: ['OPENAI_API_KEY'],
  });

  const invalid = [
    [{ repo: 'gamma' }, /repo must be the name of a project/],
    [{ repo: '../alpha' }, /repo must be the name of a project/],
    [{ repo: '/etc' }, /repo must be the name of a project/],
    [{ model: 'two words' }, /model/],
    [{ model: 'a\nb' }, /model/],
    [{ base_branch: 'feature branch' }, /base_branch/],
    [{ aider_args: 'x\ny' }, /aider_args/],
    [{ timeout_minutes: 0 }, /timeout_minutes/],
    [{ timeout_minutes: 1.5 }, /timeout_minutes/],
    [{ timeout_minutes: '60' }, /timeout_minutes/],
    [{ variables: ['ANTHROPIC_API_KEY'] }, /variables must be an object/],
    [{ images: 'sometimes' }, /images must be "auto", "on" or "off"/],
    [{ images: true }, /images must be/],
    [{ variables: { PATH: '/evil' } }, /not an allowed variable name/],
    [{ variables: { HARNESS_AIDER_CMD: 'sh' } }, /not an allowed variable name/],
    [{ variables: { HARNESS_REPO: '/' } }, /not an allowed variable name/],
    [{ variables: { anthropic_api_key: 'x' } }, /not an allowed variable name/],
    [{ variables: { ANTHROPIC_API_KEY: '' } }, /needs a value/],
    [{ variables: { ANTHROPIC_API_KEY: 'a\nb' } }, /single line/],
  ];
  for (const [body, message] of invalid) {
    const res = await human('PATCH', '/api/harness/config', body);
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.match(res.data.error, message);
  }
  assert.equal(db.getSetting('harness_config'), undefined, 'rejected changes store nothing');

  const SECRET = 'sk-ant-very-secret-value';
  const saved = await human('PATCH', '/api/harness/config', {
    repo: 'alpha',
    model: ' openrouter/anthropic/claude-sonnet-4 ',
    base_branch: 'develop',
    aider_args: '--test-cmd "npm test" --auto-test',
    timeout_minutes: 45,
    variables: { ANTHROPIC_API_KEY: SECRET, OPENAI_API_BASE: 'http://llm.local/v1', AIDER_EDIT_FORMAT: 'diff' },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.data.repo, saved.data.model, saved.data.timeout_minutes], ['alpha', 'openrouter/anthropic/claude-sonnet-4', 45]);
  assert.deepEqual(saved.data.variables, [
    { name: 'AIDER_EDIT_FORMAT', secret: false, value: 'diff' },
    { name: 'ANTHROPIC_API_KEY', secret: true, value: null },
    { name: 'OPENAI_API_BASE', secret: false, value: 'http://llm.local/v1' },
  ]);

  // The key can be replaced or removed but is never given out again, on any endpoint.
  for (const [method, path] of [['GET', '/api/harness/config'], ['GET', '/api/harness'], ['GET', '/api/items'], ['GET', '/api/harness/logs']]) {
    assert.ok(!JSON.stringify((await human(method, path)).data).includes(SECRET), `${path} does not contain the key`);
  }
  assert.equal((await agent('GET', '/harness/config')).status, 404, 'the agent API has no settings route');

  // A partial change leaves the rest alone.
  const partial = await human('PATCH', '/api/harness/config', { read_files: 'docs/CONVENTIONS.md,README.md' });
  assert.deepEqual([partial.data.repo, partial.data.model, partial.data.read_files, partial.data.variables.length], ['alpha', 'openrouter/anthropic/claude-sonnet-4', 'docs/CONVENTIONS.md,README.md', 3]);

  // Once the ticket has a project it starts by itself: in that project's folder, with the settings.
  assert.equal((await human('PATCH', `/api/items/${orphan}`, { project: 'alpha' })).data.project, 'alpha');
  clock += 60_000;
  view = await harness.tick();
  assert.deepEqual([view.state, view.project], ['running', 'alpha']);
  assert.deepEqual(launcher.starts, [
    {
      agentToken: TOKEN,
      repo: 'alpha',
      env: {
        AIDER_EDIT_FORMAT: 'diff',
        ANTHROPIC_API_KEY: SECRET,
        OPENAI_API_BASE: 'http://llm.local/v1',
        AIDER_MODEL: 'openrouter/anthropic/claude-sonnet-4',
        HARNESS_BASE_BRANCH: 'develop',
        HARNESS_READ: 'docs/CONVENTIONS.md,README.md',
        HARNESS_AIDER_ARGS: '--test-cmd "npm test" --auto-test',
        HARNESS_TIMEOUT_MINUTES: '45',
        HARNESS_HISTORY_CHARS: '30000', // the settings for long tickets, as they are unless changed
        HARNESS_DIFF_CHARS: '20000',
        HARNESS_DIFF_PARTS: '8',
        HARNESS_IMAGES: '1', // a hosted model: Aider knows whether it can be shown images
        HARNESS_TICKET: String(orphan), // the container is told which ticket it is for
      },
      slot: 0, // the first harness container; there are more only when several tickets are worked on at a time
    },
  ]);

  // Removing a variable.
  const removed = await human('PATCH', '/api/harness/config', { variables: { ANTHROPIC_API_KEY: null, AIDER_EDIT_FORMAT: 'whole' } });
  assert.deepEqual(removed.data.variables.map((variable) => [variable.name, variable.value]), [['AIDER_EDIT_FORMAT', 'whole'], ['OPENAI_API_BASE', 'http://llm.local/v1']]);
  assert.ok(!db.getSetting('harness_config').includes(SECRET), 'a removed key is gone from the database');

  // If the launcher refuses a start (say the project's folder was deleted), that is shown and not retried...
  await runFinished({ human, itemIn }, launcher);
  launcher.refuse = '"alpha" is not a git repository directly inside the projects folder.';
  clock += 60_000;
  view = await harness.tick();
  assert.deepEqual([view.state, view.detail], ['needs_config', launcher.refuse]);
  for (let i = 0; i < 3; i++) {
    clock += 60_000;
    await harness.tick();
  }
  assert.equal(launcher.starts.length, 1);
  assert.equal((await human('POST', '/api/harness/start')).status, 409);
  // ...until the settings are changed. Looking at another project does not move the waiting ticket: it is still done in its own.
  launcher.refuse = null;
  await human('PATCH', '/api/harness/config', { repo: 'beta' });
  clock += 60_000;
  view = await harness.tick();
  assert.deepEqual([view.state, view.project, launcher.starts.at(-1).repo], ['running', 'beta', 'alpha']);

  // A ticket without a project is worked on in the repository pinned in .env, if there is one.
  launcher.defaultRepo = '/host/pinned-repo';
  await human('PATCH', '/api/harness/config', { repo: '' });
  await runFinished({ human, itemIn }, launcher);
  clock += 60_000;
  view = await harness.tick();
  assert.deepEqual([view.state, launcher.starts.at(-1).repo], ['running', undefined]);

  // A new project can be created from the board. Creating it makes it the current one.
  for (const name of ['', '   ', '../x', 'a/b', '.hidden', 'with space', 'x'.repeat(65), 42]) {
    assert.equal((await human('POST', '/api/harness/repos', { name })).status, 422, JSON.stringify(name));
  }
  assert.equal((await human('POST', '/api/harness/repos', {})).status, 422);
  const made = await human('POST', '/api/harness/repos', { name: ' fresh-project ' });
  assert.equal(made.status, 201);
  assert.deepEqual([made.data.repos, made.data.repo], [['alpha', 'beta', 'fresh-project'], 'fresh-project'], 'listed and current');
  assert.equal((await human('GET', '/api/harness')).data.project, 'fresh-project', 'and saved, not just shown');
  assert.ok(launcher.calls.includes('create fresh-project'));
  const duplicate = await human('POST', '/api/harness/repos', { name: 'alpha' });
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.data.error, /already exists/);
  assert.equal((await agent('POST', '/harness/repos', { name: 'by-agent' })).status, 404, 'the agent API has no such route');

  launcher.fail = true;
  assert.equal((await human('GET', '/api/harness/config')).status, 502);
  assert.equal((await human('PATCH', '/api/harness/config', { model: 'x' })).status, 502);
  assert.equal((await human('POST', '/api/harness/repos', { name: 'nope' })).status, 502);
});

test('tickets belong to a project: the board shows one project, the harness works each ticket in its own', async (t) => {
  const launcher = fakeLauncher();
  launcher.defaultRepo = null;
  let clock = 0;
  const { human, agent, harness } = await start(t, { launcher, now: () => clock });
  const create = async (body) => (await human('POST', '/api/items', body)).data;
  const titles = async (query) => (await human('GET', `/api/items${query}`)).data.map((item) => item.title);

  // New tickets go into the project that is current when they are created.
  await human('PATCH', '/api/harness/config', { repo: 'alpha' });
  const a1 = await create({ title: 'A1', priority: 5 });
  const a2 = await create({ title: 'A2' });
  await human('PATCH', '/api/harness/config', { repo: 'beta' });
  const b1 = await create({ title: 'B1', priority: 1 });
  assert.deepEqual([a1.project, a2.project, b1.project], ['alpha', 'alpha', 'beta']);
  // A project can also be named explicitly; it has to exist.
  assert.equal((await create({ title: 'A3', project: 'alpha' })).project, 'alpha');
  for (const project of ['nope', '../alpha', 42, ['alpha']]) {
    assert.equal((await human('POST', '/api/items', { title: 'x', project })).status, 422, JSON.stringify(project));
  }

  // The board asks for one project and gets only that project's tickets.
  assert.deepEqual(await titles('?project=alpha'), ['A1', 'A2', 'A3']);
  assert.deepEqual(await titles('?project=beta'), ['B1']);
  assert.deepEqual(await titles('?project='), [], 'the tickets without a project: none here');
  assert.deepEqual((await titles('')).sort(), ['A1', 'A2', 'A3', 'B1'], 'without the parameter: all of them');
  assert.deepEqual(await titles('?project=alpha&status=Done'), []);

  // Each project has its own order within a column.
  assert.deepEqual([a1.position, a2.position, b1.position], [0, 1, 0]);
  await human('POST', `/api/items/${a2.id}/reorder`, { position: 0 });
  assert.deepEqual((await human('GET', '/api/items?project=alpha')).data.map((item) => [item.title, item.position]), [['A2', 0], ['A1', 1], ['A3', 2]]);
  assert.equal((await human('GET', `/api/items/${b1.id}`)).data.position, 0, 'another project is not renumbered');

  // A CSV import lands in the current project, or in the one named.
  const imported = await human('POST', '/api/items/import', { csv: 'title\nB2\nB3\n' });
  assert.deepEqual(imported.data.map((item) => [item.title, item.project]), [['B2', 'beta'], ['B3', 'beta']]);
  assert.equal((await human('POST', '/api/items/import', { csv: 'title\nA4\n', project: 'alpha' })).data[0].project, 'alpha');
  assert.equal((await human('POST', '/api/items/import', { csv: 'title\nX\n', project: 'nope' })).status, 422);

  // The list of projects: the folders, with how many tickets each has, and which one is current.
  const projects = (await human('GET', '/api/projects')).data;
  assert.deepEqual(projects, {
    current: 'beta',
    projects_dir: '/Users/me/code',
    projects: [
      { name: 'alpha', exists: true, tickets: 4, open: 4, suggestions: 0, lessons: 0 },
      { name: 'beta', exists: true, tickets: 3, open: 3, suggestions: 0, lessons: 0 },
    ],
  });
  assert.equal((await agent('GET', '/items')).data.every((item) => typeof item.project === 'string'), true, 'the agent sees each ticket\'s project');

  // A ticket can be moved to another project, where it joins the bottom of its column; not while it is being worked on.
  const moved = await human('PATCH', `/api/items/${b1.id}`, { project: 'alpha' });
  assert.deepEqual([moved.status, moved.data.project, moved.data.position], [200, 'alpha', 4]);
  assert.equal((await human('PATCH', `/api/items/${b1.id}`, { project: 'nope' })).status, 422);
  await human('PATCH', `/api/items/${b1.id}`, { project: 'beta' });
  await human('POST', `/api/items/${b1.id}/move`, { status: 'To Do' });
  await agent('POST', `/items/${b1.id}/claim`, { agent: 'someone' });
  const busy = await human('PATCH', `/api/items/${b1.id}`, { project: 'alpha', title: 'B1 renamed' });
  assert.equal(busy.status, 409);
  assert.match(busy.data.error, /is In Progress in the project "beta"/);
  assert.equal((await human('PATCH', `/api/items/${b1.id}`, { title: 'B1 renamed' })).data.title, 'B1 renamed', 'other edits are fine');
  await human('POST', `/api/items/${b1.id}/move`, { status: 'Backlog' });

  // The harness takes the most urgent To Do ticket of any project, and runs it in that ticket's folder,
  // whichever project the board happens to show.
  await human('POST', `/api/items/${a1.id}/move`, { status: 'To Do' }); // alpha, priority 5
  await human('POST', `/api/items/${b1.id}/move`, { status: 'To Do' }); // beta, priority 1
  await human('PATCH', '/api/harness/config', { repo: 'alpha' });
  clock += 60_000;
  await harness.tick();
  assert.deepEqual([launcher.starts[0].repo, launcher.starts[0].env.HARNESS_TICKET], ['beta', String(b1.id)]);
  await human('POST', `/api/items/${b1.id}/move`, { status: 'Done' });
  launcher.state = { state: 'exited', exit_code: 0 };
  clock += 60_000;
  await harness.tick();
  assert.deepEqual([launcher.starts[1].repo, launcher.starts[1].env.HARNESS_TICKET], ['alpha', String(a1.id)]);

  // A project whose folder has disappeared keeps its tickets, and can still be looked at.
  launcher.available = ['beta'];
  const after = (await human('GET', '/api/projects')).data.projects;
  assert.deepEqual(after.find((project) => project.name === 'alpha'), { name: 'alpha', exists: false, tickets: 4, open: 4, suggestions: 0, lessons: 0 });
  assert.equal((await human('PATCH', '/api/harness/config', { repo: 'alpha' })).data.repo, 'alpha');
  assert.equal((await human('PATCH', '/api/harness/config', { repo: 'never-existed' })).status, 422);
});

test('a ticket whose project folder is gone is left out and reported, and the harness goes on with the others', async (t) => {
  const launcher = fakeLauncher();
  launcher.defaultRepo = null;
  launcher.available = ['alpha', 'beta', 'gamma'];
  // Like the real launcher: a repository that is not in the projects folder is refused.
  const accept = launcher.start;
  const strict = async (payload) => {
    if (!launcher.available.includes(payload.repo)) throw Object.assign(new Error(`"${payload.repo}" is not a git repository directly inside the projects folder.`), { refused: true });
    return accept(payload);
  };
  launcher.start = strict;
  const told = [];
  let clock = 1_000_000;
  const { human, agent, harness, db } = await start(t, { launcher, now: () => clock, notifier: async (url, payload) => told.push(payload.message) });
  await human('PATCH', '/api/harness/config', { notify_url: 'http://127.0.0.1:9/hook' });
  const ticket = async (project, priority) => {
    const { id } = (await human('POST', '/api/items', { title: `In ${project}`, project, priority })).data;
    await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
    return id;
  };
  const next = () => {
    clock += 60_000;
    return harness.tick();
  };
  const started = () => launcher.starts.map((payload) => [payload.repo, Number(payload.env.HARNESS_TICKET)]);
  /** Plays the container that is running: it does the first step of its ticket and ends. */
  const finish = async (id, { done = true } = {}) => {
    if (db.getItem(id).status === 'To Do') await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
    if (done) await human('POST', `/api/items/${id}/move`, { status: 'Done' });
    else await agent('POST', `/items/${id}/step`, { step: db.getItem(id).pipeline_step, output: 'Done.' });
    launcher.state = { state: 'exited', exit_code: 0 };
  };

  // The most urgent ticket is of a project whose folder has been deleted since.
  const gone = await ticket('gamma', 1);
  const first = await ticket('alpha', 2);
  const second = await ticket('beta', 3);
  launcher.available = ['alpha', 'beta'];

  let view = await next();
  assert.deepEqual(started(), [['alpha', first]], 'it is passed over, and the next one is taken');
  assert.deepEqual([view.state, view.detail ?? null, view.todo], ['running', null, 2], 'nothing is held up, and it is not counted among those that can be taken');
  assert.deepEqual(view.no_folder, [{ id: gone, title: 'In gamma', project: 'gamma', reason: 'Its project "gamma" has no folder in the projects folder (any more). Put the folder back, or open the ticket and choose another project.' }]);
  await finish(first);
  view = await next();
  assert.deepEqual(started(), [['alpha', first], ['beta', second]], 'and so on with the others');
  assert.deepEqual(view.no_folder.map((entry) => entry.id), [gone]);
  assert.equal(db.getItem(gone).status, 'To Do', 'the ticket itself stays where it is');

  // When nothing else is left, the status says what is the matter, and so does Start.
  await finish(second);
  view = await next();
  assert.equal(launcher.starts.length, 2);
  assert.deepEqual([view.state, view.detail], ['needs_config', `The tickets in To Do cannot be worked on, because there is no folder for them in the projects folder (any more): #${gone} (project "gamma"). Put the folder back, or open each ticket and choose its project.`]);
  const pressed = await human('POST', '/api/harness/start');
  assert.deepEqual([pressed.status, pressed.data.error], [409, view.detail]);
  assert.equal(launcher.starts.length, 2, 'Start does not try it either');

  // A ticket without a project, where no repository is pinned for those, is in the same position.
  const orphan = (await human('POST', '/api/items', { title: 'Nobody\'s', project: '' })).data.id;
  await human('POST', `/api/items/${orphan}/move`, { status: 'To Do' });
  view = await next();
  assert.deepEqual(view.no_folder.map((entry) => [entry.id, entry.reason]), [[gone, view.no_folder[0].reason], [orphan, 'It belongs to no project, so there is no folder to work on it in. Open it and choose its project.']]);
  assert.match(view.detail, new RegExp(`#${gone} \\(project "gamma"\\), #${orphan} \\(no project\\)\\.`));
  await human('PATCH', `/api/items/${orphan}`, { project: 'beta' });
  view = await next();
  assert.deepEqual(started().at(-1), ['beta', orphan], 'given a project, it is taken');
  await finish(orphan);

  // The folder is back: the ticket is taken like any other.
  launcher.available = ['alpha', 'beta', 'gamma'];
  view = await next();
  assert.deepEqual(started().at(-1), ['gamma', gone]);
  assert.deepEqual(view.no_folder, []);

  // The folder goes while the ticket is part-way through the pipeline: its next step cannot be run. The ticket is
  // put on hold, which says why and frees its place, and the harness goes on.
  const other = await ticket('alpha', 3);
  await finish(gone, { done: false });
  launcher.available = ['alpha', 'beta'];
  told.length = 0;
  view = await next();
  const reason = 'Its project "gamma" has no folder in the projects folder (any more). Put the folder back, then press Resume.';
  assert.deepEqual([db.getItem(gone).status, db.getItem(gone).hold_kind, db.getItem(gone).hold_reason], ['In Progress', 'folder', reason]);
  assert.deepEqual(view.holds, [{ id: gone, title: 'In gamma', project: 'gamma', kind: 'folder', reason }]);
  assert.deepEqual(told, [`Ticket #${gone} is on hold. ${reason}`]);
  assert.deepEqual(started().at(-1), ['alpha', other], 'in the same tick, the next ticket is started in its place');
  // Resumed while the folder is still gone, it is on hold again; resumed when it is back, it goes on.
  await finish(other);
  assert.equal((await human('POST', `/api/items/${gone}/resume`)).status, 200);
  view = await next();
  assert.equal(db.getItem(gone).hold_kind, 'folder');
  assert.equal(launcher.starts.length, 5);
  launcher.available = ['alpha', 'beta', 'gamma'];
  await human('POST', `/api/items/${gone}/resume`);
  view = await next();
  assert.deepEqual([started().at(-1), launcher.starts.length, view.state], [['gamma', gone], 6, 'running']);
  await finish(gone);

  // The folder goes between the look at the folders and the start: the launcher refuses. That is this ticket's
  // trouble alone; the refusal does not stop everything, as a refusal for another reason does.
  const late = await ticket('gamma', 1);
  const fine = await ticket('beta', 2);
  launcher.start = async (payload) => {
    if (payload.repo === 'gamma') launcher.available = ['alpha', 'beta']; // deleted just now
    return strict(payload);
  };
  view = await next();
  assert.deepEqual([view.state, view.detail ?? null, view.no_folder.map((entry) => entry.id)], ['exited', null, [late]], 'no refusal is shown, and the ticket is reported');
  view = await next();
  assert.deepEqual([started().at(-1), view.state], [['beta', fine], 'running'], 'the others go on by themselves');
  await finish(fine);

  // No folder at all means the projects folder itself is missing (not mounted). That is not one ticket's trouble:
  // no ticket is ruled out or put on hold for it, and the launcher's refusal is shown, as before.
  launcher.start = strict;
  launcher.available = [];
  view = await next();
  assert.deepEqual([view.state, view.detail, view.no_folder], ['needs_config', '"gamma" is not a git repository directly inside the projects folder.', []]);
  assert.equal(db.getItem(late).status, 'To Do');
});

test('a project can have its own base branch, context files, Aider arguments and pipeline', async (t) => {
  const launcher = fakeLauncher();
  launcher.defaultRepo = null;
  let clock = 0;
  const { human, agent, harness } = await start(t, { launcher, now: () => clock });
  await human('PATCH', '/api/harness/config', { repo: 'alpha', base_branch: 'develop', read_files: 'docs/CONVENTIONS.md', aider_args: '--auto-lint' });
  const sharedSteps = [{ name: 'Plan', kind: 'analyse', prompt: 'Plan it.' }, { name: 'Build', kind: 'code', prompt: 'Build it.' }];
  await human('PUT', '/api/harness/pipeline', { steps: sharedSteps, max_returns: 2 });
  const shared = { base_branch: 'develop', read_files: 'docs/CONVENTIONS.md', aider_args: '--auto-lint', delivery: 'merge', pipeline: { steps: sharedSteps, max_returns: 2, questions: true, general_prompt: '', is_default: false } };

  // Nothing of its own yet: everything is as shared.
  const initial = await human('GET', '/api/projects/alpha/settings');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data, { project: 'alpha', base_branch: null, read_files: null, aider_args: null, delivery: null, pipeline: null, shared });
  for (const name of ['nope', '..', 'a%2Fb']) assert.equal((await human('GET', `/api/projects/${name}/settings`)).status, 404, name);
  assert.equal((await human('PATCH', '/api/projects/nope/settings', { base_branch: 'x' })).status, 404);
  assert.equal((await agent('GET', '/projects/alpha/settings')).status, 404, 'the agent API has no such route');

  const ownSteps = [{ name: 'Just do it', kind: 'code', prompt: 'Implement the ticket.' }, { name: 'Unit tests', kind: 'test', command: 'python3 -m unittest' }];
  for (const [body, message] of [
    [{ base_branch: 'a b' }, /base_branch contains characters/],
    [{ base_branch: 5 }, /base_branch must be a single line/],
    [{ read_files: 'a\nb' }, /read_files must be a single line/],
    [{ aider_args: 'x'.repeat(2001) }, /aider_args must be a single line/],
    [{ pipeline: 'own' }, /pipeline must be an object/],
    [{ pipeline: { steps: [] } }, /list of 1 to 12 steps/],
    [{ pipeline: { steps: ownSteps, max_returns: 99 } }, /max_returns/],
    [{ pipeline: { steps: ownSteps, questions: 'yes' } }, /questions must be true/],
    [{ base_branch: 'main', pipeline: { steps: [{ name: 'x', kind: 'nope', prompt: 'p' }] } }, /step 1: kind must be/],
  ]) {
    const res = await human('PATCH', '/api/projects/alpha/settings', body);
    assert.equal(res.status, 422, JSON.stringify(body).slice(0, 60));
    assert.match(res.data.error, message);
  }
  assert.deepEqual((await human('GET', '/api/projects/alpha/settings')).data.base_branch, null, 'a rejected change stores nothing, not even its valid part');

  const saved = await human('PATCH', '/api/projects/alpha/settings', { base_branch: 'main', aider_args: ' --test-cmd "make test" ', pipeline: { steps: ownSteps } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data, { project: 'alpha', base_branch: 'main', read_files: null, aider_args: '--test-cmd "make test"', delivery: null, pipeline: { steps: ownSteps, max_returns: 3, questions: true, general_prompt: '' }, shared });
  assert.deepEqual((await human('GET', '/api/projects/beta/settings')).data.pipeline, null, 'another project is not affected');
  assert.deepEqual((await human('GET', '/api/harness/pipeline')).data.steps, sharedSteps, 'nor is the shared pipeline');

  // Each ticket goes through the pipeline of its own project.
  const a = (await human('POST', '/api/items', { title: 'In alpha', project: 'alpha' })).data.id;
  const b = (await human('POST', '/api/items', { title: 'In beta', project: 'beta', priority: 9 })).data.id;
  assert.deepEqual((await agent('GET', '/pipeline?project=alpha')).data, { steps: ownSteps, max_returns: 3, questions: true, general_prompt: '', shape: pipelineShape(ownSteps), lessons: [] });
  assert.deepEqual((await agent('GET', '/pipeline?project=beta')).data, { steps: sharedSteps, max_returns: 2, questions: true, general_prompt: '', shape: pipelineShape(sharedSteps), lessons: [] });
  assert.deepEqual((await agent('GET', '/pipeline')).data.steps, sharedSteps);
  assert.deepEqual((await agent('GET', '/pipeline?project=never-heard-of')).data.steps, sharedSteps);
  assert.deepEqual((await human('GET', '/api/harness')).data.pipeline.map((step) => step.name), ['Just do it', 'Unit tests'], 'the board shows the steps of the project on screen');
  await human('PATCH', '/api/harness/config', { repo: 'beta' });
  assert.deepEqual((await human('GET', '/api/harness')).data.pipeline.map((step) => step.name), ['Plan', 'Build']);

  // The harness is started with the settings of the ticket's project...
  await human('POST', `/api/items/${a}/move`, { status: 'To Do' });
  await human('POST', `/api/items/${b}/move`, { status: 'To Do' });
  clock += 60_000;
  await harness.tick();
  assert.deepEqual([launcher.starts[0].repo, launcher.starts[0].env.HARNESS_TICKET], ['alpha', String(a)]);
  assert.deepEqual(
    [launcher.starts[0].env.HARNESS_BASE_BRANCH, launcher.starts[0].env.HARNESS_READ, launcher.starts[0].env.HARNESS_AIDER_ARGS],
    ['main', 'docs/CONVENTIONS.md', '--test-cmd "make test"'],
    'own base branch and arguments, shared context files',
  );
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });
  let view = await harness.tick();
  assert.deepEqual([view.working.steps, view.working.step_name], [2, 'Just do it'], 'and its progress is counted in its own steps');
  const first = await agent('POST', `/items/${a}/step`, { step: 0, output: 'done' });
  assert.equal(first.data.comments.at(-1).body, '**Step 1/2 · Just do it**\n\ndone');
  const second = await agent('POST', `/items/${a}/step`, { step: 1, output: 'passed' });
  assert.equal(second.data.pipeline_done, true);
  await agent('POST', `/items/${a}/review`, GOOD_REVIEW);
  // ...and a ticket of a project without its own settings with the shared ones.
  launcher.state = { state: 'exited', exit_code: 0 };
  clock += 60_000;
  await harness.tick();
  assert.deepEqual([launcher.starts[1].repo, launcher.starts[1].env.HARNESS_BASE_BRANCH, launcher.starts[1].env.HARNESS_AIDER_ARGS], ['beta', 'develop', '--auto-lint']);

  // Delivery and the diff use the project's base branch too.
  await human('POST', `/api/items/${a}/move`, { status: 'Done' });
  assert.deepEqual(launcher.merges.at(-1), { repo: 'alpha', ticket: a, base: 'main' });
  await human('GET', `/api/items/${b}/changes`);
  assert.deepEqual(launcher.diffs.at(-1), { repo: 'beta', ticket: b, base: 'develop' });

  // A project's own pipeline has its own general instructions; the shared ones do not leak into it, nor the other way.
  await human('PUT', '/api/harness/pipeline', { steps: sharedSteps, max_returns: 2, general_prompt: 'Shared rules.' });
  assert.equal((await agent('GET', '/pipeline?project=alpha')).data.general_prompt, '');
  await human('PATCH', '/api/projects/alpha/settings', { pipeline: { steps: ownSteps, general_prompt: ' Rules for alpha only. ' } });
  assert.deepEqual([(await agent('GET', '/pipeline?project=alpha')).data.general_prompt, (await agent('GET', '/pipeline?project=beta')).data.general_prompt], ['Rules for alpha only.', 'Shared rules.']);
  assert.equal((await human('PATCH', '/api/projects/alpha/settings', { pipeline: { steps: ownSteps, general_prompt: 7 } })).status, 422);

  // null gives a setting back to the shared value; with nothing left, nothing is stored for the project.
  const reset = await human('PATCH', '/api/projects/alpha/settings', { base_branch: null, aider_args: null, pipeline: null });
  assert.deepEqual([reset.data.base_branch, reset.data.aider_args, reset.data.pipeline], [null, null, null]);
  assert.deepEqual((await agent('GET', '/pipeline?project=alpha')).data.steps, sharedSteps);
  // An empty string is a value of its own: "the branch that is checked out", whatever the shared setting says.
  assert.equal((await human('PATCH', '/api/projects/alpha/settings', { base_branch: '' })).data.base_branch, '');
  await human('POST', `/api/items/${a}/merge`);
  assert.equal(launcher.merges.at(-1).base, '');
});

test('a local LLM server is recognised by what it answers', async (t) => {
  // llama.cpp's llama-server: OpenAI-compatible, no Ollama routes.
  const llamaCpp = await fakeLlmServer(t, {
    '/v1/models': { object: 'list', data: [{ id: 'ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL', object: 'model', owned_by: 'llamacpp', status: { value: 'unloaded' } }, { id: 'second-model' }] },
  });
  assert.deepEqual(await detectLlm(llamaCpp.url), { ok: true, kind: 'openai', models: ['ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL', 'second-model'], vision: [], error: null });
  for (const form of [`${llamaCpp.url}/`, `${llamaCpp.url}/v1`, `${llamaCpp.url}/v1/`]) {
    assert.equal((await detectLlm(form)).ok, true, `also accepts ${form.replace(llamaCpp.url, '<address>')}`);
  }
  assert.ok(llamaCpp.seen.every((path) => ['/api/tags', '/v1/models', '/props'].includes(path)), 'only the model list and the server properties are ever requested');

  // Ollama: recognised by its own route, even though it also speaks the OpenAI dialect.
  const ollama = await fakeLlmServer(t, { '/api/tags': { models: [{ name: 'qwen2.5-coder:14b' }, { name: 'llama3.2:latest' }] }, '/v1/models': { data: [{ id: 'qwen2.5-coder:14b' }] } });
  assert.deepEqual(await detectLlm(ollama.url), { ok: true, kind: 'ollama', models: ['qwen2.5-coder:14b', 'llama3.2:latest'], vision: [], error: null });

  // Which models accept images. A server with several models says so per model...
  const router = await fakeLlmServer(t, {
    '/v1/models': { data: [{ id: 'sees', architecture: { input_modalities: ['text', 'image', 'video'] } }, { id: 'reads-only', architecture: { input_modalities: ['text'] } }, { id: 'says-nothing' }] },
    '/props': { modalities: { vision: true } },
  });
  assert.deepEqual((await detectLlm(router.url)).vision, ['sees'], 'and then the general properties are not consulted');
  // ...llama.cpp serving a single model says so in its properties...
  const single = await fakeLlmServer(t, { '/v1/models': { data: [{ id: 'one-model' }] }, '/props': { modalities: { vision: true, audio: false } } });
  assert.deepEqual((await detectLlm(single.url)).vision, ['one-model']);
  const blind = await fakeLlmServer(t, { '/v1/models': { data: [{ id: 'one-model' }] }, '/props': { modalities: { vision: false } } });
  assert.deepEqual((await detectLlm(blind.url)).vision, []);
  // ...and Ollama lists it among a model's capabilities.
  const ollamaSees = await fakeLlmServer(t, { '/api/tags': { models: [{ name: 'llava:latest' }] }, '/api/show': { capabilities: ['completion', 'vision'] } });
  assert.deepEqual((await detectLlm(ollamaSees.url)).vision, ['llava:latest']);

  // What that means for the harness: images are given to a hosted model (Aider knows what it can see), to a
  // local model that can see, and to any local model if the human insists; never if the human says no.
  const hosted = null;
  const seeing = { model: 'm', vision: true };
  const notSeeing = { model: 'm', vision: false };
  assert.deepEqual([imageEnv('auto', hosted), imageEnv('on', hosted), imageEnv('off', hosted)], [{ HARNESS_IMAGES: '1' }, { HARNESS_IMAGES: '1' }, {}]);
  assert.deepEqual([imageEnv('auto', seeing), imageEnv('auto', notSeeing)], [{ HARNESS_IMAGES: '1', HARNESS_VISION: '1' }, {}]);
  assert.deepEqual([imageEnv('on', notSeeing), imageEnv('off', seeing)], [{ HARNESS_IMAGES: '1', HARNESS_VISION: '1' }, {}]);

  // Things that are not a usable LLM server.
  const web = await fakeLlmServer(t, {});
  assert.deepEqual(await detectLlm(web.url), { ok: false, kind: null, models: [], vision: [], error: 'HTTP 404' });
  const odd = await fakeLlmServer(t, { '/v1/models': { something: 'else' } });
  assert.match((await detectLlm(odd.url)).error, /not a list of models/);
  const html = await fakeLlmServer(t, { '/v1/models': '<html>hello</html>' });
  assert.equal((await detectLlm(html.url)).ok, false);
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const closedUrl = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));
  assert.deepEqual(await detectLlm(closedUrl), { ok: false, kind: null, models: [], vision: [], error: 'ECONNREFUSED' }, 'nothing listening');
  const empty = await fakeLlmServer(t, { '/v1/models': { data: [] } });
  assert.deepEqual(await detectLlm(empty.url), { ok: true, kind: 'openai', models: [], vision: [], error: null });
  // Model names that could not safely go into an environment variable are dropped.
  const hostile = await fakeLlmServer(t, { '/v1/models': { data: [{ id: 'good' }, { id: 'two\nlines' }, { id: '' }, { id: 7 }, { id: 'x'.repeat(301) }, null] } });
  assert.deepEqual((await detectLlm(hostile.url)).models, ['good']);

  // What Aider is told for each kind.
  assert.deepEqual(llmEnv({ kind: 'openai', model: 'org/model:Q4' }, 'http://host.docker.internal:9931/'), { OPENAI_API_BASE: 'http://host.docker.internal:9931/v1', OPENAI_API_KEY: 'local', AIDER_MODEL: 'openai/org/model:Q4', HARNESS_MODEL_PREFIX: 'openai/', HARNESS_SERVER_SAMPLING: '1' });
  assert.deepEqual(llmEnv({ kind: 'openai', model: 'm' }, 'http://h:1/v1', { OPENAI_API_KEY: 'real-key' }).OPENAI_API_KEY, 'real-key', 'a stored key is used if the server wants one');
  assert.deepEqual(llmEnv({ kind: 'ollama', model: 'qwen2.5-coder:14b' }, 'http://host.docker.internal:11434'), { OLLAMA_API_BASE: 'http://host.docker.internal:11434', AIDER_MODEL: 'ollama_chat/qwen2.5-coder:14b', HARNESS_MODEL_PREFIX: 'ollama_chat/', HARNESS_SERVER_SAMPLING: '1' });
  assert.deepEqual(llmEnv(null, ''), {});
  assert.deepEqual(llmEnv({ kind: 'openai', model: null }, 'http://h:1'), {}, 'nothing is set while no model is usable');
});

test('the harness uses the detected local LLM and waits while that server is down', async (t) => {
  const launcher = fakeLauncher();
  let clock = 0;
  const probes = [];
  let server = { ok: true, kind: 'openai', models: ['ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL', 'other-model'], error: null };
  const detect = async (url) => {
    probes.push(url);
    return server;
  };
  const { human, itemIn, harness } = await start(t, { launcher, now: () => clock, detect, localhostAlias: 'host.docker.internal' });

  for (const llm_url of ['localhost:9931', 'ftp://localhost:9931', 'http://user:secret@localhost:9931', 'not an address', 'http://a\nb']) {
    assert.equal((await human('PATCH', '/api/harness/config', { llm_url })).status, 422, llm_url);
  }

  // The human types the address as they know it; containers are given the name that works for them.
  const saved = await human('PATCH', '/api/harness/config', { repo: 'alpha', llm_url: ' http://localhost:9931 ', model: 'sonnet' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.llm_url, 'http://localhost:9931');
  assert.deepEqual(saved.data.llm, { url: 'http://localhost:9931', ok: true, kind: 'openai', model: 'ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL', models: ['ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL', 'other-model'], vision: false, error: null });
  assert.equal(probes.at(-1), 'http://host.docker.internal:9931');

  await itemIn('To Do');
  clock += 60_000;
  let view = await harness.tick();
  assert.equal(view.state, 'running');
  assert.equal(view.llm.model, 'ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL');
  const env = launcher.starts[0].env;
  assert.deepEqual([env.AIDER_MODEL, env.OPENAI_API_BASE, env.OPENAI_API_KEY], ['openai/ggml-org/Qwen3.8-Flash-Next-GGUF:IQ4_NL', 'http://host.docker.internal:9931/v1', 'local'], 'the local model wins over the Model field');
  assert.equal(env.HARNESS_SERVER_SAMPLING, '1', 'and its own sampling settings are to be left alone');

  // A particular model of that server can be chosen; one it does not offer is reported.
  await runFinished({ human, itemIn }, launcher);
  await human('PATCH', '/api/harness/config', { llm_model: 'other-model' });
  clock += 60_000;
  await harness.tick();
  assert.equal(launcher.starts.at(-1).env.AIDER_MODEL, 'openai/other-model');
  await runFinished({ human, itemIn }, launcher);
  const gone = await human('PATCH', '/api/harness/config', { llm_model: 'deleted-model' });
  assert.match(gone.data.llm.error, /does not offer the model "deleted-model"/);
  clock += 60_000;
  view = await harness.tick();
  assert.deepEqual([view.state, launcher.starts.length], ['needs_config', 2]);
  await human('PATCH', '/api/harness/config', { llm_model: '' });

  // The server goes away: tickets wait, with the reason shown, and nothing is started or failed.
  server = { ok: false, kind: null, models: [], error: 'ECONNREFUSED' };
  for (let i = 0; i < 3; i++) {
    clock += 60_000;
    view = await harness.tick();
  }
  assert.equal(view.state, 'needs_config');
  assert.match(view.detail, /local LLM server at http:\/\/localhost:9931 does not answer \(ECONNREFUSED\)/);
  assert.equal(launcher.starts.length, 2);
  const manual = await human('POST', '/api/harness/start');
  assert.equal(manual.status, 409);
  assert.match(manual.data.error, /does not answer/);
  assert.equal((await human('GET', '/api/harness')).data.llm.ok, false);

  // It comes back: the harness continues by itself, without anyone pressing anything.
  server = { ok: true, kind: 'ollama', models: ['qwen2.5-coder:14b'], error: null };
  clock += 60_000;
  view = await harness.tick();
  assert.deepEqual([view.state, launcher.starts.length], ['running', 3]);
  const ollamaEnv = launcher.starts.at(-1).env;
  assert.deepEqual([ollamaEnv.AIDER_MODEL, ollamaEnv.OLLAMA_API_BASE, ollamaEnv.OPENAI_API_BASE], ['ollama_chat/qwen2.5-coder:14b', 'http://host.docker.internal:9931', undefined]);

  // Detection is not repeated on every 3-second tick, only when the result is older than 15 seconds or needed.
  launcher.state = { state: 'running', exit_code: null };
  const before = probes.length;
  for (let i = 0; i < 4; i++) {
    clock += 3_000;
    await harness.tick();
  }
  assert.equal(probes.length, before, 'reused within 15 seconds');
  clock += 15_000;
  await harness.tick();
  assert.equal(probes.length, before + 1);

  // Clearing the address goes back to the Model field.
  await runFinished({ human, itemIn }, launcher);
  const cleared = await human('PATCH', '/api/harness/config', { llm_url: '' });
  assert.equal(cleared.data.llm, null);
  clock += 60_000;
  await harness.tick();
  assert.deepEqual([launcher.starts.at(-1).env.AIDER_MODEL, launcher.starts.at(-1).env.OPENAI_API_BASE], ['sonnet', undefined]);
});

test('LLM_URL gives the local LLM address a default until one is saved in the board', async (t) => {
  const launcher = fakeLauncher();
  const probes = [];
  const detect = async (url) => (probes.push(url), { ok: true, kind: 'openai', models: ['m1'], error: null });
  const { human } = await start(t, { launcher, detect, defaultLlmUrl: 'http://localhost:8080' });
  const config = (await human('GET', '/api/harness/config')).data;
  assert.deepEqual([config.llm_url, config.llm.model], ['http://localhost:8080', 'm1']);
  assert.deepEqual(probes, ['http://localhost:8080'], 'without an alias (server not in a container) the address is used as typed');
  assert.equal((await human('PATCH', '/api/harness/config', { llm_url: '' })).data.llm_url, '', 'the human can still switch it off');
});

test('the settings for long tickets are validated and reach the harness; the ticket dialog says what the model is given', async (t) => {
  const { human } = await start(t, { launcher: fakeLauncher() });
  for (const bad of [{ history_chars: 3999 }, { history_chars: -1 }, { history_chars: 400001 }, { history_chars: '30000' }, { diff_chars: 0 }, { diff_chars: 3999 }, { diff_chars: 1.5e4 + 0.5 }, { diff_parts: -1 }, { diff_parts: 41 }, { diff_parts: 2.5 }]) {
    const refused = await human('PATCH', '/api/harness/config', bad);
    assert.equal(refused.status, 422, JSON.stringify(bad));
    assert.match(refused.data.error, new RegExp(`^${Object.keys(bad)[0]} must be `));
  }
  const saved = await human('PATCH', '/api/harness/config', { history_chars: 0, diff_chars: 8000, diff_parts: 0 });
  assert.deepEqual([saved.status, saved.data.history_chars, saved.data.diff_chars, saved.data.diff_parts], [200, 0, 8000, 0]);
  const env = harnessEnv(saved.data);
  assert.deepEqual([env.HARNESS_HISTORY_CHARS, env.HARNESS_DIFF_CHARS, env.HARNESS_DIFF_PARTS], ['0', '8000', '0']);

  // What the ticket dialog says, and offers.
  const comment = (id, author, length) => ({ id, author, body: 'x'.repeat(length) });
  const plain = { status: 'In Progress', archived_at: null, digest: null, digest_wanted: false, comments: [comment(1, 'human', 100), comment(2, 'aider', 1400)] };
  assert.deepEqual(digestNote(plain), { text: 'The model is given this conversation in full: 2 comments, 1,500 characters.', summary: null, upto: 0, canRequest: true, canDiscard: false, discardLabel: 'Withdraw the request' });
  assert.deepEqual(digestNote({ ...plain, comments: plain.comments.slice(0, 1) }), { text: '', summary: null, upto: 0, canRequest: false, canDiscard: false, discardLabel: 'Withdraw the request' });
  const asked = digestNote({ ...plain, digest_wanted: true });
  assert.deepEqual([asked.text, asked.canRequest, asked.canDiscard], ["You asked for a summary of this conversation. It is written when the ticket's next step starts; until then nothing changes.", false, true]);
  const summed = digestNote({ ...plain, digest: { upto: 2, chars: 300, body: 'SUMMARY' }, comments: [...plain.comments, comment(3, 'aider', 50)] });
  assert.equal(summed.text, 'The model is given a summary in place of the first 2 comments: 300 characters instead of 1,500 characters. What you wrote in them it still gets word for word, and the 1 comment after them in full. You see every comment, as before.');
  assert.deepEqual([summed.summary, summed.upto, summed.canRequest, summed.canDiscard, summed.discardLabel], ['SUMMARY', 2, false, true, 'Discard the summary'], 'one new comment is not worth another summary');
  assert.equal(digestNote({ ...plain, status: 'Done' }).canRequest, false);
  assert.deepEqual([digestNote({ ...plain, archived_at: 'x', digest_wanted: true }).canDiscard, digestNote(null).text], [false, '']);

  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  const script = pageScript();
  for (const name of ['history_chars', 'diff_chars', 'diff_parts']) {
    assert.match(page, new RegExp(`<input name="${name}" type="number" `));
    assert.match(script, new RegExp(`${name}: Number\\(fields\\.${name}\\.value\\)`));
  }
  for (const part of ['digest-box', 'digest-text', 'digest-details', 'digest-summary', 'digest-request', 'digest-discard']) {
    assert.match(page, new RegExp(`id="${part}"`));
    assert.ok(script.includes(`$('#${part}')`), part);
  }
  assert.match(script, /await api\('POST', `\/api\/items\/\$\{state\.open\.id\}\/digest`\)/);
  assert.match(script, /await api\('DELETE', `\/api\/items\/\$\{state\.open\.id\}\/digest`\)/);
});
