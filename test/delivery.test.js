// How finished work is delivered: the merge on the move to Done, pull requests and issues on GitHub (a stand-in
// for its API), and reading the changes of a ticket.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { openDb } from '../db.js';
import { GOOD_REVIEW, start, fakeLauncher } from './helpers.js';

/** Stands in for the GitHub REST API: answers from `routes` ("METHOD /path" -> body or function) and records what it was asked. */
async function fakeGitHub(t, routes) {
  const hub = { calls: [], routes };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const key = `${req.method} ${req.url.split('?')[0]}`;
    hub.calls.push({ key, url: req.url, body, auth: req.headers.authorization, agent: req.headers['user-agent'] });
    const route = hub.routes[key];
    const answer = typeof route === 'function' ? route(body, req.url) : route;
    if (answer === undefined) return res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Not Found' }));
    const status = answer?.__status ?? (req.method === 'POST' ? 201 : 200);
    return res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer?.__body ?? answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  hub.url = `http://127.0.0.1:${server.address().port}`;
  return hub;
}

test('moving a ticket to Done merges its branch, and the ticket stays put if that fails', async (t) => {
  const launcher = fakeLauncher();
  const { human, agent, itemIn, harness } = await start(t, { launcher });
  await human('PATCH', '/api/harness/config', { repo: 'alpha', base_branch: 'develop' });
  assert.equal((await human('GET', '/api/harness/config')).data.merge_on_done, true, 'on unless switched off');
  assert.equal((await human('PATCH', '/api/harness/config', { merge_on_done: 'yes' })).status, 422);
  /** A ticket the agent worked on and submitted, now waiting in Review. */
  const reviewed = async () => {
    const id = await itemIn('To Do');
    await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
    const res = await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
    assert.deepEqual([res.data.work_repo, res.data.merged_at], ['alpha', null], 'where the work was done is remembered with the ticket');
    return id;
  };

  // Approving delivers: the branch of exactly this ticket, in the repository it was worked on.
  const first = await reviewed();
  await human('PATCH', '/api/harness/config', { repo: 'beta' }); // the human has moved on to another project meanwhile
  const done = await human('POST', `/api/items/${first}/move`, { status: 'Done' });
  assert.equal(done.status, 200);
  assert.deepEqual(launcher.merges, [{ repo: 'alpha', ticket: first, base: 'develop' }]);
  assert.equal(done.data.status, 'Done');
  assert.ok(!Number.isNaN(Date.parse(done.data.merged_at)));
  const detail = (await human('GET', `/api/items/${first}`)).data;
  assert.deepEqual([detail.comments.at(-1).author, detail.comments.at(-1).body], ['BotTheBuilder', `Merged the branch \`botthebuilder/${first}-some-title\` into \`develop\` in the repository "alpha". The work is now on \`develop\`.`]);
  await human('PATCH', '/api/harness/config', { repo: 'alpha' });

  // Moving it around afterwards does not merge again.
  await human('POST', `/api/items/${first}/move`, { status: 'Review' });
  await human('POST', `/api/items/${first}/move`, { status: 'Done' });
  assert.equal(launcher.merges.length, 1);

  // If the merge is refused (a conflict, say), the ticket is not done.
  const second = await reviewed();
  launcher.mergeRefuse = 'The branch botthebuilder/2-x conflicts with develop and could not be merged. Nothing was changed.';
  const refused = await human('POST', `/api/items/${second}/move`, { status: 'Done' });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error, `The branch of ticket #${second} could not be merged: The branch botthebuilder/2-x conflicts with develop and could not be merged. Nothing was changed. (so the ticket was not moved to Done).`);
  assert.equal(refused.data.conflict, undefined, 'an ordinary refusal');
  // A refusal because of a conflict says so, on both routes, so that the board can offer to send the ticket back to the agent.
  launcher.mergeConflict = true;
  assert.deepEqual([(await human('POST', `/api/items/${second}/move`, { status: 'Done' })).data.conflict, (await human('POST', `/api/items/${second}/merge`)).data.conflict], [true, true]);
  launcher.mergeConflict = false;
  assert.deepEqual([(await human('GET', `/api/items/${second}`)).data.status, (await human('GET', `/api/items/${second}`)).data.merged_at], ['Review', null]);
  launcher.fail = true;
  assert.equal((await human('POST', `/api/items/${second}/move`, { status: 'Done' })).status, 502, 'nor if the launcher cannot be reached');
  launcher.fail = false;
  assert.equal((await human('POST', `/api/items/${second}/move`, { status: 'Backlog' })).status, 200, 'other moves are not affected');
  await human('POST', `/api/items/${second}/move`, { status: 'Review' });
  launcher.mergeRefuse = null;
  assert.equal((await human('POST', `/api/items/${second}/move`, { status: 'Done' })).data.status, 'Done');

  // A ticket whose branch is gone (merged by hand, perhaps) is simply done.
  const third = await reviewed();
  launcher.mergeFinds = false;
  const plain = await human('POST', `/api/items/${third}/move`, { status: 'Done' });
  assert.deepEqual([plain.status, plain.data.status, plain.data.merged_at], [200, 'Done', null]);
  launcher.mergeFinds = true;

  // A ticket the agent never submitted has nothing to deliver, so nothing is asked.
  const byHand = await itemIn('Review');
  const before = launcher.merges.length;
  assert.equal((await human('POST', `/api/items/${byHand}/move`, { status: 'Done' })).data.status, 'Done');
  assert.equal(launcher.merges.length, before);

  // A rejected ticket that is submitted again is new work, and is delivered again.
  await human('POST', `/api/items/${first}/move`, { status: 'To Do' });
  await agent('POST', `/items/${first}/claim`, { agent: 'aider' });
  assert.equal((await agent('POST', `/items/${first}/review`, GOOD_REVIEW)).data.merged_at, null);
  await human('POST', `/api/items/${first}/move`, { status: 'Done' });
  assert.deepEqual(launcher.merges.at(-1), { repo: 'alpha', ticket: first, base: 'develop' });

  // Switched off: Done does not merge; the human can still do it from the ticket.
  await human('PATCH', '/api/harness/config', { merge_on_done: false });
  const fourth = await reviewed();
  const count = launcher.merges.length;
  assert.deepEqual([(await human('POST', `/api/items/${fourth}/move`, { status: 'Done' })).data.merged_at, launcher.merges.length], [null, count]);
  const manual = await human('POST', `/api/items/${fourth}/merge`);
  assert.equal(manual.status, 200);
  assert.ok(manual.data.merged_at);
  assert.equal(manual.data.comments.at(-1).author, 'BotTheBuilder');
  launcher.mergeFinds = false;
  const nothing = await human('POST', `/api/items/${fourth}/merge`);
  assert.equal(nothing.status, 409);
  assert.match(nothing.data.error, /No branch of ticket #\d+ was found in the repository "alpha"/);
  launcher.mergeFinds = true;
  assert.equal((await human('POST', `/api/items/${await itemIn('To Do')}/merge`)).status, 409, 'only for tickets in Review or Done');
  assert.equal((await agent('POST', `/items/${fourth}/merge`)).status, 404, 'the agent API cannot merge');
  assert.ok(harness.mergesOnDone() === false);
});

test('without a launcher, tickets move to Done as before', async (t) => {
  const { human, agent, itemIn } = await start(t);
  const id = await itemIn('To Do');
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  const done = await human('POST', `/api/items/${id}/move`, { status: 'Done' });
  assert.deepEqual([done.status, done.data.status, done.data.merged_at], [200, 'Done', null]);
  assert.equal((await human('POST', `/api/items/${id}/merge`)).status, 409);
});

test('a project can deliver by pull request: the branch is pushed, the pull request opened, and its checks, reviews and merge followed', async (t) => {
  const pull = { number: 12, html_url: 'https://github.com/octo/proj/pull/12', state: 'open', merged: false, head: { sha: 'c0ffee1' }, base: { ref: 'main' } };
  let checks = [];
  let reviews = [];
  let open = [];
  const hub = await fakeGitHub(t, {
    'GET /repos/octo/proj/pulls': () => open,
    'POST /repos/octo/proj/pulls': (body) => {
      open = [pull];
      return { ...pull, title: body.title };
    },
    'GET /repos/octo/proj/pulls/12': () => pull,
    'GET /repos/octo/proj/commits/c0ffee1/check-runs': () => ({ check_runs: checks }),
    'GET /repos/octo/proj/pulls/12/reviews': () => reviews,
    'GET /repos/octo/proj/pulls/12/comments': () => [
      { pull_request_review_id: 77, path: 'export.js', line: 14, body: 'Quote fields that contain a comma.' },
      { pull_request_review_id: 5, path: 'old.js', line: 1, body: 'From an earlier review.' },
    ],
    'PUT /repos/octo/proj/pulls/12/merge': () => ({ merged: true }),
  });
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-03T10:00:00Z');
  const { human, agent, harness, db } = await start(t, { launcher, now: () => clock, githubApi: hub.url });
  const next = (seconds = 61) => {
    clock += seconds * 1000;
    return harness.tick();
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Build', kind: 'code', prompt: 'b' }] });
  await human('POST', '/api/harness/auto-start', { enabled: false });

  // The settings: how to deliver (shared, or per project), and the token, which is stored and never shown.
  assert.equal((await human('PATCH', '/api/harness/config', { delivery: 'email' })).status, 422);
  assert.equal((await human('PATCH', '/api/harness/config', { github_token: 'two words' })).status, 422);
  assert.equal((await human('PATCH', '/api/harness/config', { pr_ci_reject: 'yes' })).status, 422);
  const config = (await human('PATCH', '/api/harness/config', { github_token: 'ghp_secretsecretsecret', base_branch: 'main' })).data;
  assert.deepEqual([config.delivery, config.github_token_set, config.pr_ci_reject, JSON.stringify(config).includes('ghp_secret')], ['merge', true, false, false]);
  assert.equal((await human('PATCH', '/api/projects/alpha/settings', { delivery: 'fax' })).status, 422);
  const own = (await human('PATCH', '/api/projects/alpha/settings', { delivery: 'pr' })).data;
  assert.deepEqual([own.delivery, own.shared.delivery], ['pr', 'merge']);

  // A ticket of that project is submitted for review: its branch is pushed and a pull request opened, without anyone waiting.
  const id = (await human('POST', '/api/items', { title: 'Export as CSV', description: 'Add an export.', acceptance_criteria: '- a file is downloaded', project: 'alpha' })).data.id;
  await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/step`, { step: 0, output: 'plan' });
  await agent('POST', `/items/${id}/step`, { step: 1, output: 'built' });
  assert.equal((await agent('POST', `/items/${id}/review`, GOOD_REVIEW)).status, 200);
  await settle();
  assert.deepEqual(launcher.pushes, [{ repo: 'alpha', ticket: id, base: 'main', token: 'ghp_secretsecretsecret' }]);
  const created = hub.calls.find((call) => call.key === 'POST /repos/octo/proj/pulls');
  assert.deepEqual([created.auth, created.agent], ['Bearer ghp_secretsecretsecret', 'BotTheBuilder']);
  assert.deepEqual(created.body, { title: 'Export as CSV', head: `botthebuilder/${id}-some-title`, base: 'main', body: `Add an export.\n\n**Acceptance criteria**\n\n- a file is downloaded\n\n_Opened by BotTheBuilder for ticket #${id}._` });
  assert.match(hub.calls.find((call) => call.key === 'GET /repos/octo/proj/pulls').url, new RegExp(`head=octo%3Abotthebuilder%2F${id}-some-title`));
  let ticket = await item(id);
  assert.deepEqual(ticket.pull, { number: 12, url: pull.html_url, repo: 'octo/proj', state: 'open', ci: null, note: null, commit: `c0ffee${id}` });
  assert.deepEqual([ticket.comments.at(-1).author, ticket.comments.at(-1).body], ['BotTheBuilder', `Opened pull request #12: ${pull.html_url}`]);

  // Every minute GitHub is asked how the pull request stands. Its checks are shown on the ticket.
  checks = [{ name: 'test', status: 'in_progress', conclusion: null }];
  await next();
  assert.deepEqual([(await item(id)).pull.ci, (await item(id)).pull.note], ['pending', null]);
  const asked = hub.calls.length;
  await harness.tick();
  assert.equal(hub.calls.length, asked, 'not more often than once a minute');
  checks = [{ name: 'test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/octo/proj/runs/1', output: { summary: '2 tests failed' } }, { name: 'lint', status: 'completed', conclusion: 'success' }];
  await next();
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pull.ci, ticket.pull.note], ['Review', 'failing', 'Failing checks: test'], 'failing checks are shown; the ticket stays for the human unless they ask otherwise');

  // With the setting, failing checks send the ticket back to the agent, to start again where the code is written.
  await human('PATCH', '/api/harness/config', { pr_ci_reject: true });
  await next();
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.resume_step, ticket.pull.rejected], ['To Do', 1, 'c0ffee1']);
  assert.deepEqual([ticket.comments.at(-1).author, ticket.comments.at(-1).body], ['github', `The checks of pull request #12 (${pull.html_url}) failed on GitHub:\n\n- test (https://github.com/octo/proj/runs/1): 2 tests failed\n\nFix the code so that they pass.`]);
  // The agent fixes it and submits again: the same pull request gets the new commits.
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  assert.equal((await item(id)).pipeline_step, 1);
  await agent('POST', `/items/${id}/step`, { step: 1, output: 'fixed' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  await settle();
  assert.equal(hub.calls.filter((call) => call.key === 'POST /repos/octo/proj/pulls').length, 1, 'no second pull request');
  assert.equal((await item(id)).comments.at(-1).body, `Pushed the new commits to pull request #12: ${pull.html_url}`);
  // Checks that still fail for the same commit do not send it back a second time.
  await next();
  assert.equal((await item(id)).status, 'Review');

  // A reviewer requests changes on GitHub: that is a rejection, in the reviewer's words, with the lines they commented on.
  checks = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  reviews = [{ id: 5, state: 'COMMENTED', body: 'Looking.', user: { login: 'mona' } }, { id: 77, state: 'CHANGES_REQUESTED', body: 'Almost. One thing:', user: { login: 'mona' } }];
  await next();
  ticket = await item(id);
  assert.deepEqual([ticket.status, ticket.pull.ci, ticket.pull.review], ['To Do', 'passing', 77]);
  assert.equal(ticket.comments.at(-1).body, `Changes were requested on GitHub by mona in pull request #12 (${pull.html_url}):\n\nAlmost. One thing:\n\n- \`export.js:14\`: Quote fields that contain a comma.`);
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${id}/step`, { step: 1, output: 'quoted' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  await settle();
  await next();
  assert.equal((await item(id)).status, 'Review', 'the same review does not reject twice');

  // Done merges the pull request on GitHub, and nothing in the local repository. If GitHub refuses, the ticket stays.
  hub.routes['PUT /repos/octo/proj/pulls/12/merge'] = () => ({ __status: 405, __body: { message: 'Pull Request is not mergeable' } });
  const refused = await human('POST', `/api/items/${id}/move`, { status: 'Done' });
  assert.deepEqual([refused.status, refused.data.error], [409, 'Pull request #12 could not be merged on GitHub: GitHub answered 405: Pull Request is not mergeable']);
  assert.equal((await item(id)).status, 'Review');
  hub.routes['PUT /repos/octo/proj/pulls/12/merge'] = () => ({ merged: true });
  const done = await human('POST', `/api/items/${id}/move`, { status: 'Done' });
  assert.deepEqual([done.status, done.data.status, done.data.pull.state, Boolean(done.data.merged_at), launcher.merges.length], [200, 'Done', 'merged', true, 0]);
  assert.deepEqual(hub.calls.at(-1).body, { merge_method: 'merge' });

  // A pull request that is merged on GitHub itself moves its ticket to Done.
  const second = (await human('POST', '/api/items', { title: 'Second', project: 'alpha' })).data.id;
  await human('POST', `/api/items/${second}/move`, { status: 'To Do' });
  await agent('POST', `/items/${second}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${second}/step`, { step: 0, output: 'plan' });
  await agent('POST', `/items/${second}/step`, { step: 1, output: 'built' });
  open = [];
  await agent('POST', `/items/${second}/review`, GOOD_REVIEW);
  await settle();
  assert.equal((await item(second)).pull.number, 12);
  hub.routes['GET /repos/octo/proj/pulls/12'] = () => ({ ...pull, state: 'closed', merged: true });
  await next();
  ticket = await item(second);
  assert.deepEqual([ticket.status, ticket.pull.state, Boolean(ticket.merged_at)], ['Done', 'merged', true]);
  assert.match(ticket.comments.at(-1).body, /^Pull request #12 was merged on GitHub, so this ticket is done\. Pull `main`/);

  // When no pull request can be opened, the ticket says why, Done is refused, and the button tries again.
  const third = (await human('POST', '/api/items', { title: 'Third', project: 'alpha' })).data.id;
  await human('POST', `/api/items/${third}/move`, { status: 'To Do' });
  await agent('POST', `/items/${third}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${third}/step`, { step: 0, output: 'plan' });
  await agent('POST', `/items/${third}/step`, { step: 1, output: 'built' });
  launcher.pushRefuse = 'The remote origin of the repository is not on github.com.';
  await agent('POST', `/items/${third}/review`, GOOD_REVIEW);
  await settle();
  ticket = await item(third);
  assert.deepEqual([ticket.pull.number, ticket.pull.note], [undefined, `The branch of ticket #${third} could not be pushed to GitHub: The remote origin of the repository is not on github.com.`]);
  assert.match(ticket.comments.at(-1).body, /^No pull request was opened for this ticket: The branch of ticket/);
  const early = await human('POST', `/api/items/${third}/move`, { status: 'Done' });
  assert.deepEqual([early.status, launcher.merges.length], [409, 0], 'neither moved nor merged locally behind the back of the project\'s way of delivering');
  launcher.pushRefuse = null;
  reviews = []; // (in this stand-in every ticket gets pull request 12; its earlier review has nothing to do with this ticket)
  hub.routes['GET /repos/octo/proj/pulls/12'] = () => pull;
  const again = await human('POST', `/api/items/${third}/pr`);
  assert.deepEqual([again.status, again.data.pull.number, again.data.pull.ci], [200, 12, 'passing']);
  assert.equal((await human('POST', `/api/items/${id}/pr`)).status, 200, 'a ticket in Done can be published again too');
  const backlog = (await human('POST', '/api/items', { title: 'Not started', project: 'alpha' })).data.id;
  assert.equal((await human('POST', `/api/items/${backlog}/pr`)).status, 409);
  // GitHub's own words are passed on when it refuses.
  hub.routes['GET /repos/octo/proj/pulls'] = () => ({ __status: 401, __body: { message: 'Bad credentials' } });
  const denied = await human('POST', `/api/items/${third}/pr`);
  assert.deepEqual([denied.status, denied.data.error], [502, 'The pull request could not be opened: GitHub answered 401: Bad credentials']);

  // A project that merges locally is not touched by any of this.
  const local = (await human('POST', '/api/items', { title: 'Local', project: 'beta' })).data.id;
  await human('POST', `/api/items/${local}/move`, { status: 'To Do' });
  await agent('POST', `/items/${local}/claim`, { agent: 'aider' });
  await agent('POST', `/items/${local}/step`, { step: 0, output: 'plan' });
  await agent('POST', `/items/${local}/step`, { step: 1, output: 'built' });
  const pushesBefore = launcher.pushes.length;
  await agent('POST', `/items/${local}/review`, GOOD_REVIEW);
  await settle();
  assert.deepEqual([launcher.pushes.length, (await item(local)).pull], [pushesBefore, null]);
  assert.equal((await human('POST', `/api/items/${local}/move`, { status: 'Done' })).status, 200);
  assert.equal(launcher.merges.length, 1);

  // Without a token nothing is asked of GitHub, and publishing says what is missing.
  await human('PATCH', '/api/harness/config', { github_token: '' });
  const without = await human('POST', `/api/items/${third}/pr`);
  assert.deepEqual([without.status, /No GitHub token is stored/.test(without.data.error)], [409, true]);
});

test('a move that was decided before a wait does not undo what happened to the ticket during the wait', async (t) => {
  // The storage: with the status the caller saw, a move happens only if the item is still there.
  const store = openDb(':memory:');
  const one = store.createItem({ title: 'One' }).id;
  store.moveItem(one, 'Review');
  assert.equal(store.moveItem(one, 'Done', { from: 'To Do', comment: 'Not said.' }), false);
  assert.deepEqual([store.getItem(one).status, store.getItemDetail(one).comments.length], ['Review', 0], 'nothing is changed, and nothing is said');
  assert.equal(store.moveItem(one, 'Done', { from: 'Review', comment: 'Said.' }).status, 'Done');
  assert.equal(store.moveItem(one, 'Done', { from: 'Review' }), false, 'also when it is where it was to go, by another hand');
  assert.equal(store.moveItem(one, 'Done', { from: 'Done', index: 0 }).status, 'Done');
  assert.equal(store.moveItem(999, 'Done', { from: 'Review' }), undefined);
  assert.equal(store.moveItem(one, 'To Do').status, 'To Do', 'without it, as before');
  store.close();

  // GitHub, which answers slowly enough for something to happen meanwhile: `during` is run while it is asked.
  const pull = { number: 12, html_url: 'https://github.com/octo/proj/pull/12', state: 'open', merged: false, head: { sha: 'c0ffee1' }, base: { ref: 'main' } };
  let during = () => {};
  let reviews = [];
  let checks = [];
  const hub = await fakeGitHub(t, {
    'GET /repos/octo/proj/pulls': () => [pull],
    'GET /repos/octo/proj/pulls/12': () => {
      during();
      return pull;
    },
    'GET /repos/octo/proj/commits/c0ffee1/check-runs': () => ({ check_runs: checks }),
    'GET /repos/octo/proj/pulls/12/reviews': () => reviews,
    'GET /repos/octo/proj/pulls/12/comments': () => [],
    'PUT /repos/octo/proj/pulls/12/merge': () => {
      during();
      return { merged: true };
    },
  });
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-05T10:00:00Z');
  const { human, agent, harness, db } = await start(t, { launcher, now: () => clock, githubApi: hub.url });
  const next = () => {
    clock += 61_000;
    during = () => {};
    return harness.tick();
  };
  await human('POST', '/api/harness/auto-start', { enabled: false });
  await human('PATCH', '/api/harness/config', { github_token: 'ghp_secretsecretsecret' });
  /** A ticket in Review whose work is waiting to be delivered; with `pr`, as an open pull request. */
  const inReview = async ({ pr = false } = {}) => {
    const id = (await human('POST', '/api/items', { title: 'Work', project: 'alpha' })).data.id;
    await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
    await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
    await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
    if (pr) assert.equal((await human('POST', `/api/items/${id}/pr`)).status, 200);
    return id;
  };
  const state = (id) => {
    const item = db.getItemDetail(id);
    return [item.status, item.comments.at(-1).author, item.comments.at(-1).body];
  };

  // Moving to Done merges the branch first. While the launcher is at it, the ticket is rejected by someone else and taken again.
  let id = await inReview();
  const merge = launcher.mergeTicket;
  launcher.mergeTicket = async (payload) => {
    db.moveItem(id, 'To Do', { comment: 'Rejected in another window.' });
    db.claimItem(id, 'aider');
    return merge(payload);
  };
  await human('POST', `/api/items/${id}/notes`, { path: 'a.js', line: 1, body: 'A note.' });
  let res = await human('POST', `/api/items/${id}/move`, { status: 'Done', comment: 'Fine.' });
  assert.deepEqual([res.status, res.data.error], [409, `Item #${id} was moved to "In Progress" while this request was being worked on, so it was not moved to "Done". Its branch has been merged, though. Look at the ticket again, and move it if that is still right.`]);
  let now = db.getItemDetail(id);
  assert.deepEqual([now.status, now.claimed_by, now.comments.some((comment) => comment.body === 'Fine.')], ['In Progress', 'aider', false], 'the agent keeps the ticket it has taken');
  launcher.mergeTicket = merge;

  // The same with a pull request: Done merges it on GitHub. Meanwhile the look at GitHub has seen the merge and
  // moved the ticket to Done itself. That is where it was to go, so the move is answered as made.
  id = await inReview({ pr: true });
  during = () => {
    db.setPull(id, { state: 'merged' });
    db.moveItem(id, 'Done', { actor: 'BotTheBuilder' });
  };
  res = await human('POST', `/api/items/${id}/move`, { status: 'Done', comment: 'Thanks.' });
  assert.deepEqual([res.status, res.data.status], [200, 'Done']);
  assert.equal(db.getItemDetail(id).comments.some((comment) => comment.author === 'human' && comment.body === 'Thanks.'), true, 'and what the human said with it is kept');
  assert.equal(db.getItemDetail(id, { activity: true }).activity.filter((entry) => entry.to_status === 'Done').length, 1, 'moved once');

  // The look at GitHub finds the pull request merged. While GitHub was asked, the human sent the ticket back.
  id = await inReview({ pr: true });
  pull.merged = true;
  await next();
  assert.deepEqual(state(id).slice(0, 2), ['Done', 'BotTheBuilder'], 'undisturbed: merged on GitHub means done');
  pull.merged = false;
  id = await inReview({ pr: true });
  pull.merged = true;
  clock += 61_000;
  during = () => {
    db.moveItem(id, 'To Do', { comment: 'One more thing before this counts.' });
    during = () => {};
  };
  await harness.tick();
  assert.deepEqual(state(id), ['To Do', 'human', 'One more thing before this counts.'], 'the human\'s move stands, and nothing says the ticket is done');
  assert.equal(db.getItem(id).pull.state, 'merged', 'what is known about the pull request is noted all the same');
  pull.merged = false;

  // A reviewer asks for changes. While GitHub was asked, the human approved the ticket: it is not pulled back out of Done.
  id = await inReview({ pr: true });
  reviews = [{ id: 77, state: 'CHANGES_REQUESTED', body: 'Almost.', user: { login: 'mona' } }];
  clock += 61_000;
  during = () => {
    db.moveItem(id, 'Done', { comment: 'Good enough for me.' });
    during = () => {};
  };
  await harness.tick();
  assert.deepEqual(state(id), ['Done', 'human', 'Good enough for me.']);
  assert.equal(db.getItem(id).pull.review, 77, 'the review counts as seen');
  // If the human sent it back themselves meanwhile, it stays as they left it, and the reviewer's words are added for the agent.
  reviews = [];
  id = await inReview({ pr: true });
  reviews = [{ id: 78, state: 'CHANGES_REQUESTED', body: 'And this.', user: { login: 'mona' } }];
  clock += 61_000;
  during = () => {
    db.moveItem(id, 'To Do', { comment: 'Tests are missing.', resumeStep: 2 });
    during = () => {};
  };
  await harness.tick();
  now = db.getItemDetail(id, { activity: true });
  assert.deepEqual([now.status, now.resume_step, now.comments.slice(-2).map((comment) => [comment.author, comment.body.split('\n').at(-1)])], ['To Do', 2, [['human', 'Tests are missing.'], ['github', 'And this.']]]);
  assert.equal(now.activity.filter((entry) => entry.action === 'status' && entry.to_status === 'To Do').length, 2, 'it was not moved a second time');
  // Undisturbed, the review sends the ticket back, as before.
  reviews = [];
  id = await inReview({ pr: true });
  reviews = [{ id: 79, state: 'CHANGES_REQUESTED', body: 'Last one.', user: { login: 'mona' } }];
  await next();
  assert.deepEqual([state(id)[0], state(id)[1]], ['To Do', 'github']);
});

test('the open issues of a project\'s GitHub repository can be imported as Backlog items, each once', async (t) => {
  const hub = await fakeGitHub(t, {
    'GET /repos/octo/proj/issues': () => [
      { number: 4, title: '  Export is\nbroken ', body: 'Steps:\n1. Press Export.', html_url: 'https://github.com/octo/proj/issues/4' },
      { number: 5, title: 'A pull request, not an issue', pull_request: {}, html_url: 'https://github.com/octo/proj/pull/5' },
      { number: 6, title: 'No body', body: null, html_url: 'https://github.com/octo/proj/issues/6' },
    ],
  });
  const launcher = fakeLauncher();
  const { human } = await start(t, { launcher, githubApi: hub.url });
  assert.equal((await human('POST', '/api/projects/alpha/github/import')).status, 409, 'no token yet');
  await human('PATCH', '/api/harness/config', { github_token: 'ghp_x' });
  assert.equal((await human('POST', '/api/projects/nowhere/github/import')).status, 404);
  const first = await human('POST', '/api/projects/alpha/github/import');
  assert.deepEqual([first.status, first.data.remote, first.data.imported, first.data.skipped], [201, 'octo/proj', 2, 0]);
  assert.deepEqual(launcher.pushes, [{ repo: 'alpha' }], 'the launcher is only asked which repository the remote is; nothing is pushed and no token sent');
  assert.deepEqual(first.data.items.map((entry) => [entry.title, entry.status, entry.project, entry.github_issue, entry.description]), [
    ['Export is broken', 'Backlog', 'alpha', 4, 'Steps:\n1. Press Export.\n\n(GitHub issue #4: https://github.com/octo/proj/issues/4)'],
    ['No body', 'Backlog', 'alpha', 6, '(GitHub issue #6: https://github.com/octo/proj/issues/6)'],
  ]);
  const again = await human('POST', '/api/projects/alpha/github/import');
  assert.deepEqual([again.data.imported, again.data.skipped], [0, 2], 'an issue that has a ticket is not imported again');
  // A project whose repository is not on GitHub says so.
  launcher.pushRefuse = 'The repository has no remote named origin, so there is nowhere to push to.';
  const none = await human('POST', '/api/projects/beta/github/import');
  assert.deepEqual([none.status, none.data.error], [409, 'The issues of "beta" cannot be imported: The repository has no remote named origin, so there is nowhere to push to.']);
});

test('a pull request for work that is built on other work says so, and a review on GitHub sends back what was built on it', async (t) => {
  let number = 20;
  let reviews = [];
  let checks = [];
  const byBranch = new Map();
  const opened = (which) => ({ number: which, html_url: `https://github.com/octo/proj/pull/${which}`, state: 'open', merged: false, head: { sha: `c0ffee${which}` }, base: { ref: 'main' } });
  const hub = await fakeGitHub(t, {
    // One pull request per branch: asked again for the same branch, GitHub has it open already.
    'GET /repos/octo/proj/pulls': (body, url) => [byBranch.get(new URL(url, 'http://github.test').searchParams.get('head').split(':')[1])].filter(Boolean),
    'POST /repos/octo/proj/pulls': (body) => byBranch.set(body.head, opened((number += 1))).get(body.head),
    'GET /repos/octo/proj/pulls/21': () => opened(21),
    'GET /repos/octo/proj/pulls/22': () => opened(22),
    'GET /repos/octo/proj/commits/c0ffee21/check-runs': () => ({ check_runs: checks }),
    'GET /repos/octo/proj/commits/c0ffee22/check-runs': () => ({ check_runs: [] }),
    'GET /repos/octo/proj/pulls/21/reviews': () => reviews,
    'GET /repos/octo/proj/pulls/22/reviews': () => [],
    'GET /repos/octo/proj/pulls/21/comments': () => [],
  });
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-12-12T10:00:00Z');
  const { human, agent, harness } = await start(t, { launcher, now: () => clock, githubApi: hub.url });
  const next = () => {
    clock += 61_000;
    return harness.tick();
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const item = async (id) => (await human('GET', `/api/items/${id}`)).data;
  const head = (digit) => String(digit).repeat(40);
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Build', kind: 'code', prompt: 'b' }] });
  await human('POST', '/api/harness/auto-start', { enabled: false });
  await human('PATCH', '/api/harness/config', { repo: 'alpha', github_token: 'ghp_secretsecretsecret', delivery: 'pr', build_on_review: true });
  const handOver = async (id, digit) => {
    await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
    for (const step of [0, 1]) await agent('POST', `/items/${id}/step`, { step, output: 'done' });
    await agent('POST', `/items/${id}/review`, { ...GOOD_REVIEW, head: head(digit) });
    await settle();
  };
  const model = (await human('POST', '/api/items', { title: 'Data model', description: 'The model.' })).data.id;
  const ui = (await human('POST', '/api/items', { title: 'UI', description: 'The UI.', blocked_by: [model] })).data.id;
  for (const id of [model, ui]) await human('POST', `/api/items/${id}/move`, { status: 'To Do' });
  await handOver(model, 1);
  await handOver(ui, 2);
  const bodies = hub.calls.filter((call) => call.key === 'POST /repos/octo/proj/pulls').map((call) => call.body.body);
  assert.deepEqual(bodies, [
    `The model.\n\n_Opened by BotTheBuilder for ticket #${model}._`,
    `The UI.\n\n**Built on work that is not merged yet:** ticket #${model} (pull request #21). Until that is merged, this pull request shows its commits too. Merge it first.\n\n_Opened by BotTheBuilder for ticket #${ui}._`,
  ]);
  // The board does not merge the second pull request before the first.
  const early = await human('POST', `/api/items/${ui}/move`, { status: 'Done' });
  assert.deepEqual([early.status, /is built on the work of #\d+, which is not Done yet/.test(early.data.error)], [409, true]);
  assert.ok(!hub.calls.some((call) => call.key.startsWith('PUT ')), 'nothing was merged on GitHub');

  // Checks that fail on the model's pull request send it back, and the UI with it. Nobody looked at either.
  await human('PATCH', '/api/harness/config', { pr_ci_reject: true });
  checks = [{ name: 'test', status: 'completed', conclusion: 'failure' }];
  await next();
  assert.deepEqual([(await item(model)).status, (await item(model)).reviewed_head, (await item(ui)).status, (await item(ui)).resume_step, (await item(ui)).comments.at(-1).author], ['To Do', null, 'To Do', 1, 'BotTheBuilder']);
  // A reviewer who requests changes has looked: "since the last review" counts from there.
  checks = [];
  await handOver(model, 3);
  reviews = [{ id: 9, state: 'CHANGES_REQUESTED', body: 'Rename it.', user: { login: 'mona' } }];
  await next();
  assert.deepEqual([(await item(model)).status, (await item(model)).reviewed_head], ['To Do', head(3)]);
});

test('the changes of a ticket can be read: the diff of its branch in its own project', async (t) => {
  const launcher = fakeLauncher();
  const { human, agent, harness } = await start(t, { launcher });
  await human('PATCH', '/api/harness/config', { repo: 'alpha', base_branch: 'develop' });
  const id = (await human('POST', '/api/items', { title: 'Add export' })).data.id;
  await human('PATCH', '/api/harness/config', { repo: 'beta' }); // looking at another project does not matter

  const changes = await human('GET', `/api/items/${id}/changes`);
  assert.equal(changes.status, 200);
  assert.deepEqual(launcher.diffs, [{ repo: 'alpha', ticket: id, base: 'develop' }], 'asked for this ticket, in its project, against the configured base');
  assert.deepEqual(changes.data, {
    found: true,
    branch: `botthebuilder/${id}-some-title`,
    base: 'develop',
    files: [{ path: 'app.js', added: 2, removed: 1 }],
    patch: 'diff --git a/app.js b/app.js\n+new line\n',
    truncated: false,
    built_on: [],
    repo: 'alpha',
  });
  // Since the last review: only for a ticket that was reviewed, and nothing else can be asked for.
  const never = await human('GET', `/api/items/${id}/changes?since=review`);
  assert.deepEqual([never.status, /has not been taken out of Review before/.test(never.data.error)], [409, true]);
  assert.equal((await human('GET', `/api/items/${id}/changes?since=c0ffee`)).status, 422);
  assert.equal(launcher.diffs.length, 1, 'neither reached the launcher');

  launcher.diffFinds = false;
  const none = (await human('GET', `/api/items/${id}/changes`)).data;
  assert.deepEqual([none.found, none.files, none.patch], [false, [], ''], 'a ticket without a branch has no changes; that is not an error');

  launcher.diffRefuse = '"alpha" is not a git repository directly inside the projects folder.';
  const refused = await human('GET', `/api/items/${id}/changes`);
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error, `The changes of ticket #${id} could not be read: "alpha" is not a git repository directly inside the projects folder.`);
  launcher.fail = true;
  assert.equal((await human('GET', `/api/items/${id}/changes`)).status, 502);
  assert.equal((await human('GET', '/api/items/999/changes')).status, 404);
  assert.equal((await agent('GET', `/items/${id}/changes`)).status, 404, 'the agent API has no such route');
  assert.equal(typeof harness.changes, 'function');

  const plain = await start(t); // a server without a launcher
  const other = (await plain.human('POST', '/api/items', { title: 'x' })).data.id;
  assert.equal((await plain.human('GET', `/api/items/${other}/changes`)).status, 409);
});
