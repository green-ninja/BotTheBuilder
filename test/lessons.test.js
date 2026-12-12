// What surrounds the work on a ticket: suggested follow-ups, plans, lessons from rejections, replays, notes on lines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changesText, parsePatch } from '../public/diff.js';
import { notesText, planTickets, withoutTickets } from '../server.js';
import { GOOD_REVIEW, MEDIA, start, fakeLauncher } from './helpers.js';

test('the agent can suggest follow-up tickets; only the human turns one into a ticket', async (t) => {
  const launcher = fakeLauncher();
  const { human, agent } = await start(t, { launcher });
  await human('PATCH', '/api/harness/config', { repo: 'alpha' });
  const id = (await human('POST', '/api/items', { title: 'Add CSV export' })).data.id;
  const suggest = (body, item = id) => agent('POST', `/items/${item}/suggestions`, body);

  assert.equal((await suggest({ title: 'Too early' })).status, 409, 'only while working on the item');
  await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  for (const body of [{}, { title: '' }, { title: '  ' }, { title: 'a\nb' }, { title: 'x'.repeat(201) }, { title: 'ok', description: 5 }, { title: 'ok', description: 'x'.repeat(5001) }, { title: 'ok', agent: 'human' }]) {
    assert.equal((await suggest(body)).status, 422, JSON.stringify(body).slice(0, 50));
  }
  assert.equal((await suggest({ title: 'x' }, 999)).status, 404);
  assert.equal((await human('POST', `/api/agent/items/${id}/suggestions`, { title: 'x' })).status, 401);
  assert.deepEqual((await human('GET', '/api/suggestions')).data, [], 'none of those was stored');

  const first = await suggest({ title: ' The export has no tests ', description: ' reports.js is not covered by any test. ', agent: 'aider' });
  assert.equal(first.status, 201);
  assert.deepEqual([first.data.stored, first.data.suggestion.title, first.data.suggestion.description, first.data.suggestion.author, first.data.suggestion.item_id, first.data.suggestion.project, first.data.suggestion.status], [
    true,
    'The export has no tests',
    'reports.js is not covered by any test.',
    'aider',
    id,
    'alpha',
    'pending',
  ]);
  // The same thing is not stored twice: not as a second suggestion, and not if the project has a ticket of that title.
  for (const title of ['the export has NO tests', 'Add CSV export']) {
    const again = await suggest({ title });
    assert.deepEqual([again.status, again.data.stored], [200, false], title);
    assert.match(again.data.reason, /already has a ticket or a suggestion titled/);
  }
  const second = (await suggest({ title: 'Rename report helpers' })).data.suggestion;
  assert.equal(second.description, '');

  // The human sees them per project, and in the project list.
  assert.deepEqual((await human('GET', '/api/suggestions?project=alpha')).data.map((entry) => entry.title), ['The export has no tests', 'Rename report helpers']);
  assert.deepEqual((await human('GET', '/api/suggestions?project=beta')).data, []);
  assert.equal((await human('GET', '/api/projects')).data.projects.find((project) => project.name === 'alpha').suggestions, 2);
  // Nothing has become a ticket by itself, and the agent cannot make it one.
  assert.equal((await human('GET', '/api/items?project=alpha')).data.length, 1);
  assert.equal((await agent('POST', `/suggestions/${first.data.suggestion.id}/accept`)).status, 404);
  assert.equal((await agent('GET', '/suggestions')).status, 404);

  // Accepting creates a Backlog ticket in the project the suggestion was made for, whatever the board shows now.
  await human('PATCH', '/api/harness/config', { repo: 'beta' });
  const accepted = await human('POST', `/api/suggestions/${first.data.suggestion.id}/accept`);
  assert.equal(accepted.status, 201);
  assert.deepEqual([accepted.data.title, accepted.data.status, accepted.data.project, accepted.data.description], [
    'The export has no tests',
    'Backlog',
    'alpha',
    `reports.js is not covered by any test.\n\n(Suggested by aider while working on #${id}.)`,
  ]);
  assert.equal((await human('POST', `/api/suggestions/${first.data.suggestion.id}/accept`)).status, 404, 'once only');
  // Discarding removes it from the list for good: it is not suggested again either.
  assert.equal((await human('DELETE', `/api/suggestions/${second.id}`)).status, 204);
  assert.equal((await human('DELETE', `/api/suggestions/${second.id}`)).status, 404);
  for (const path of ['/api/suggestions/999/accept', '/api/suggestions/abc/accept']) assert.equal((await human('POST', path)).status, 404, path);
  assert.deepEqual((await human('GET', '/api/suggestions')).data, []);
  assert.deepEqual([(await suggest({ title: 'Rename report helpers' })).data.stored, (await suggest({ title: 'The export has no tests' })).data.stored], [false, false]);

  // At most five undecided suggestions per ticket; a decision makes room again.
  const stored = [];
  for (let n = 1; n <= 5; n++) stored.push((await suggest({ title: `Idea ${n}` })).data.suggestion.id);
  const sixth = await suggest({ title: 'Idea 6' });
  assert.equal(sixth.status, 409);
  assert.match(sixth.data.error, /already has 5 suggestions waiting/);
  await human('DELETE', `/api/suggestions/${stored[0]}`);
  assert.equal((await suggest({ title: 'Idea 6' })).status, 201);
  // Deleting the ticket the ideas came from does not delete them.
  await human('DELETE', `/api/items/${id}`);
  const orphans = (await human('GET', '/api/suggestions?project=alpha')).data;
  assert.deepEqual([orphans.length, orphans[0].item_id], [5, null]);
  assert.match((await human('POST', `/api/suggestions/${orphans[0].id}/accept`)).data.description, /^\(Suggested by aider\.\)$/);
});

test('a goal is broken down into proposed tickets by an agent; the human turns the proposal into Backlog items', async (t) => {
  // The proposal an agent hands in is checked like anything else from outside.
  const two = [{ title: '  Add   the model ', description: ' d ', acceptance_criteria: '- a', priority: 1 }, { title: 'Use it', depends_on: [1, 1] }];
  assert.deepEqual(planTickets(two), [
    { title: 'Add the model', description: 'd', acceptance_criteria: '- a', priority: 1, depends_on: [] },
    { title: 'Use it', description: '', acceptance_criteria: '', priority: 3, depends_on: [1] },
  ]);
  for (const [bad, message] of [
    [[], /1 to 20 tickets/],
    ['tickets', /1 to 20 tickets/],
    [Array.from({ length: 21 }, () => ({ title: 'x' })), /1 to 20 tickets/],
    [[{ description: 'no title' }], /ticket 1: title is required/],
    [[{ title: 'x', priority: 'high' }], /ticket 1: priority/],
    [[{ title: 'x' }, { title: 'y', depends_on: [2] }], /ticket 2: depends_on must list positions of tickets before it/],
    [[{ title: 'x' }, { title: 'y', depends_on: [3] }], /ticket 2: depends_on/],
    [['x'], /ticket 1 must be an object/],
  ]) {
    assert.throws(() => planTickets(bad), (err) => err.status === 422 && message.test(err.message), JSON.stringify(bad).slice(0, 60));
  }
  // Leaving tickets out keeps the rest in order and re-points what depended on later positions.
  const chain = planTickets([{ title: 'A' }, { title: 'B', depends_on: [1] }, { title: 'C', depends_on: [1, 2] }, { title: 'D', depends_on: [3] }]);
  assert.deepEqual(withoutTickets(chain, [2]).map((ticket) => [ticket.title, ticket.depends_on]), [['A', []], ['C', [1]], ['D', [2]]]);
  assert.deepEqual(withoutTickets(chain, [1, 3]).map((ticket) => [ticket.title, ticket.depends_on]), [['B', []], ['D', []]]);

  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-03T10:00:00Z');
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = () => {
    clock += 60_000;
    return harness.tick();
  };
  const exits = (exit_code = 0) => {
    launcher.state = { state: 'exited', exit_code };
  };

  // A plan is a goal for a project.
  assert.equal((await human('POST', '/api/plans', { goal: '  ' })).status, 422);
  const orphan = await human('POST', '/api/plans', { goal: 'Export as CSV' });
  assert.deepEqual([orphan.status, orphan.data.error], [422, 'A plan needs a project: choose the project the tickets are for.']);
  assert.equal((await human('POST', '/api/plans', { goal: 'x', project: 'nowhere' })).status, 422);
  const created = await human('POST', '/api/plans', { goal: 'Let people export the board as CSV.', project: 'alpha' });
  assert.deepEqual([created.status, created.data.status, created.data.project, created.data.tickets], [201, 'pending', 'alpha', []]);
  const plan = created.data.id;
  const existing = (await human('POST', '/api/items', { title: 'Already there', project: 'alpha' })).data.id;

  // The harness is started for it, in that project's folder, also with auto-start off, and ahead of tickets.
  await human('POST', '/api/harness/auto-start', { enabled: false });
  await human('POST', '/api/items', { title: 'A ticket of beta', project: 'beta' }).then(({ data }) => human('POST', `/api/items/${data.id}/move`, { status: 'To Do' }));
  let view = await next();
  assert.deepEqual([launcher.starts.length, launcher.starts[0].repo, launcher.starts[0].env.HARNESS_PLAN, launcher.starts[0].env.HARNESS_TICKET], [1, 'alpha', String(plan), undefined]);
  assert.deepEqual([view.state, view.planning], ['running', [{ id: plan, project: 'alpha', status: 'running' }]]);
  assert.equal((await human('GET', `/api/plans/${plan}`)).data.status, 'running');
  await next();
  assert.equal(launcher.starts.length, 1, 'one container per plan');

  // The agent reads the goal and what the project has already, and hands in its proposal.
  assert.equal((await human('GET', `/api/agent/plans/${plan}`)).status, 401);
  assert.deepEqual((await agent('GET', `/plans/${plan}`)).data, { id: plan, project: 'alpha', goal: 'Let people export the board as CSV.', status: 'running', existing: [{ id: existing, title: 'Already there', status: 'Backlog' }] });
  assert.equal((await agent('GET', '/plans/999')).status, 404);
  const proposal = [
    { title: 'Add export.js', description: 'toCsv(items).', acceptance_criteria: '- it exists', priority: 2 },
    { title: 'Add an Export button', depends_on: [1] },
    { title: 'Document the export', depends_on: [1, 2] },
  ];
  const handed = await agent('POST', `/plans/${plan}/result`, { tickets: proposal, usage: { tokens_sent: 9000, tokens_received: 800, cost_usd: 0.12 } });
  assert.deepEqual([handed.status, handed.data.status, handed.data.tickets.length, handed.data.tokens_sent, handed.data.cost_usd], [200, 'ready', 3, 9000, 0.12]);
  assert.equal((await agent('POST', `/plans/${plan}/result`, { tickets: proposal })).status, 409, 'once');
  exits();
  view = await next();
  assert.deepEqual([view.planning, view.held], [[], false]);
  assert.deepEqual((await human('GET', '/api/plans?project=alpha')).data.map((entry) => [entry.id, entry.status]), [[plan, 'ready']]);
  assert.deepEqual((await human('GET', '/api/plans?project=beta')).data, []);
  assert.equal((await human('GET', `/api/items?project=alpha`)).data.length, 1, 'a proposal is not tickets yet: only the human creates those');

  // The human leaves one out and accepts the rest: Backlog items of the project, linked as proposed.
  for (const skip of [[0], [4], 'all', [1.5]]) assert.equal((await human('POST', `/api/plans/${plan}/accept`, { skip })).status, 422, JSON.stringify(skip));
  assert.equal((await human('POST', `/api/plans/${plan}/accept`, { skip: [1, 2, 3] })).status, 422);
  const accepted = await human('POST', `/api/plans/${plan}/accept`, { skip: [2] });
  assert.equal(accepted.status, 201);
  const [first, third] = accepted.data;
  assert.deepEqual(accepted.data.map((entry) => [entry.title, entry.status, entry.project, entry.priority, entry.blocked_by]), [
    ['Add export.js', 'Backlog', 'alpha', 2, []],
    ['Document the export', 'Backlog', 'alpha', 3, [first.id]],
  ]);
  assert.equal(first.description, 'toCsv(items).\n\n(From the plan for: Let people export the board as CSV.)');
  assert.equal(third.acceptance_criteria, '');
  assert.equal((await human('POST', `/api/plans/${plan}/accept`)).status, 409, 'a plan is accepted once');
  assert.deepEqual((await human('GET', '/api/plans')).data, [], 'and is then out of the list');

  // A planning run that ends without handing anything in fails the plan, without holding the harness.
  const second = (await human('POST', '/api/plans', { goal: 'Another goal', project: 'beta' })).data.id;
  await next();
  assert.equal(launcher.starts.at(-1).env.HARNESS_PLAN, String(second));
  exits(1);
  view = await next();
  let failedPlan = (await human('GET', `/api/plans/${second}`)).data;
  assert.deepEqual([failedPlan.status, view.held], ['failed', false]);
  assert.match(failedPlan.error, /^The planning run ended without a result \(exit code 1\)\.\n\nThe last it printed:\nlast 40 lines/);
  // It can be written again, or discarded; so can one whose agent says it cannot do it.
  assert.equal((await human('POST', `/api/plans/${plan}/retry`)).status, 409);
  assert.equal((await human('POST', `/api/plans/${second}/retry`)).data.status, 'pending');
  await next();
  assert.equal(launcher.starts.at(-1).env.HARNESS_PLAN, String(second));
  const gaveUp = await agent('POST', `/plans/${second}/result`, { error: 'The model wrote no JSON.' });
  assert.deepEqual([gaveUp.data.status, gaveUp.data.error], ['failed', 'The model wrote no JSON.']);
  assert.equal((await human('DELETE', `/api/plans/${second}`)).status, 204);
  assert.equal((await human('DELETE', `/api/plans/${second}`)).status, 409);
  assert.equal((await human('GET', '/api/plans/abc')).status, 404);
  // A start the launcher refuses (the project's folder is gone) fails the plan with the reason.
  exits();
  const third2 = (await human('POST', '/api/plans', { goal: 'Third goal', project: 'beta' })).data.id;
  launcher.refuse = '"beta" is not a git repository directly inside the projects folder.';
  await next();
  failedPlan = (await human('GET', `/api/plans/${third2}`)).data;
  assert.deepEqual([failedPlan.status, failedPlan.error], ['failed', 'The planning run could not be started: "beta" is not a git repository directly inside the projects folder.']);
});

test('a project learns from rejections: lessons the human keeps are given to every later step', async (t) => {
  const launcher = fakeLauncher();
  const { human, agent, itemIn } = await start(t, { launcher });
  await human('PATCH', '/api/harness/config', { repo: 'alpha' });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Build', kind: 'code', prompt: 'b' }] });
  const submit = async (id) => {
    await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
    await agent('POST', `/items/${id}/step`, { step: 0, output: 'built' });
    await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  };
  const lessons = async (project = 'alpha') => (await human('GET', `/api/lessons?project=${project}`)).data.map((lesson) => [lesson.text, lesson.source, lesson.status]);
  const id = await itemIn('To Do', { title: 'Add export' });
  await submit(id);

  // With a rejection the human can state the rule behind it. It is in force at once, for that ticket's project.
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'Done', lesson: 'x' })).status, 422, 'only a rejection teaches');
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'No tabs.', lesson: 'x'.repeat(501) })).status, 422);
  const rejected = await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'You indented with tabs again.', lesson: '  Indent with two spaces,\n never with tabs. ' });
  assert.equal(rejected.status, 200);
  assert.deepEqual(await lessons(), [['Indent with two spaces, never with tabs.', 'human', 'active']]);
  assert.deepEqual(await lessons('beta'), [], 'another project has its own');
  // A rejection without one teaches nothing by itself.
  await submit(id);
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Still wrong.' });
  assert.equal((await lessons()).length, 1);

  // Every step of a ticket of that project is told the lessons in force, with the pipeline.
  assert.deepEqual((await agent('GET', '/pipeline?project=alpha')).data.lessons, ['Indent with two spaces, never with tabs.']);
  assert.deepEqual((await agent('GET', '/pipeline?project=beta')).data.lessons, []);

  // The human can add, reword and remove lessons at any time.
  const added = await human('POST', '/api/lessons', { text: 'Every route has a test.', project: 'alpha' });
  assert.deepEqual([added.status, added.data.status, added.data.source, added.data.project], [201, 'active', 'human', 'alpha']);
  assert.equal((await human('POST', '/api/lessons', { text: 'every route has a TEST.', project: 'alpha' })).status, 409, 'not the same one twice');
  assert.equal((await human('POST', '/api/lessons', { text: ' ', project: 'alpha' })).status, 422);
  const reworded = await human('PATCH', `/api/lessons/${added.data.id}`, { text: 'Every new route has a test.' });
  assert.equal(reworded.data.text, 'Every new route has a test.');
  assert.equal((await human('PATCH', `/api/lessons/${added.data.id}`, { status: 'pending' })).status, 422);

  // An agent can propose a lesson while it works; it counts for nothing until the human keeps it.
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  const proposed = await agent('POST', `/items/${id}/lessons`, { text: 'Dates are stored in UTC.' });
  assert.deepEqual([proposed.status, proposed.data.stored, proposed.data.lesson.status, proposed.data.lesson.source, proposed.data.lesson.item_id], [201, true, 'pending', 'agent', id]);
  assert.deepEqual((await agent('POST', `/items/${id}/lessons`, { text: 'dates are stored in utc.' })).data.stored, false);
  assert.equal((await agent('GET', '/pipeline?project=alpha')).data.lessons.length, 2, 'a proposal is not in force');
  assert.equal((await human('GET', '/api/projects')).data.projects.find((project) => project.name === 'alpha').lessons, 1, 'the board says that one waits');
  await agent('POST', `/items/${id}/lessons`, { text: 'Second proposal.' });
  await agent('POST', `/items/${id}/lessons`, { text: 'Third proposal.' });
  assert.equal((await agent('POST', `/items/${id}/lessons`, { text: 'Fourth proposal.' })).status, 409, 'not without end');
  const waiting = (await human('GET', '/api/lessons?project=alpha')).data.filter((lesson) => lesson.status === 'pending');
  assert.equal((await human('PATCH', `/api/lessons/${waiting[0].id}`, { status: 'active' })).data.status, 'active');
  assert.equal((await human('PATCH', `/api/lessons/${waiting[1].id}`, { status: 'discarded' })).data.status, 'discarded');
  assert.deepEqual((await agent('GET', '/pipeline?project=alpha')).data.lessons, ['Indent with two spaces, never with tabs.', 'Every new route has a test.', 'Dates are stored in UTC.']);
  assert.deepEqual((await agent('POST', `/items/${id}/lessons`, { text: 'Second proposal.' })).data.stored, false, 'what the human turned down is not proposed again');
  assert.equal((await human('PATCH', `/api/lessons/${waiting[1].id}`, { text: 'again' })).status, 404, 'a discarded lesson is gone for the human');
  // Lessons can only be proposed for work in progress, and only so many are in force.
  const backlog = await itemIn('Backlog');
  assert.equal((await agent('POST', `/items/${backlog}/lessons`, { text: 'No.' })).status, 409);
  for (let n = 0; n < 27; n++) assert.equal((await human('POST', '/api/lessons', { text: `Rule number ${n}.`, project: 'alpha' })).status, 201, String(n));
  const full = await human('POST', '/api/lessons', { text: 'One too many.', project: 'alpha' });
  assert.deepEqual([full.status, /30 lessons in force/.test(full.data.error)], [409, true]);
  // A lesson given with a rejection counts like any other: with no room for it, the rejection is not made, so that
  // the human can decide what to do about the lesson.
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  await human('POST', `/api/items/${id}/notes`, { path: 'a.js', line: 1, body: 'A note.' });
  const over = await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Again.', lesson: 'One too many, with a rejection.' });
  assert.deepEqual([over.status, /30 lessons in force/.test(over.data.error)], [409, true]);
  const still = (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual([still.status, still.notes.length, still.comments.at(-1).body === 'Again.'], ['Review', 1, false], 'nothing was moved, sent or said');
  assert.equal((await agent('GET', '/pipeline?project=alpha')).data.lessons.length, 30);
  // With room made, it is taken.
  const drop = (await human('GET', '/api/lessons?project=alpha')).data.find((lesson) => lesson.text === 'Rule number 0.');
  await human('PATCH', `/api/lessons/${drop.id}`, { status: 'discarded' });
  const taken = await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Again.', lesson: 'One too many, with a rejection.' });
  assert.deepEqual([taken.status, taken.data.status], [200, 'To Do']);
  assert.equal((await agent('GET', '/pipeline?project=alpha')).data.lessons.at(-1), 'One too many, with a rejection.');
});

test('a ticket can be replayed with another model or coding tool, and the results compared', async (t) => {
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-03T10:00:00Z');
  const { human, agent, harness, base } = await start(t, { launcher, now: () => clock });
  const next = (seconds = 60) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  await human('PATCH', '/api/harness/config', { model: 'small' });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p', model: 'planner' }, { name: 'Build', kind: 'code', prompt: 'b' }] });
  const original = (await human('POST', '/api/items', { title: 'Add export', description: 'Export the board.', acceptance_criteria: '- a file', priority: 2 })).data.id;
  await fetch(`${base}/api/items/${original}/attachments?name=mockup.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: MEDIA.png });
  // The original is worked on: two runs, with the models the pipeline and the settings say.
  const work = async (id, usage) => {
    await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
    await next();
    await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
    for (const step of [0, 1]) {
      await agent('POST', `/items/${id}/usage`, usage);
      await agent('POST', `/items/${id}/step`, { step, output: 'done' });
      if (step === 1) await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
      launcher.state = { state: 'exited', exit_code: 0 };
      await next(step === 0 ? 120 : 300);
    }
  };
  await work(original, { tokens_sent: 1000, tokens_received: 100, cost_usd: 0.1 });

  // A replay is a copy in Backlog that names what it is to be done with. The same text, the same attached files.
  assert.equal((await human('POST', `/api/items/${original}/replay`, { tool: 'emacs' })).status, 422);
  assert.equal((await human('POST', `/api/items/${original}/replay`, { model: 'two words' })).status, 422);
  const replay = await human('POST', `/api/items/${original}/replay`, { model: 'big', tool: 'claude' });
  assert.equal(replay.status, 201);
  assert.deepEqual(
    [replay.data.title, replay.data.status, replay.data.description, replay.data.acceptance_criteria, replay.data.priority, replay.data.replay_of, replay.data.run_model, replay.data.run_tool, replay.data.attachment_count],
    ['Add export (replay: claude, big)', 'Backlog', 'Export the board.', '- a file', 2, original, 'big', 'claude', 1],
  );
  // The model and tool a ticket names win over the step's and the settings', and can be changed like its other fields.
  const plain = (await human('POST', `/api/items/${original}/replay`)).data;
  assert.deepEqual([plain.title, plain.run_model, plain.run_tool, plain.replay_of], ['Add export (replay)', '', '', original]);
  assert.equal((await human('PATCH', `/api/items/${plain.id}`, { run_tool: 'vim' })).status, 422);
  assert.deepEqual((await human('PATCH', `/api/items/${plain.id}`, { run_model: 'medium' })).data.run_model, 'medium');
  assert.equal((await human('POST', `/api/items/${plain.id}/replay`)).data.replay_of, original, 'a replay of a replay belongs to the same original');
  await work(replay.data.id, { tokens_sent: 5000, tokens_received: 900, cost_usd: 0.6 });
  const runs = (await human('GET', `/api/items/${replay.data.id}`)).data.runs;
  assert.deepEqual(runs.map((run) => [run.step_name, run.tool, run.model]), [['Plan', 'claude', 'big'], ['Build', 'claude', 'big']]);
  assert.equal((await agent('GET', `/items/${replay.data.id}`)).data.run_model, 'big', 'the harness is told with the ticket');

  // Side by side: what each took.
  const compared = (await human('GET', `/api/items/${replay.data.id}/compare`)).data;
  assert.deepEqual(compared.map((entry) => entry.id).slice(0, 2), [original, replay.data.id]);
  assert.deepEqual(
    compared.slice(0, 2).map((entry) => [entry.status, entry.models, entry.runs, entry.seconds, entry.tokens_sent, entry.cost_usd.toFixed(2), entry.sent_back, entry.replay_of]),
    [
      ['Review', ['planner', 'small'], 2, 420, 2000, '0.20', 0, null],
      ['Review', ['claude big'], 2, 420, 10000, '1.20', 0, original],
    ],
  );
  assert.equal(compared.length, 4, 'every replay of the original is in the comparison');
  assert.deepEqual((await human('GET', `/api/items/${original}/compare`)).data.map((entry) => entry.id), compared.map((entry) => entry.id), 'from whichever of them it is asked');
  assert.equal((await human('GET', '/api/items/999/compare')).status, 404);
});

test('the human can note things on single lines of a ticket\'s changes; a rejection sends the notes to the agent', async (t) => {
  // The diff viewer knows which file and line every line of a diff is.
  const patch = [
    'diff --git a/src/export.js b/src/export.js',
    'index 1111111..2222222 100644',
    '--- a/src/export.js',
    '+++ b/src/export.js',
    '@@ -10,4 +10,5 @@ export function toCsv(items) {',
    '   const rows = [];',
    '-  for (const item of items) rows.push(item.title);',
    '+  for (const item of items) {',
    '+    rows.push(item.title + "," + item.status);',
    '+  }',
    '   return rows.join("\\n");',
    'diff --git a/docs/NOTES.md b/docs/NOTES.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/docs/NOTES.md',
    '@@ -0,0 +1,2 @@',
    '+# Notes',
    '+--- not a file header, a line of the new file',
    '',
  ].join('\n');
  const parsed = parsePatch(patch);
  assert.equal(parsed.length, patch.split('\n').length, 'one entry per line');
  assert.deepEqual(
    parsed.filter((line) => line.path).map((line) => [line.kind, line.path, line.side, line.line]),
    [
      ['ctx', 'src/export.js', 'new', 10],
      ['del', 'src/export.js', 'old', 11],
      ['add', 'src/export.js', 'new', 11],
      ['add', 'src/export.js', 'new', 12],
      ['add', 'src/export.js', 'new', 13],
      ['ctx', 'src/export.js', 'new', 14],
      ['add', 'docs/NOTES.md', 'new', 1],
      ['add', 'docs/NOTES.md', 'new', 2],
    ],
  );
  assert.deepEqual(parsed.slice(0, 5).map((line) => line.kind), ['file', 'file', 'file', 'file', 'hunk']);
  assert.deepEqual([parsePatch('').length, parsePatch(undefined).length, parsePatch('Binary files a/x.png and b/x.png differ')[0].kind], [1, 1, 'file']);

  const { human, agent, itemIn } = await start(t);
  const id = await itemIn('To Do', { title: 'Export' });
  const note = (fields) => human('POST', `/api/items/${id}/notes`, fields);
  const first = { path: 'src/export.js', line: 12, body: 'Quote the title: it can contain a comma.', quote: '+    rows.push(item.title + "," + item.status);' };
  assert.equal((await note(first)).status, 409, 'there is nothing to review yet');
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);

  for (const bad of [{ ...first, path: '' }, { ...first, line: 0 }, { ...first, line: '12' }, { ...first, side: 'left' }, { ...first, body: ' ' }, { ...first, path: 'a\nb' }]) {
    assert.equal((await note(bad)).status, 422, JSON.stringify(bad).slice(0, 60));
  }
  const made = await note(first);
  assert.deepEqual([made.status, made.data.path, made.data.line, made.data.side, made.data.body], [201, 'src/export.js', 12, 'new', first.body]);
  await note({ path: 'src/export.js', line: 11, side: 'old', body: 'Why was this removed?\nIt was shorter.', quote: '-  for (const item of items) rows.push(item.title);' });
  const third = (await note({ path: 'docs/NOTES.md', line: 1, body: 'Delete this file.' })).data;
  const mistake = (await note({ path: 'README.md', line: 3, body: 'Never mind.' })).data;
  assert.equal((await human('DELETE', `/api/items/${id}/notes/${mistake.id}`)).status, 204);
  assert.equal((await human('DELETE', `/api/items/${id}/notes/${mistake.id}`)).status, 404);
  // They are kept with the ticket, in the order of the files and lines, until they are sent. They are the human's own.
  const kept = (await human('GET', `/api/items/${id}`)).data.notes;
  assert.deepEqual(kept.map((entry) => [entry.path, entry.line, entry.side]), [['docs/NOTES.md', 1, 'new'], ['src/export.js', 11, 'old'], ['src/export.js', 12, 'new']]);
  assert.equal((await agent('GET', `/items/${id}`)).data.notes, undefined, 'the agent is not shown drafts');
  assert.equal(third.quote, '');

  // Rejecting sends them: they are the rejection, with or without further words.
  const rejected = await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
  assert.equal(rejected.status, 200, 'the notes are comment enough');
  const comments = (await human('GET', `/api/items/${id}`)).data;
  assert.equal(
    comments.comments.at(-1).body,
    [
      '**Notes on the changes** (3), each on the line it is about:',
      '',
      '- `docs/NOTES.md:1`',
      '  Delete this file.',
      '- `src/export.js:11` (a line that was removed)',
      '  > -  for (const item of items) rows.push(item.title);',
      '  Why was this removed?',
      '  It was shorter.',
      '- `src/export.js:12`',
      '  > +    rows.push(item.title + "," + item.status);',
      '  Quote the title: it can contain a comma.',
    ].join('\n'),
  );
  assert.equal(comments.comments.at(-1).author, 'human');
  assert.deepEqual(comments.notes, [], 'and are gone from the ticket once sent');
  assert.equal(notesText([]), '');
  // The agent reads them like any rejection comment.
  assert.match((await agent('GET', `/items/${id}`)).data.comments.at(-1).body, /src\/export\.js:12/);

  // With words of the human's own, those come first. Without notes a rejection still needs a comment.
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'To Do' })).status, 409);
  await note({ path: 'a.js', line: 1, body: 'One more.' });
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Closer, but:' });
  assert.match((await human('GET', `/api/items/${id}`)).data.comments.at(-1).body, /^Closer, but:\n\n\*\*Notes on the changes\*\* \(1\)/);
  // Notes of a review that ends in approval are dropped, not sent later.
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  await note({ path: 'a.js', line: 2, body: 'A nit I can live with.' });
  await human('POST', `/api/items/${id}/move`, { status: 'Done' });
  assert.deepEqual((await human('GET', `/api/items/${id}`)).data.notes, []);
  // There is a limit to how many can wait.
  const other = await itemIn('To Do');
  await agent('POST', `/items/${other}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${other}/review`, GOOD_REVIEW);
  for (let n = 1; n <= 50; n++) assert.equal((await human('POST', `/api/items/${other}/notes`, { path: 'a.js', line: n, body: 'x' })).status, 201);
  assert.equal((await human('POST', `/api/items/${other}/notes`, { path: 'a.js', line: 51, body: 'x' })).status, 409);
});

test('the page says what a ticket\'s changes are compared with, and offers what changed since the last review', () => {
  const found = { found: true, branch: 'botthebuilder/7-ui', base: 'main', files: [{ path: 'ui.js', added: 2, removed: 0 }], patch: '', truncated: false, since: false, notes: [], built_on: [] };
  const never = { id: 7, reviewed_head: null };
  const before = { id: 7, reviewed_head: 'a'.repeat(40) };
  assert.deepEqual(changesText(found, never), {
    status: 'The branch botthebuilder/7-ui changes 1 file compared with main:',
    note: '',
    scope: null,
    heading: 'Changes of #7',
    compared: 'botthebuilder/7-ui compared with main',
  });
  assert.equal(changesText({ ...found, files: [] }, never).status, 'The branch botthebuilder/7-ui does not differ from main.');
  // Built on work in Review: that work is on the branch too, and is said to be left out.
  const stacked = changesText({ ...found, built_on: [3, 5], files: [found.files[0], found.files[0]] }, never);
  assert.equal(stacked.status, 'The branch botthebuilder/7-ui changes 2 files compared with main and the work of #3, #5, which this ticket is built on:');
  assert.equal(stacked.compared, 'botthebuilder/7-ui compared with main and the work of #3, #5, which this ticket is built on');
  // Reviewed before: one button switches between what changed since and everything.
  assert.equal(changesText(found, before).scope, 'Show Changes Since Last Review');
  const since = changesText({ ...found, since: true }, before);
  assert.deepEqual([since.status, since.scope, since.heading, since.compared], ['Since the last review, 1 file changed on botthebuilder/7-ui:', 'Show All Changes', 'Changes of #7 Since the Last Review', 'What changed on botthebuilder/7-ui since the last review']);
  assert.equal(changesText({ ...found, since: true, files: [] }, before).status, 'Nothing has changed on botthebuilder/7-ui since the last review.');
  // What the diff could not do is said, each in a sentence.
  const unknown = changesText({ ...found, notes: ['since-unknown'] }, before);
  assert.deepEqual([unknown.scope, /not in the repository any more, so all its changes are shown/.test(unknown.note)], [null, true], 'nothing to switch to when the commit is gone');
  assert.match(changesText({ ...found, since: true, notes: ['since-merged'] }, before).note, /could not be told from the ticket's own changes/);
  assert.match(changesText({ ...found, notes: ['base-conflict', 'since-merged'] }, before).note, /^What was merged .* The work this ticket is built on does not merge cleanly/);
  // An answer of an older launcher, without the new fields, reads as before.
  const { since: gone, notes, built_on, ...old } = found;
  assert.equal(changesText(old, never).status, 'The branch botthebuilder/7-ui changes 1 file compared with main:');
});
