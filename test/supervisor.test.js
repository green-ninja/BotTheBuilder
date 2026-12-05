// The supervisor of the harness (createHarnessControl), against a stand-in for the launcher: starting and stopping,
// the record of runs, budgets, failures and retries, notifications, the watchdog, several tickets at a time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOTIFY_EVENTS, createHarnessControl, overBudget, runStats } from '../server.js';
import { TOKEN, GOOD_REVIEW, start, fakeLauncher, runFinished, parallelLauncher } from './helpers.js';

/**
 * A launcher stand-in that can be slow: while `slow` is set, its answers wait until the test lets them through.
 * It notes what it was asked (`asked`) and how many of its calls were open at the same time at most (`most`).
 */
function slowLauncher() {
  const fake = fakeLauncher();
  const held = []; // the calls that are waiting to be let through
  const slowed = { ...fake, fake, slow: false, asked: [], most: 0 };
  let open = 0;
  for (const name of ['status', 'start', 'stop', 'logs']) {
    slowed[name] = async (...args) => {
      slowed.asked.push(name);
      open += 1;
      slowed.most = Math.max(slowed.most, open);
      try {
        if (slowed.slow) await new Promise((resolve) => held.push(resolve));
        return await fake[name](...args);
      } finally {
        open -= 1;
      }
    };
  }
  /** Lets through the calls that are waiting now. */
  slowed.letThrough = () => held.splice(0).forEach((resolve) => resolve());
  /** Lets every call through as it comes, until `promise` has settled; answers with what it settled to. */
  slowed.drain = async (promise) => {
    let settled = false;
    const watched = promise.finally(() => {
      settled = true;
    });
    watched.catch(() => {});
    while (!settled) {
      slowed.letThrough();
      await new Promise((resolve) => setImmediate(resolve));
    }
    return watched;
  };
  return slowed;
}

test('every harness run of a ticket is kept: which step, how long, how it ended, and what it printed', async (t) => {
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-11-29T10:00:00Z');
  const { human, agent, itemIn, harness, db } = await start(t, { launcher, now: () => clock });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Build', kind: 'code', prompt: 'b' }], max_returns: 1 });
  const id = await itemIn('To Do', { title: 'Export' });
  const runs = async (which = id) => (await human('GET', `/api/items/${which}`)).data.runs;
  const next = async (seconds = 60) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  const exits = (exit_code = 0) => {
    launcher.state = { state: 'exited', exit_code };
  };
  assert.deepEqual(await runs(), [], 'none before the harness has been started for it');

  // Started: a run is open. It has no end, no outcome and no stored log yet.
  await next();
  assert.deepEqual(await runs(), [
    { id: 1, item_id: id, project: '', step: 0, step_name: 'Plan', step_kind: 'analyse', agent: 'aider', model: '', tool: 'aider', slot: 0, started_at: '2026-11-29T10:01:00.000Z', ended_at: null, exit_code: null, outcome: null, tokens_sent: null, tokens_received: null, cost_usd: null, seconds: null, has_log: false },
  ]);
  assert.equal((await human('GET', `/api/items/${id}/runs/1/log`)).status, 404, 'no log while it runs');
  await next(30);
  assert.equal((await runs()).length, 1, 'a running container is one run, however often it is looked at');

  // The step is done and the container exits: the run is closed with its duration, outcome and output.
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/step`, { step: 0, output: 'plan' });
  exits();
  await next(200);
  let list = await runs();
  assert.deepEqual(
    [list[0].ended_at, list[0].seconds, list[0].exit_code, list[0].outcome, list[0].has_log],
    ['2026-11-29T10:04:50.000Z', 230, 0, 'done', true],
  );
  const log = await human('GET', `/api/items/${id}/runs/1/log`);
  assert.deepEqual([log.status, log.data, log.headers.get('content-type')], [200, 'last 5000 lines', 'text/plain; charset=utf-8']);
  // The same look started the next step, which got a run of its own.
  assert.deepEqual([list.length, list[1].step, list[1].step_name, list[1].step_kind, list[1].ended_at], [2, 1, 'Build', 'code', null]);

  // Build sends the ticket back; Plan runs again and asks; then a run fails; then one is stopped by hand.
  await agent('POST', `/items/${id}/step`, { step: 1, result: 'send_back', output: 'the plan is wrong' });
  exits();
  await next();
  await agent('POST', `/items/${id}/question`, { question: 'CSV or JSON?' });
  exits();
  await next();
  await human('POST', `/api/items/${id}/comments`, { body: 'CSV.' });
  await next();
  exits(1);
  await next();
  // The failed run has set the ticket aside; the human resumes it, and stops the run that follows by hand.
  assert.equal((await human('GET', `/api/items/${id}`)).data.hold_kind, 'failed');
  await human('POST', `/api/items/${id}/resume`);
  await next();
  await human('POST', '/api/harness/stop');
  list = await runs();
  assert.deepEqual(list.map((run) => [run.step_name, run.outcome, run.exit_code]), [
    ['Plan', 'done', 0],
    ['Build', 'sent_back', 0],
    ['Plan', 'question', 0],
    ['Plan', 'failed', 1],
    ['Plan', 'stopped', 143],
  ]);
  // A run that ends cleanly without having moved its ticket is recorded as such.
  await human('POST', '/api/harness/start');
  exits();
  await next();
  assert.equal((await runs()).filter((run) => run.ended_at).at(-1).outcome, 'no_progress');
  await human('POST', `/api/items/${id}/resume`); // that too set the ticket aside
  // A container that could not be started at all leaves a run with the reason as its log.
  launcher.cannotStart = 'Could not pull test/aider: not found.';
  await human('POST', '/api/harness/start');
  await next();
  const broken = (await runs()).filter((run) => run.ended_at).at(-1);
  assert.deepEqual([broken.outcome, broken.exit_code, broken.has_log], ['failed', null, true]);
  assert.equal((await human('GET', `/api/items/${id}/runs/${broken.id}/log`)).data, 'The harness could not be started: Could not pull test/aider: not found.');
  await next(); // the supervisor tried once more by itself, and now holds
  launcher.cannotStart = null;

  // The last step: the ticket is handed over in the same run.
  await agent('POST', `/items/${id}/step`, { step: 0, output: 'plan' });
  await human('POST', '/api/harness/start');
  await agent('POST', `/items/${id}/step`, { step: 1, output: 'built' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  // The human is quick and moves the ticket on before the supervisor has looked again: the run is still "done".
  await human('POST', `/api/items/${id}/move`, { status: 'Backlog' });
  exits();
  await next();
  assert.deepEqual([(await runs()).at(-1).step_name, (await runs()).at(-1).outcome], ['Build', 'done']);

  // Logs are per ticket and per run; the agent API has no access to them.
  const other = await itemIn('Backlog');
  for (const path of [`/api/items/${other}/runs/1/log`, `/api/items/${id}/runs/999/log`, `/api/items/${id}/runs/abc/log`, '/api/items/999/runs/1/log']) {
    assert.equal((await human('GET', path)).status, 404, path);
  }
  assert.equal((await agent('GET', `/items/${id}/runs/1/log`)).status, 404);
  assert.equal((await agent('GET', `/items/${id}`)).data.runs, undefined, 'and the agent is not sent the list');
  // If the launcher cannot hand out the output, the run is still recorded.
  const third = await itemIn('To Do', { title: 'No log' });
  await next();
  launcher.logs = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  await human('POST', `/api/items/${third}/move`, { status: 'Backlog' });
  exits();
  await next();
  assert.deepEqual([(await runs(third))[0].outcome, (await runs(third))[0].has_log], ['gone', false]);
  // Deleting a ticket deletes its runs.
  await human('DELETE', `/api/items/${id}`);
  assert.deepEqual(db.listRuns(id), []);
});

test('timings: per pipeline step, how often it ran, how long it took and how its runs ended', async (t) => {
  const run = (item_id, step_name, step_kind, seconds, outcome) => ({ item_id, step_name, step_kind, seconds, outcome, model: '', tool: '' });
  const steps = [{ name: 'Plan', kind: 'analyse' }, { name: 'Build', kind: 'code' }, { name: 'QA', kind: 'analyse' }];
  const NOTHING = { runs: 0, tickets: 0, seconds: 0, tokens_sent: 0, tokens_received: 0, cost_usd: 0, models: [], steps: [] };
  const UNUSED = { tokens_sent: 0, tokens_received: 0, cost_usd: 0 };
  assert.deepEqual(runStats([], steps), NOTHING);
  const stats = runStats(
    [
      run(1, 'QA', 'analyse', 50, 'sent_back'),
      run(1, 'Plan', 'analyse', 100, 'done'),
      run(1, 'Build', 'code', 600, 'done'),
      run(1, 'Build', 'code', 300, 'done'),
      run(1, 'QA', 'analyse', 70, 'done'),
      run(2, 'Plan', 'analyse', 200, 'question'),
      run(2, 'Plan', 'analyse', 91, 'done'),
      run(2, 'Build', 'code', 30, 'failed'),
      run(2, 'Build', 'code', 10, 'stopped'),
      run(3, 'Old step', 'code', 5, 'no_progress'),
    ],
    steps,
  );
  assert.deepEqual([stats.runs, stats.tickets, stats.seconds], [10, 3, 1456]);
  assert.deepEqual(stats.steps, [
    { step_name: 'Plan', step_kind: 'analyse', runs: 3, tickets: 2, seconds: 391, longest_seconds: 200, done: 2, sent_back: 0, question: 1, failed: 0, other: 0, ...UNUSED, average_seconds: 130 },
    { step_name: 'Build', step_kind: 'code', runs: 4, tickets: 2, seconds: 940, longest_seconds: 600, done: 2, sent_back: 0, question: 0, failed: 1, other: 1, ...UNUSED, average_seconds: 235 },
    { step_name: 'QA', step_kind: 'analyse', runs: 2, tickets: 1, seconds: 120, longest_seconds: 70, done: 1, sent_back: 1, question: 0, failed: 0, other: 0, ...UNUSED, average_seconds: 60 },
    { step_name: 'Old step', step_kind: 'code', runs: 1, tickets: 1, seconds: 5, longest_seconds: 5, done: 0, sent_back: 0, question: 0, failed: 0, other: 1, ...UNUSED, average_seconds: 5 },
  ], 'in pipeline order, steps that are no longer in the pipeline last');

  // Through the API: what the supervisor recorded, per project, without the run that is still going.
  const launcher = fakeLauncher();
  launcher.defaultRepo = null;
  let clock = Date.parse('2026-11-29T10:00:00Z');
  const { human, agent, harness } = await start(t, { launcher, now: () => clock });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Build', kind: 'code', prompt: 'b' }] });
  const a = (await human('POST', '/api/items', { title: 'In alpha', project: 'alpha' })).data.id;
  await human('POST', `/api/items/${a}/move`, { status: 'To Do' });
  const next = async (seconds) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  assert.deepEqual((await human('GET', '/api/harness/stats')).data, { project: null, ...NOTHING });
  await next(60); // Plan starts
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${a}/step`, { step: 0, output: 'plan' });
  launcher.state = { state: 'exited', exit_code: 0 };
  await next(120); // Plan ended after 120 s; Build starts
  await agent('POST', `/items/${a}/step`, { step: 1, result: 'send_back', output: 'the plan is wrong' });
  launcher.state = { state: 'exited', exit_code: 0 };
  await next(45); // Build ended after 45 s and sent the ticket back; Plan starts again and is still running
  const all = (await human('GET', '/api/harness/stats')).data;
  assert.deepEqual([all.project, all.runs, all.tickets, all.seconds], [null, 2, 1, 165]);
  assert.deepEqual(all.steps.map((step) => [step.step_name, step.runs, step.seconds, step.done, step.sent_back]), [['Plan', 1, 120, 1, 0], ['Build', 1, 45, 0, 1]]);
  assert.deepEqual((await human('GET', '/api/harness/stats?project=alpha')).data.steps, all.steps);
  assert.deepEqual((await human('GET', '/api/harness/stats?project=beta')).data, { project: 'beta', ...NOTHING });
  assert.equal((await agent('GET', '/harness/stats')).status, 404, 'the agent API has no such route');
});

test('what a harness run used is kept; a ticket that has used up its budget is put on hold, and a daily budget stops new starts', async (t) => {
  assert.equal(overBudget({ tokens_sent: 900, tokens_received: 99, cost_usd: 5 }, 0, 1000), null, 'no limit on money, and not yet at the limit on tokens');
  assert.equal(overBudget({ tokens_sent: 900, tokens_received: 200, cost_usd: 0 }, 0, 1000), '1k tokens of 1k tokens');
  assert.equal(overBudget({ tokens_sent: 1, tokens_received: 1, cost_usd: 2.5 }, 2.5, 1000), '$2.50 of $2.50');

  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-03T10:00:00Z');
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = (seconds = 60) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  const exits = () => {
    launcher.state = { state: 'exited', exit_code: 0 };
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p', model: 'cheap' }, { name: 'Build', kind: 'code', prompt: 'b' }, { name: 'QA', kind: 'analyse', prompt: 'q' }] });
  await human('PATCH', '/api/harness/config', { model: 'strong' });
  const a = await itemIn('To Do', { title: 'A' });

  // The agent reports what a run used; it is noted on the run that is under way for the item.
  assert.deepEqual((await agent('POST', `/items/${a}/usage`, { tokens_sent: 1, tokens_received: 1 })).data, { recorded: false }, 'no run under way yet');
  await next();
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });
  for (const bad of [{}, { tokens_sent: -1, tokens_received: 0 }, { tokens_sent: 1.5, tokens_received: 0 }, { tokens_sent: 1, tokens_received: 1, cost_usd: -0.1 }, { tokens_sent: 1, tokens_received: 1, cost_usd: '1' }]) {
    assert.equal((await agent('POST', `/items/${a}/usage`, bad)).status, 422, JSON.stringify(bad));
  }
  assert.equal((await human('POST', `/api/items/${a}/usage`, { tokens_sent: 1, tokens_received: 1 })).status, 404, 'only the agent API has it');
  assert.deepEqual((await agent('POST', `/items/${a}/usage`, { tokens_sent: 4000, tokens_received: 1000, cost_usd: 0.4 })).data, { recorded: true });
  await agent('POST', `/items/${a}/step`, { step: 0, output: 'plan' });
  exits();
  await next();
  let ticket = await item(a);
  assert.deepEqual(ticket.runs.map((run) => [run.step_name, run.model, run.tokens_sent, run.tokens_received, run.cost_usd]), [['Plan', 'cheap', 4000, 1000, 0.4], ['Build', 'strong', null, null, null]]);
  assert.deepEqual(ticket.spend, { total: { runs: 2, tokens_sent: 4000, tokens_received: 1000, cost_usd: 0.4 }, round: { runs: 2, tokens_sent: 4000, tokens_received: 1000, cost_usd: 0.4 } });

  // Budgets are amounts of money and numbers of tokens; 0 means no limit.
  for (const bad of [{ budget_ticket_usd: -1 }, { budget_day_usd: 'ten' }, { budget_ticket_tokens: 1.5 }, { budget_day_tokens: -5 }]) {
    assert.equal((await human('PATCH', '/api/harness/config', bad)).status, 422, JSON.stringify(bad));
  }
  const config = (await human('PATCH', '/api/harness/config', { budget_ticket_usd: 1 })).data;
  assert.deepEqual([config.budget_ticket_usd, config.budget_ticket_tokens, config.budget_day_usd, config.budget_day_tokens], [1, 0, 0, 0]);

  // The second step takes the ticket over its budget: when that run has ended the ticket is put on hold.
  const b = await itemIn('To Do', { title: 'B' });
  await agent('POST', `/items/${a}/usage`, { tokens_sent: 9000, tokens_received: 2000, cost_usd: 0.7 });
  await agent('POST', `/items/${a}/step`, { step: 1, output: 'built' });
  exits();
  let view = await next();
  ticket = await item(a);
  assert.deepEqual([ticket.status, ticket.pipeline_step, ticket.hold_kind, ticket.hold_reason], ['In Progress', 2, 'budget', 'Its budget is used up: $1.10 of $1.00.']);
  assert.deepEqual([ticket.comments.at(-1).author, ticket.comments.at(-1).body.split('\n')[0]], ['BotTheBuilder', '**On hold: the budget of this ticket is used up** ($1.10 of $1.00 since it was taken).']);
  assert.deepEqual(view.holds, [{ id: a, title: 'A', project: '', kind: 'budget', reason: 'Its budget is used up: $1.10 of $1.00.' }]);
  // It is set aside, not in the way: the harness goes on with the next ticket.
  assert.deepEqual([launcher.starts.length, launcher.starts.at(-1).env.HARNESS_TICKET, view.working], [3, String(b), null]);
  assert.equal(view.budget.day_spent.cost_usd.toFixed(2), '1.10');

  // B is taken away again; A stays on hold until the human resumes it, which allows the same budget once more.
  await human('POST', `/api/items/${b}/move`, { status: 'Backlog' });
  exits();
  await next();
  await next();
  assert.equal(launcher.starts.length, 3, 'a ticket on hold is not worked on');
  const resumed = await human('POST', `/api/items/${a}/resume`);
  assert.deepEqual([resumed.status, resumed.data.hold_reason, resumed.data.hold_kind, resumed.data.budget_grants], [200, null, null, 1]);
  assert.equal((await human('POST', `/api/items/${a}/resume`)).status, 409, 'it is not on hold any more');
  assert.equal((await item(a)).activity.at(-1).detail, 'taken off hold (budget)');
  view = await next();
  assert.deepEqual([launcher.starts.length, launcher.starts.at(-1).env.HARNESS_TICKET, view.holds, view.working.step_name], [4, String(a), [], 'QA']);
  await agent('POST', `/items/${a}/usage`, { tokens_sent: 3000, tokens_received: 500, cost_usd: 0.5 });
  await agent('POST', `/items/${a}/step`, { step: 2, output: 'fine' });
  await agent('POST', `/items/${a}/review`, GOOD_REVIEW);
  exits();
  await next();
  ticket = await item(a);
  assert.deepEqual([ticket.status, ticket.hold_reason, ticket.spend.total.cost_usd.toFixed(2)], ['Review', null, '1.60'], '$1.60 is within twice the budget, and a ticket in Review is never held');

  // Where the money went: per step and per model.
  const stats = (await human('GET', '/api/harness/stats')).data;
  assert.deepEqual([stats.tokens_sent, stats.tokens_received, stats.cost_usd.toFixed(2)], [16000, 3500, '1.60']);
  assert.deepEqual(stats.steps.map((step) => [step.step_name, step.tokens_sent, step.tokens_received, step.cost_usd]), [['Plan', 4000, 1000, 0.4], ['Build', 9000, 2000, 0.7], ['QA', 3000, 500, 0.5]]);
  assert.deepEqual(stats.models.map((model) => [model.model, model.tool, model.runs, model.cost_usd.toFixed(2)]), [['strong', 'aider', 2, '1.20'], ['cheap', 'aider', 2, '0.40']], 'B was started once, for its first step, and used nothing');

  // A daily budget: once the runs of the last 24 hours have used it up, nothing is started, not even by hand.
  await human('PATCH', '/api/harness/config', { budget_day_usd: 1.5 });
  await human('POST', `/api/items/${a}/move`, { status: 'To Do', comment: 'Not quite.' });
  view = await next();
  assert.deepEqual([launcher.starts.length, view.state], [4, 'waiting']);
  assert.match(view.detail, /^The budget for 24 hours is used up: the harness runs of the last 24 hours used \$1\.60 of \$1\.50\. Work goes on by itself/);
  const refused = await human('POST', '/api/harness/start');
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /budget for 24 hours is used up/);
  // A day later those runs no longer count, and work goes on by itself.
  view = await next(25 * 3600);
  assert.deepEqual([launcher.starts.length, view.state, view.budget.day_spent.cost_usd], [5, 'running', 0]);

  // A rejected ticket that is taken again starts a new round: its budget counts from there.
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${a}/usage`, { tokens_sent: 100, tokens_received: 100, cost_usd: 0.3 });
  ticket = await item(a);
  assert.deepEqual([ticket.spend.round.cost_usd, ticket.spend.total.cost_usd.toFixed(2), ticket.budget_grants], [0.3, '1.90', 0]);
  await agent('POST', `/items/${a}/step`, { step: 0, output: 'plan again' });
  exits();
  await next();
  assert.equal((await item(a)).hold_reason, null, 'so $0.30 of a budget of $1.00 is no reason to hold it');

  // A budget in tokens, for models that have no price.
  await human('PATCH', '/api/harness/config', { budget_ticket_usd: 0, budget_ticket_tokens: 1000 });
  await agent('POST', `/items/${a}/usage`, { tokens_sent: 700, tokens_received: 200 });
  await agent('POST', `/items/${a}/step`, { step: 1, output: 'built again' });
  exits();
  await next();
  assert.equal((await item(a)).hold_reason, 'Its budget is used up: 1k tokens of 1k tokens.');
  // Moving the ticket is the human's decision and ends the hold as well.
  assert.equal((await human('POST', `/api/items/${a}/move`, { status: 'Review' })).data.hold_reason, null);
});

test('a failed step sets its ticket aside while the others go on; provider trouble is retried after a pause; a row of failures stops everything; the human is notified', async (t) => {
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-03T10:00:00Z');
  const sent = [];
  let notifierFails = false;
  const notifier = async (url, payload) => {
    if (notifierFails) throw new Error('HTTP 500');
    sent.push({ url, ...payload });
  };
  const { human, agent, itemIn, harness, db } = await start(t, { launcher, now: () => clock, notifier });
  const next = (seconds = 60) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  const exits = (exit_code = 0) => {
    launcher.state = { state: 'exited', exit_code };
  };
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const started = () => launcher.starts.map((payload) => Number(payload.env.HARNESS_TICKET));
  // Exit code 3 says "this may pass": it is the model provider that had trouble, or the board that did not answer.
  const keptFailing = (tries) => `Its step 1 (Plan) was tried ${tries} times and kept failing for a reason that usually passes: the model provider had trouble, or the board did not answer. The log of the last run says which.`;
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Build', kind: 'code', prompt: 'b' }] });

  // The settings: how often to try again, and where to send a message when something needs the human.
  assert.deepEqual(NOTIFY_EVENTS, ['question', 'review', 'hold', 'stopped']);
  for (const bad of [{ retry_limit: -1 }, { retry_limit: 6 }, { retry_limit: '2' }, { notify_url: 'ftp://example.test/x' }, { notify_url: 5 }, { notify_events: ['email'] }, { notify_events: 'hold' }]) {
    assert.equal((await human('PATCH', '/api/harness/config', bad)).status, 422, JSON.stringify(bad));
  }
  assert.equal((await human('POST', '/api/harness/notify-test')).status, 409, 'nowhere to send it yet');
  const ADDRESS = 'https://hooks.example.test/services/T0/B0/very-secret-path';
  const config = await human('PATCH', '/api/harness/config', { retry_limit: 2, notify_url: ADDRESS, notify_events: ['stopped', 'hold', 'question', 'review'] });
  assert.deepEqual([config.status, config.data.retry_limit, config.data.notify_url_set, config.data.notify_events], [200, 2, true, NOTIFY_EVENTS]);
  assert.ok(!JSON.stringify(config.data).includes('very-secret-path') && !JSON.stringify((await human('GET', '/api/harness')).data).includes('very-secret-path'), 'the address is a credential: it is stored, never shown');
  assert.deepEqual((await human('POST', '/api/harness/notify-test')).data, { sent: true });
  assert.deepEqual([sent.length, sent[0].url, sent[0].event, sent[0].ticket], [1, ADDRESS, 'test', null]);

  const a = await itemIn('To Do', { title: 'A' });
  const b = await itemIn('To Do', { title: 'B' });
  await next();
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });

  // The provider has trouble (exit code 3): the step is tried again by itself, after a pause in which nothing is started.
  exits(3);
  let view = await next();
  let ticket = await item(a);
  assert.deepEqual([ticket.retries, ticket.retry_at, ticket.hold_reason], [1, new Date(clock + 60_000).toISOString(), null]);
  assert.deepEqual([view.state, view.held, started()], ['waiting', false, [a]]);
  assert.match(view.detail, /^The model provider had trouble, so the harness is waiting before it tries again, until \d\d:\d\d UTC\./);
  assert.deepEqual(view.retrying, [{ id: a, title: 'A', project: '', retry_at: ticket.retry_at, retries: 1 }]);
  await next(30);
  assert.deepEqual(started(), [a], 'not before the pause is over, and no other ticket either: the provider is the same for all');
  view = await next(40);
  assert.deepEqual([started(), view.state, view.retrying], [[a, a], 'running', []]);
  // The second pause is longer. Start does not wait for it.
  exits(3);
  await next();
  ticket = await item(a);
  assert.deepEqual([ticket.retries, Date.parse(ticket.retry_at) - clock], [2, 5 * 60_000]);
  await next(120);
  assert.deepEqual(started(), [a, a]);
  assert.equal((await human('POST', '/api/harness/start')).data.state, 'running');
  assert.deepEqual([started(), (await item(a)).retry_at], [[a, a, a], null]);
  // After as many tries as the settings allow, the ticket is set aside, the human is told, and the next ticket is taken.
  exits(3);
  view = await next();
  ticket = await item(a);
  assert.deepEqual([ticket.status, ticket.hold_kind, ticket.hold_reason], ['In Progress', 'failed', keptFailing(3)]);
  assert.deepEqual([started(), view.held, view.state], [[a, a, a, b], false, 'running']);
  assert.deepEqual([sent.at(-1).event, sent.at(-1).ticket, sent.at(-1).message], ['hold', { id: a, title: 'A', project: '' }, `Ticket #${a} is on hold. ${keptFailing(3)}`]);
  assert.equal(sent.at(-1).text, `BotTheBuilder: ${sent.at(-1).message}`);

  // A question and a ticket that is ready for review are worth a message too.
  await agent('POST', `/items/${b}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${b}/question`, { question: 'CSV or JSON?' });
  assert.deepEqual([sent.at(-1).event, sent.at(-1).message], ['question', `Ticket #${b} "B" needs your answer: CSV or JSON?`]);
  await human('POST', `/api/items/${b}/comments`, { body: 'CSV.' });
  await agent('POST', `/items/${b}/step`, { step: 0, output: 'plan' });
  await agent('POST', `/items/${b}/step`, { step: 1, output: 'built' });
  await agent('POST', `/items/${b}/review`, GOOD_REVIEW);
  assert.deepEqual([sent.at(-1).event, sent.at(-1).message], ['review', `Ticket #${b} "B" is ready for your review.`]);
  exits();
  await next();
  // Only the events that are switched on are sent.
  await human('PATCH', '/api/harness/config', { notify_events: ['stopped'] });
  const quiet = sent.length;

  // Ordinary failures (exit code 1): each sets its own ticket aside and the next ticket is taken...
  await human('POST', `/api/items/${a}/resume`);
  await next();
  assert.equal(started().at(-1), a);
  const more = [];
  for (const title of ['C', 'D']) {
    exits(1);
    more.push(await itemIn('To Do', { title }));
    view = await next();
    assert.deepEqual([started().at(-1), view.held], [more.at(-1), false], title);
    await agent('POST', `/items/${more.at(-1)}/claim`, { agent: 'aider' });
  }
  // ...until three runs in a row have failed. Then something else is wrong, and everything stops for the human to look.
  exits(1);
  const e = await itemIn('To Do', { title: 'E' });
  view = await next();
  assert.deepEqual([view.held, view.holds.map((hold) => hold.id), started().at(-1)], [true, [a, ...more], more.at(-1)]);
  assert.match(view.held_reason, /^The last 3 harness runs all failed, so nothing more is started\./);
  assert.deepEqual([sent.length, sent.at(-1).event, sent.at(-1).ticket, sent.at(-1).message], [quiet + 1, 'stopped', null, view.held_reason], 'the holds were not announced, the stop is');
  await next();
  await next();
  assert.deepEqual([sent.length, started().includes(e)], [quiet + 1, false], 'said once, and nothing started');
  // Start is the human's answer to it.
  view = (await human('POST', '/api/harness/start')).data;
  assert.deepEqual([view.held, view.held_reason, started().at(-1)], [false, null, e]);


  // A stop by the human holds everything too, but is nothing to notify them about.
  await human('POST', '/api/harness/stop');
  view = await next();
  assert.deepEqual([view.held, view.stopped, sent.length], [true, true, quiet + 1]);

  // A notification that cannot be sent holds nothing up; the status says so.
  await human('PATCH', '/api/harness/config', { notify_events: NOTIFY_EVENTS });
  notifierFails = true;
  await agent('POST', `/items/${e}/claim`, { agent: 'aider' });
  assert.equal((await agent('POST', `/items/${e}/question`, { question: 'Which colour?' })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await human('GET', '/api/harness')).data.notify_error, 'The last notification could not be sent: HTTP 500');
  const failedTest = await human('POST', '/api/harness/notify-test');
  assert.deepEqual([failedTest.status, failedTest.data.error], [502, 'The notification could not be sent: HTTP 500']);
  // Removing the address switches notifications off.
  assert.equal((await human('PATCH', '/api/harness/config', { notify_url: '' })).data.notify_url_set, false);

  // With retries switched off, provider trouble sets the ticket aside at once.
  await human('PATCH', '/api/harness/config', { retry_limit: 0 });
  await human('POST', `/api/items/${e}/comments`, { body: 'Blue.' });
  await human('POST', '/api/harness/start');
  exits(3);
  await next();
  assert.equal((await item(e)).hold_reason, keptFailing(1));

  // If the server is restarted, what it remembers is gone, but the records are not: a container whose failure
  // was dealt with (its ticket is on hold) is no reason to hold everything again.
  const failedBefore = { state: 'exited', exit_code: 3, started_at: '2026-12-03T09:00:00Z', finished_at: '2026-12-03T09:01:00Z' };
  const leftover = Object.assign(fakeLauncher(failedBefore), { starts: [] });
  const restarted = createHarnessControl({ db, token: TOKEN, launcher: leftover, now: () => clock });
  assert.equal((await restarted.tick()).held, false, 'the last run in that container failed, and its ticket was set aside for it');
  // One that was killed or stopped, or that has no such record, still is.
  const killed = createHarnessControl({ db, token: TOKEN, launcher: fakeLauncher({ ...failedBefore, exit_code: 137 }), now: () => clock });
  assert.equal((await killed.tick()).held, true);
});

test('harness starts by itself when To Do has tickets, and only one at a time', async (t) => {
  const launcher = fakeLauncher();
  let clock = 1_000_000;
  const { human, itemIn, harness } = await start(t, { launcher, now: () => clock });

  await itemIn('Backlog');
  await itemIn('Done');
  assert.equal((await harness.tick()).state, 'idle');
  assert.deepEqual(launcher.calls, [], 'nothing in To Do: nothing is started');

  const archived = await itemIn('To Do');
  await human('POST', `/api/items/${archived}/archive`);
  await harness.tick();
  assert.deepEqual(launcher.calls, [], 'an archived To Do ticket does not count');

  await itemIn('To Do');
  const view = await harness.tick();
  assert.deepEqual(launcher.calls, [`start ${TOKEN}`], 'started, with the agent token');
  assert.deepEqual([view.configured, view.state, view.todo, view.auto_start, view.held], [true, 'running', 1, true, false]);

  clock += 60_000;
  await harness.tick();
  await harness.tick();
  assert.equal(launcher.calls.length, 1, 'while it runs, no second harness is started');

  // It finished its one ticket and exited cleanly; the next ticket gets a new start, but not in a tight loop.
  await runFinished({ human, itemIn }, launcher);
  clock += 1_000;
  await harness.tick();
  assert.equal(launcher.calls.length, 2);
  await runFinished({ human, itemIn }, launcher);
  clock += 2_000;
  await harness.tick();
  assert.equal(launcher.calls.length, 2, 'not again within 5 seconds of the last start');
  clock += 5_000;
  await harness.tick();
  assert.equal(launcher.calls.length, 3, 'a harness that finished its ticket is replaced by a new one for the next ticket');
});

test('harness stays stopped after an error or a manual stop until Start is pressed', async (t) => {
  const launcher = fakeLauncher({ state: 'exited', exit_code: 1 });
  let clock = 0;
  const { human, itemIn, harness } = await start(t, { launcher, now: () => clock });
  await itemIn('To Do');

  for (let i = 0; i < 3; i++) {
    clock += 60_000;
    const view = await harness.tick();
    assert.deepEqual([view.state, view.exit_code, view.held], ['exited', 1, true]);
  }
  assert.deepEqual(launcher.calls, [], 'a failed harness is never restarted automatically');

  const started = await human('POST', '/api/harness/start');
  assert.equal(started.status, 200);
  assert.deepEqual([started.data.state, started.data.held], ['running', false]);
  assert.deepEqual(launcher.calls, [`start ${TOKEN}`]);

  const stopped = await human('POST', '/api/harness/stop');
  assert.deepEqual([stopped.data.state, stopped.data.stopped, stopped.data.held], ['exited', true, true]);
  clock += 60_000;
  await harness.tick();
  assert.equal(launcher.calls.filter((call) => call.startsWith('start')).length, 1, 'no automatic restart after a manual stop');

  // Other states that must never lead to a start.
  for (const state of ['starting', 'running', 'unknown']) {
    launcher.state = { state, exit_code: null };
    clock += 60_000;
    await harness.tick();
  }
  assert.equal(launcher.calls.filter((call) => call.startsWith('start')).length, 1);
});

test('harness auto-start can be switched off; routes validate input and report launcher trouble', async (t) => {
  const launcher = fakeLauncher();
  let clock = 0;
  const { human, itemIn, harness } = await start(t, { launcher, now: () => clock });
  await itemIn('To Do');

  assert.equal((await human('POST', '/api/harness/auto-start', { enabled: 'no' })).status, 422);
  const off = await human('POST', '/api/harness/auto-start', { enabled: false });
  assert.deepEqual([off.status, off.data.auto_start], [200, false]);
  clock += 60_000;
  await harness.tick();
  assert.deepEqual(launcher.calls, [], 'auto-start off: tickets wait');
  assert.equal((await human('GET', '/api/harness')).data.auto_start, false);
  assert.equal((await human('POST', '/api/harness/start')).data.state, 'running', 'manual start still works');
  assert.equal((await human('POST', '/api/harness/auto-start', { enabled: true })).data.auto_start, true);

  const logs = await human('GET', '/api/harness/logs?tail=50');
  assert.deepEqual([logs.status, logs.data], [200, 'last 50 lines']);
  assert.match(logs.headers.get('content-type'), /^text\/plain/);
  assert.equal((await human('GET', '/api/harness/logs')).data, 'last 200 lines');
  for (const tail of ['0', '5001', 'abc', '1.5']) assert.equal((await human('GET', `/api/harness/logs?tail=${tail}`)).status, 422, tail);

  launcher.fail = true;
  assert.equal((await harness.tick()).state, 'unreachable');
  const failed = await human('POST', '/api/harness/start');
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /launcher did not answer/);
});

test('a harness that gave up before it had taken its ticket holds up nothing: the ticket is started again', async (t) => {
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-05T10:00:00Z');
  const { human, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = (seconds = 60) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  const id = await itemIn('To Do', { title: 'A' });
  await next();
  assert.equal(launcher.starts.length, 1);
  // The board was being restarted: the harness could not reach it, waited, and gave up with the exit code for
  // "this may pass", without ever having claimed the ticket.
  launcher.state = { state: 'exited', exit_code: 3 };
  await next();
  const view = await next();
  const ticket = (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual([ticket.status, ticket.hold_reason, view.held], ['To Do', null, false], 'nothing is on hold, and nothing is held up');
  assert.ok(launcher.starts.length >= 2, 'the ticket was started again');
  assert.equal(Number(launcher.starts.at(-1).env.HARNESS_TICKET), id);
  // Any other failure before the ticket was taken still stops everything, as before: that is not one ticket's trouble.
  launcher.state = { state: 'exited', exit_code: 1 };
  await next();
  assert.equal((await next()).held, true);
});

test('the supervisor does one thing at a time: a tick that comes due during another is left out, Start and Stop wait their turn, and a run is settled once', async (t) => {
  const launcher = slowLauncher();
  const pending = Symbol('pending');
  const rightNow = (promise) => Promise.race([promise, new Promise((resolve) => setImmediate(() => resolve(pending)))]);
  const until = async (condition) => {
    for (let tries = 0; tries < 500 && !condition(); tries++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(condition(), 'waited in vain');
  };
  const moment = () => new Promise((resolve) => setTimeout(resolve, 40));

  let clock = 1_000_000;
  const { human, agent, itemIn, harness, db } = await start(t, { launcher, now: () => clock });
  const id = await itemIn('To Do');
  await harness.tick();
  assert.equal((await agent('POST', `/items/${id}/claim`, { agent: 'aider' })).status, 200);
  assert.deepEqual(db.openRuns().map((run) => run.item_id), [id], 'a container is at work on the ticket');

  // Its step fails in a way that may pass (exit code 3), and the launcher takes its time to say so.
  launcher.fake.state = { state: 'exited', exit_code: 3 };
  clock += 60_000;
  launcher.slow = true;
  launcher.asked.length = 0;
  const first = harness.tick();
  // The timer fires again and again while that tick waits for the launcher: those ticks are left out.
  const second = harness.tick();
  const third = harness.tick();
  assert.notEqual(await rightNow(second), pending, 'a tick that is left out answers at once, with what is known');
  assert.notEqual(await rightNow(third), pending);
  assert.equal(await rightNow(first), pending);
  assert.deepEqual(launcher.asked, ['status'], 'and asks the launcher nothing');
  // The human presses Start meanwhile. That is not left out, but it does not begin before the tick is through.
  const pressed = human('POST', '/api/harness/start');
  await moment();
  assert.deepEqual(launcher.asked, ['status'], 'Start waits for its turn');
  assert.notEqual(await rightNow(harness.tick()), pending, 'ticks that come due while Start waits are left out as well');
  const [viewed, started] = await launcher.drain(Promise.all([first, pressed]));
  launcher.slow = false;

  assert.deepEqual(launcher.asked, ['status', 'logs', 'status', 'start'], 'first the whole tick, then the whole Start');
  assert.equal(launcher.most, 1, 'never two requests to the launcher at once');
  // The tick settled the run that ended: one retry is counted, not two. Start, after it, found nothing left to record.
  assert.equal(viewed.retrying[0].retries, 1);
  assert.equal(db.getItem(id).retries, 1, 'the retry was counted once');
  assert.deepEqual(db.listRuns(id).map((run) => [run.outcome, run.exit_code]), [['failed', 3], [null, null]], 'the run was recorded once, and Start began the next');
  assert.equal(started.status, 200);
  assert.equal(launcher.fake.starts.length, 2);

  // Stop takes its turn in the same way, and what goes wrong in one piece of work does not hold up the next.
  launcher.slow = true;
  launcher.asked.length = 0;
  const again = human('POST', '/api/harness/start');
  await until(() => launcher.asked.length === 1);
  const stopped = human('POST', '/api/harness/stop');
  await moment();
  assert.deepEqual(launcher.asked, ['status'], 'Stop waits for its turn');
  launcher.fake.fail = true; // the launcher goes away while Start waits for it
  launcher.letThrough();
  const failed = await again;
  assert.deepEqual([failed.status, /launcher did not answer/.test(failed.data.error)], [502, true]);
  await until(() => launcher.asked.includes('stop'));
  launcher.fake.fail = false;
  const halted = await launcher.drain(stopped);
  assert.deepEqual([halted.status, halted.data.stopped], [200, true], 'Stop ran after Start, although Start had failed');
  assert.deepEqual(launcher.asked, ['status', 'stop', 'logs']);
  assert.equal(launcher.most, 1);
  launcher.slow = false;
  assert.deepEqual(db.listRuns(id).map((run) => run.outcome), ['failed', 'stopped']);
  assert.equal((await harness.tick()).held, true, 'and the next tick runs as usual');
});

test('a harness container that hangs is stopped from outside after three time limits and ten minutes, and its ticket is put on hold', async (t) => {
  const MINUTE = 60_000;
  // One container at a time, as by default.
  const launcher = fakeLauncher();
  const told = [];
  let clock = 1_000_000;
  const { human, agent, itemIn, harness, db } = await start(t, { launcher, now: () => clock, notifier: async (url, payload) => told.push(payload.message) });
  await human('PATCH', '/api/harness/config', { timeout_minutes: 20, notify_url: 'http://127.0.0.1:9/hook' });
  const after = (minutes) => {
    clock += minutes * MINUTE;
    return harness.tick();
  };
  const stops = () => launcher.calls.filter((call) => call === 'stop').length;
  const id = await itemIn('To Do', { title: 'Hangs' });
  const other = await itemIn('To Do', { title: 'Waits its turn' });
  await after(1);
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });

  // The script in the container hangs: it reports nothing and does not end. 3 x 20 + 10 minutes are allowed.
  let view = await after(69);
  assert.deepEqual([view.state, stops(), db.getItem(id).hold_reason], ['running', 0, null], 'within the time, it is left alone');
  view = await after(2);
  assert.equal(stops(), 1, 'beyond it, the container is stopped through the launcher');
  const reason = 'The harness container for its step 1 (Plan) was still running after 70 minutes, although a step has 20: it hung.';
  const held = (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual([held.status, held.claimed_by, held.hold_kind, held.hold_reason], ['In Progress', 'aider', 'timeout', reason]);
  assert.deepEqual([held.comments.at(-1).author, /^\*\*On hold: the harness container for step 1 \(Plan\) did not come to an end\*\*\n\nIt was still running after 70 minutes\. The time limit of a step is 20 minutes \(in the harness settings\), and no working step takes 3 times that\. The container was stopped\. .* Press \*\*Resume\*\* in the ticket to have the step run again\.$/.test(held.comments.at(-1).body)], ['BotTheBuilder', true]);
  assert.deepEqual(held.runs.map((run) => [run.outcome, run.exit_code, run.has_log]), [['stopped', 143, true]], 'the run is recorded, with what the container printed');
  assert.deepEqual(told, [`Ticket #${id} is on hold. ${reason}`], 'and the human is told');
  // It was the harness that stopped it, for a reason that is dealt with: the others go on.
  assert.deepEqual([view.held, view.holds.map((entry) => [entry.id, entry.kind])], [false, [[id, 'timeout']]]);
  view = await after(1);
  assert.deepEqual([view.state, launcher.starts.at(-1).env.HARNESS_TICKET], ['running', String(other)]);
  await agent('POST', `/items/${other}/claim`, { agent: 'aider' });
  await human('POST', `/api/items/${other}/move`, { status: 'Done' });
  launcher.state = { state: 'exited', exit_code: 0 };
  // Resumed, the step is run again, with the full time once more.
  assert.equal((await human('POST', `/api/items/${id}/resume`)).status, 200);
  view = await after(1);
  assert.deepEqual([view.state, launcher.starts.at(-1).env.HARNESS_TICKET, stops()], ['running', String(id), 1]);
  view = await after(60);
  assert.equal(stops(), 1);
  await human('POST', `/api/items/${id}/move`, { status: 'Done' });
  launcher.state = { state: 'exited', exit_code: 0 };
  await after(1);

  // A container that hangs before it has taken its ticket: the ticket stays in To Do, and no second container is
  // sent after the first by itself.
  const untaken = await itemIn('To Do', { title: 'Never taken' });
  await after(1);
  const startsBefore = launcher.starts.length;
  assert.equal(launcher.starts.at(-1).env.HARNESS_TICKET, String(untaken));
  view = await after(71);
  assert.equal(stops(), 2);
  assert.deepEqual([view.state, view.detail], ['needs_config', `The harness container for ticket #${untaken} was still running after 70 minutes without having taken the ticket, and was stopped. Check the Log, then press Start to try again.`]);
  assert.deepEqual([db.getItem(untaken).status, db.listRuns(untaken).map((run) => run.outcome)], ['To Do', ['stopped']]);
  await after(5);
  await after(5);
  assert.equal(launcher.starts.length, startsBefore);
  assert.equal((await human('POST', '/api/harness/start')).status, 200, 'Start tries again');
  assert.equal(launcher.starts.length, startsBefore + 1);
  await human('POST', `/api/items/${untaken}/move`, { status: 'Backlog' });
  launcher.state = { state: 'exited', exit_code: 0 };
  await after(1);

  // A planning run that hangs fails its plan, with the reason.
  const plan = (await human('POST', '/api/plans', { goal: 'Export the board', project: 'alpha' })).data;
  await after(1);
  assert.equal(db.getPlan(plan.id).status, 'running');
  await after(69);
  assert.equal(db.getPlan(plan.id).status, 'running');
  view = await after(2);
  assert.deepEqual([db.getPlan(plan.id).status, db.getPlan(plan.id).error, stops()], ['failed', 'The planning run was still going after 70 minutes, although the time limit is 20 minutes: it hung, and was stopped. Press "Try Again" to have the tickets written again.', 3]);
  assert.equal(view.held, false);
});

test('with several containers at work, only the one that hangs is stopped and its ticket put on hold; the others go on', async (t) => {
  const MINUTE = 60_000;
  const launcher = parallelLauncher(2);
  let clock = 1_000_000;
  const { human, agent, itemIn, harness, db } = await start(t, { launcher, now: () => clock });
  await human('PATCH', '/api/harness/config', { timeout_minutes: 20, max_parallel: 2 });
  const after = (minutes) => {
    clock += minutes * MINUTE;
    return harness.tick();
  };
  const hangs = await itemIn('To Do', { title: 'Hangs' });
  await after(1);
  await agent('POST', `/items/${hangs}/claim`, { agent: 'aider' });
  const works = await itemIn('To Do', { title: 'Still within its time' });
  await after(50);
  await agent('POST', `/items/${works}/claim`, { agent: 'aider' });
  assert.deepEqual(launcher.slots.map((slot) => [slot.state, slot.ticket]), [['running', hangs], ['running', works]]);

  let view = await after(21); // 71 minutes for the first, 21 for the second
  assert.deepEqual(launcher.calls, ['stop 0'], 'the container that hangs is stopped, and only that one');
  assert.deepEqual(launcher.slots.map((slot) => [slot.state, slot.ticket]), [['exited', hangs], ['running', works]], 'the one within its time is still at work');
  const item = (await human('GET', `/api/items/${hangs}`)).data;
  assert.equal(item.hold_kind, 'timeout', 'its ticket is on hold, and says why');
  assert.match(item.comments.at(-1).body, /The container was stopped\./);
  assert.deepEqual([item.runs.map((run) => [run.outcome, run.exit_code]), view.workers.map((entry) => entry.id)], [[['stopped', 143]], [works]]);
  await after(5);
  assert.equal((await human('GET', `/api/items/${hangs}`)).data.comments.filter((comment) => /^\*\*On hold/.test(comment.body)).length, 1, 'said once');
  assert.deepEqual(launcher.calls, ['stop 0'], 'and stopped once');

  // The other container comes to its end by itself.
  await agent('POST', `/items/${works}/step`, { step: 0, output: 'Planned.' });
  launcher.exit(1);
  view = await after(1);
  assert.deepEqual(launcher.calls, ['stop 0']);
  assert.deepEqual(db.listRuns(works).map((run) => run.outcome).slice(0, 1), ['done'], 'the run that was within its time ended by itself, as done');
  assert.equal(view.held, false, 'and the harness goes on');
  view = await after(1);
  assert.deepEqual([view.state, launcher.starts.at(-1).env.HARNESS_TICKET], ['running', String(works)], 'with the next step of the other ticket');
});

test('without a launcher the harness is reported as not configured', async (t) => {
  const { human, itemIn, harness } = await start(t);
  await itemIn('To Do');
  await harness.tick();
  const view = (await human('GET', '/api/harness')).data;
  assert.deepEqual([view.configured, view.state, view.todo], [false, 'not_configured', 1]);
  for (const path of ['/api/harness/start', '/api/harness/stop']) {
    const res = await human('POST', path);
    assert.equal(res.status, 409, path);
    assert.match(res.data.error, /LAUNCHER_URL is not set/);
  }
  assert.equal((await human('GET', '/api/harness/logs')).status, 409);
  assert.equal((await human('GET', '/api/harness/config')).status, 409);
  assert.equal((await human('PATCH', '/api/harness/config', { model: 'x' })).status, 409);
  assert.equal((await human('POST', '/api/harness/repos', { name: 'x' })).status, 409);
});

test('one ticket is worked on at a time unless the setting allows more; then each has a harness container of its own', async (t) => {
  const launcher = parallelLauncher(3);
  let clock = 1_000_000;
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = () => {
    clock += 60_000;
    return harness.tick();
  };
  const started = () => launcher.starts.map((payload) => [payload.slot, Number(payload.env.HARNESS_TICKET)]);
  const report = (id, step) => agent('POST', `/items/${id}/step`, { step, output: 'done' });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'Plan it.' }, { name: 'Build', kind: 'code', prompt: 'Build it.' }] });
  const a = await itemIn('To Do', { title: 'A' });
  const b = await itemIn('To Do', { title: 'B' });
  const c = await itemIn('To Do', { title: 'C' });

  // The default is one at a time, whatever the launcher could run.
  let config = (await human('GET', '/api/harness/config')).data;
  assert.deepEqual([config.max_parallel, config.max_parallel_limit], [1, 3]);
  await next();
  await next();
  assert.deepEqual(started(), [[0, a]], 'one ticket, one container, although two more tickets wait');

  // The setting is a whole number within what this installation runs at most.
  for (const bad of [0, 4, 1.5, '2', null]) {
    const refused = await human('PATCH', '/api/harness/config', { max_parallel: bad });
    assert.equal(refused.status, 422, JSON.stringify(bad));
    assert.match(refused.data.error, /from 1 to 3.*HARNESS_MAX_PARALLEL/);
  }
  config = (await human('PATCH', '/api/harness/config', { max_parallel: 2 })).data;
  assert.equal(config.max_parallel, 2);

  // Two at a time: the second ticket gets a container of its own beside the first; the third waits.
  let view = await next();
  assert.deepEqual(started(), [[0, a], [1, b]]);
  assert.deepEqual([view.state, view.max_parallel, view.todo], ['running', 2, 3]);
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${b}/claim`, { agent: 'aider' });
  view = await next();
  assert.deepEqual(started().length, 2, 'two tickets are under way, so the third is not started');
  assert.deepEqual(view.workers.map((worker) => [worker.id, worker.slot, worker.step_name]), [[a, 0, 'Plan'], [b, 1, 'Plan']]);
  assert.equal(view.working.id, a);

  // Each container's log can be read on its own.
  assert.equal((await human('GET', '/api/harness/logs?slot=1')).data, 'log of slot 1');
  assert.equal((await human('GET', '/api/harness/logs')).data, 'log of slot 0', 'without a slot: the first one that is at work');
  for (const slot of ['x', '-1', '1.5', '64']) assert.equal((await human('GET', `/api/harness/logs?slot=${slot}`)).status, 422, slot);

  // A's first step ends: its next step takes the free container, ahead of the ticket in To Do.
  await report(a, 0);
  launcher.exit(0);
  view = await next();
  assert.deepEqual(started().at(-1), [0, a]);
  assert.deepEqual(view.workers.map((worker) => [worker.id, worker.slot, worker.step_name]), [[a, 0, 'Build'], [b, 1, 'Plan']]);

  // A is handed over for review: now there is room for the third ticket.
  await report(a, 1);
  await agent('POST', `/items/${a}/review`, GOOD_REVIEW);
  launcher.exit(0);
  await next();
  assert.deepEqual(started().at(-1), [0, c]);
  await agent('POST', `/items/${c}/claim`, { agent: 'aider' });
  const runsOf = async (id) => (await human('GET', `/api/items/${id}`)).data.runs.map((run) => [run.slot, run.step_name, run.outcome]);
  assert.deepEqual(await runsOf(a), [[0, 'Plan', 'done'], [0, 'Build', 'done']]);
  assert.deepEqual(await runsOf(b), [[1, 'Plan', null]], 'every run says which container did it; this one is still at work');

  // One container fails: its ticket is set aside, and the other ticket goes on with its next step.
  launcher.exit(1, 1);
  await report(c, 0);
  launcher.exit(0);
  view = await next();
  assert.deepEqual([started().length, started().at(-1), view.held, view.holds.map((hold) => [hold.id, hold.kind])], [5, [0, c], false, [[b, 'failed']]]);
  assert.deepEqual(await runsOf(b), [[1, 'Plan', 'failed']]);
  // Resumed by the human, the failed step is tried again beside it, in the container that is free.
  await human('POST', `/api/items/${b}/resume`);
  view = await next();
  assert.deepEqual([started().length, started().at(-1), view.holds], [6, [1, b], []]);

  // Lowering the setting stops nothing; it only keeps new containers from being started while too many run.
  await human('PATCH', '/api/harness/config', { max_parallel: 1 });
  const cSlot = started().at(-1)[1] === c ? started().at(-1)[0] : started().at(-2)[0];
  await report(c, 1);
  await agent('POST', `/items/${c}/review`, GOOD_REVIEW);
  launcher.exit(cSlot);
  const d = await itemIn('To Do', { title: 'D' });
  await next();
  assert.deepEqual([started().length, launcher.calls.includes('stop')], [6, false], 'B is still at work, and one at a time is the rule again');
  await report(b, 0);
  launcher.exit(1 - cSlot);
  await next();
  assert.deepEqual([started().length, started().at(-1)[1]], [7, b], 'B goes on with its next step before D is taken');
  assert.equal((await human('GET', `/api/items/${d}`)).data.status, 'To Do');

  // Stop ends every container that is running.
  await human('PATCH', '/api/harness/config', { max_parallel: 3 });
  await next();
  assert.equal(started().at(-1)[1], d);
  view = (await human('POST', '/api/harness/stop')).data;
  assert.deepEqual([view.state, view.stopped, view.held], ['exited', true, true]);
  assert.deepEqual(launcher.slots.filter((slot) => slot.stopped).length, 2);
});
