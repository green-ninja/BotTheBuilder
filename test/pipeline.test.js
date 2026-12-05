// The pipeline: its definition and shape, steps reported in order, sending a ticket back, and how the harness is
// started for each step.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addStep, arrows, automaticBack, canShare, findStep, fromColumns, moveStep, pipelineShape, reachableStages, removeStep, setExit, shapeProblems, stageExits, stageOf, stagesOf, toColumns, updateStep } from '../public/pipeline.js';
import { Refused, callerEnv, forwardedEnv } from '../launcher.js';
import { DEFAULT_MAX_RETURNS, DEFAULT_PIPELINE, TOOLS, harnessEnv, sendBackTarget } from '../server.js';
import { TOKEN, GOOD_REVIEW, MEDIA, start, fakeLauncher, parallelLauncher, SHAPED } from './helpers.js';

test('the pipeline is the default six steps until the human defines their own', async (t) => {
  const { human, agent } = await start(t);
  const initial = await human('GET', '/api/harness/pipeline');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.is_default, true);
  assert.deepEqual(initial.data.steps, DEFAULT_PIPELINE);
  assert.deepEqual(
    initial.data.steps.map((step) => [step.name, step.kind]),
    [
      ['Plan', 'analyse'],
      ['Check the plan against the codebase', 'analyse'],
      ['Write the code', 'code'],
      ['Review the code', 'analyse'],
      ['Fix the review findings', 'code'],
      ['Quality assurance', 'analyse'],
    ],
  );
  assert.deepEqual([initial.data.max_returns, DEFAULT_MAX_RETURNS], [3, 3], 'a ticket may be sent back a step three times by default');
  assert.deepEqual((await agent('GET', '/pipeline')).data, { steps: DEFAULT_PIPELINE, max_returns: 3, questions: true, general_prompt: '', shape: pipelineShape(DEFAULT_PIPELINE), lessons: [] }, 'the agent reads the same steps, with what follows from them');
  assert.equal(initial.data.questions, true, 'steps may ask the human a question unless that is switched off');

  const step = { name: 'Do it', kind: 'code', prompt: 'Implement the ticket.' };
  const invalid = [
    [{}, /list of 1 to 12 steps/],
    [{ steps: [] }, /list of 1 to 12 steps/],
    [{ steps: 'plan, code' }, /list of 1 to 12 steps/],
    [{ steps: Array(13).fill(step) }, /list of 1 to 12 steps/],
    [{ steps: ['plan'] }, /step 1 must be an object/],
    [{ steps: [step, { ...step, kind: 'review' }] }, /^step 2: kind must be "analyse" \(writes a report\), "code" \(changes the code\), "test" \(runs a command\) or "screenshot" \(takes pictures of the running app\)$/],
    [{ steps: [step, 'a step'] }, /^step 2 must be an object with name, kind and prompt \(or command, for a test step; or url, for a screenshot step\)$/],
    [{ steps: [{ ...step, name: ' ' }] }, /step 1: name/],
    [{ steps: [{ ...step, name: 'x'.repeat(81) }] }, /step 1: name/],
    [{ steps: [{ ...step, name: 'two\nlines' }] }, /step 1: name/],
    [{ steps: [{ ...step, prompt: '' }] }, /step 1: prompt/],
    [{ steps: [{ ...step, prompt: 'x'.repeat(8001) }] }, /step 1: prompt/],
    [{ steps: [step, { name: 'Tests', kind: 'test' }] }, /step 2: command/],
    [{ steps: [step, { name: 'Tests', kind: 'test', command: ' ' }] }, /step 2: command/],
    [{ steps: [step, { name: 'Tests', kind: 'test', command: 'npm test\nrm -rf x' }] }, /step 2: command/],
    [{ steps: [step, { name: 'Tests', kind: 'test', command: 'x'.repeat(501) }] }, /step 2: command/],
    [{ steps: [{ name: 'Tests', kind: 'test', command: 'npm test' }, step] }, /step 1: a test step needs a code step somewhere before it/],
    [{ steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Tests', kind: 'test', command: 'npm test' }] }, /step 2: a test step needs a code step/],
    [{ steps: [step], max_returns: -1 }, /max_returns/],
    [{ steps: [step], max_returns: 21 }, /max_returns/],
    [{ steps: [step], max_returns: 1.5 }, /max_returns/],
    [{ steps: [step], max_returns: '2' }, /max_returns/],
    [{ steps: [step], general_prompt: 5 }, /general_prompt must be text of at most 8000 characters/],
    [{ steps: [step], general_prompt: ['a'] }, /general_prompt must be text/],
    [{ steps: [step], general_prompt: 'x'.repeat(8001) }, /general_prompt must be text of at most 8000 characters/],
    [{ steps: [step], questions: 'no' }, /questions must be true/],
    [{ steps: [step], questions: 0 }, /questions must be true/],
  ];
  for (const [body, message] of invalid) {
    const res = await human('PUT', '/api/harness/pipeline', body);
    assert.equal(res.status, 422, JSON.stringify(body).slice(0, 60));
    assert.match(res.data.error, message);
  }
  assert.equal((await human('GET', '/api/harness/pipeline')).data.is_default, true, 'rejected pipelines change nothing');

  const mine = [
    { name: ' Think ', kind: 'analyse', prompt: 'Think first.\nThen write it down.', extra: 'ignored' },
    { name: 'Do it', kind: 'code', prompt: 'Implement the ticket.' },
  ];
  const saved = await human('PUT', '/api/harness/pipeline', { steps: mine });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data, { steps: [{ name: 'Think', kind: 'analyse', prompt: 'Think first.\nThen write it down.' }, step], max_returns: 3, questions: true, general_prompt: '', is_default: false });
  assert.equal((await human('PUT', '/api/harness/pipeline', { steps: mine, questions: false })).data.questions, false);
  // General instructions: text every model step is given in front of its own instructions.
  const general = 'You are a careful senior engineer.\nKeep changes small.';
  const withGeneral = await human('PUT', '/api/harness/pipeline', { steps: mine, general_prompt: `  ${general}\n\n` });
  assert.deepEqual([withGeneral.status, withGeneral.data.general_prompt], [200, general], 'stored without the surrounding blank space');
  assert.equal((await human('GET', '/api/harness/pipeline')).data.general_prompt, general);
  assert.equal((await agent('GET', '/pipeline')).data.general_prompt, general, 'the agent is given it with the steps');
  assert.equal((await human('PUT', '/api/harness/pipeline', { steps: mine })).data.general_prompt, '', 'saving the pipeline without it removes it: the pipeline is replaced as a whole');
  await human('PUT', '/api/harness/pipeline', { steps: mine, questions: false, general_prompt: general });
  assert.equal((await agent('GET', '/pipeline')).data.questions, false, 'the agent is told whether it may ask');
  assert.equal((await human('PUT', '/api/harness/pipeline', { steps: mine, max_returns: 0 })).data.max_returns, 0, 'sending back can be switched off');
  assert.equal((await human('PUT', '/api/harness/pipeline', { steps: mine, max_returns: 7 })).data.max_returns, 7);
  assert.equal((await agent('GET', '/pipeline')).data.max_returns, 7);
  assert.deepEqual((await agent('GET', '/pipeline')).data.steps.map((entry) => entry.name), ['Think', 'Do it']);
  assert.deepEqual((await human('GET', '/api/harness')).data.pipeline, [{ name: 'Think', kind: 'analyse' }, { name: 'Do it', kind: 'code' }], 'the board gets the step names');
  assert.equal((await agent('PUT', '/pipeline', { steps: mine })).status, 404, 'the agent cannot change the pipeline');

  const reset = await human('PUT', '/api/harness/pipeline', { steps: null });
  assert.deepEqual([reset.data.is_default, reset.data.steps.length, reset.data.max_returns, reset.data.questions, reset.data.general_prompt], [true, 6, 3, true, '']);
});

test('pipeline steps are completed one at a time, in order, and recorded on the ticket', async (t) => {
  const { human, agent, itemIn } = await start(t);
  await human('PUT', '/api/harness/pipeline', {
    steps: [
      { name: 'Plan', kind: 'analyse', prompt: 'Plan it.' },
      { name: 'Build', kind: 'code', prompt: 'Build it.' },
      { name: 'Check', kind: 'analyse', prompt: 'Check it.' },
    ],
  });
  const id = await itemIn('To Do');
  assert.equal((await human('GET', `/api/items/${id}`)).data.pipeline_step, null, 'not on a step until it is claimed');
  assert.equal((await agent('POST', `/items/${id}/step`, { step: 0, output: 'too early' })).status, 409, 'not while in To Do');

  const claimed = await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  assert.equal(claimed.data.pipeline_step, 0, 'claiming puts it on the first step');

  for (const body of [{}, { output: 'x' }, { step: -1, output: 'x' }, { step: 0.5, output: 'x' }, { step: '0', output: 'x' }, { step: 0 }, { step: 0, output: '  ' }]) {
    assert.equal((await agent('POST', `/items/${id}/step`, body)).status, 422, JSON.stringify(body));
  }
  for (const step of [1, 2, 3, 99]) {
    const res = await agent('POST', `/items/${id}/step`, { step, output: 'skipping ahead' });
    assert.equal(res.status, 409, `step ${step} out of order`);
    assert.match(res.data.error, /is at pipeline step 1 of 3/);
  }

  const first = await agent('POST', `/items/${id}/step`, { step: 0, output: '1. Change a.js\n2. Add a test' });
  assert.equal(first.status, 200);
  assert.deepEqual([first.data.pipeline_step, first.data.pipeline_done, first.data.status, first.data.claimed_by], [1, false, 'In Progress', 'aider']);
  assert.deepEqual(first.data.comments.map((c) => [c.author, c.body]), [['aider', '**Step 1/3 · Plan**\n\n1. Change a.js\n2. Add a test']]);
  assert.equal((await agent('POST', `/items/${id}/step`, { step: 0, output: 'again' })).status, 409, 'a step is completed only once');

  assert.equal((await agent('POST', `/items/${id}/step`, { step: 1, output: 'Committed.' })).data.pipeline_done, false);
  const last = await agent('POST', `/items/${id}/step`, { step: 2, output: 'Looks right.' });
  assert.deepEqual([last.data.pipeline_step, last.data.pipeline_done, last.data.status], [3, true, 'In Progress'], 'done, but handing over is a separate request');
  assert.equal((await agent('POST', `/items/${id}/step`, { step: 3, output: 'one too many' })).status, 409);
  assert.deepEqual(last.data.comments.map((c) => c.body.split('\n')[0]), ['**Step 1/3 · Plan**', '**Step 2/3 · Build**', '**Step 3/3 · Check**']);

  // Submitting for review ends the pipeline; a rejected ticket starts it again from the first step.
  const review = await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  assert.deepEqual([review.data.status, review.data.pipeline_step], ['Review', null]);
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Not yet.' });
  assert.equal((await agent('POST', `/items/${id}/claim`, { agent: 'aider' })).data.pipeline_step, 0);

  // The human taking the ticket away, or archiving it, stops the pipeline for it.
  await agent('POST', `/items/${id}/step`, { step: 0, output: 'Plan, second round.' });
  await human('POST', `/api/items/${id}/archive`);
  const archived = await agent('POST', `/items/${id}/step`, { step: 1, output: 'x' });
  assert.equal(archived.status, 409);
  assert.match(archived.data.error, /is archived/);
  await human('POST', `/api/items/${id}/unarchive`);
  assert.equal((await human('GET', `/api/items/${id}`)).data.pipeline_step, 1, 'archiving kept its place');
  const moved = await human('POST', `/api/items/${id}/move`, { status: 'Backlog' });
  assert.equal(moved.data.pipeline_step, null);
});

test('a rejected ticket can start again at a chosen pipeline step instead of the first', async (t) => {
  const launcher = fakeLauncher();
  let clock = 0;
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const steps = [
    { name: 'Plan', kind: 'analyse', prompt: 'Plan it.' },
    { name: 'Build', kind: 'code', prompt: 'Build it.' },
    { name: 'Check', kind: 'analyse', prompt: 'Check it.' },
  ];
  await human('PUT', '/api/harness/pipeline', { steps });
  const id = await itemIn('To Do');
  assert.equal((await human('GET', `/api/items/${id}`)).data.resume_step, null);
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  for (const step of [0, 1, 2]) await agent('POST', `/items/${id}/step`, { step, output: 'x' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  const reject = (body) => human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'The empty case is not handled.', ...body });

  for (const restart_step of [-1, 3, 99, 1.5, '1', true]) {
    const res = await reject({ restart_step });
    assert.equal(res.status, 422, JSON.stringify(restart_step));
    assert.match(res.data.error, /restart_step must be the index of a pipeline step: 0 \(the first step\) to 2/);
  }
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'Done', restart_step: 1 })).status, 422, 'only for a move to To Do');
  assert.equal((await human('GET', `/api/items/${id}`)).data.status, 'Review', 'a refused move moves nothing');
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'To Do', restart_step: 1 })).status, 409, 'a rejection still needs its comment');

  // Rejected "from Build": the plan stands, the code is to be fixed.
  const rejected = await reject({ restart_step: 1 });
  assert.deepEqual([rejected.status, rejected.data.status, rejected.data.resume_step, rejected.data.pipeline_step], [200, 'To Do', 1, null]);
  const moves = (await human('GET', `/api/items/${id}`)).data.activity.filter((entry) => entry.action === 'status');
  assert.equal(moves.at(-1).detail, 'to start again at pipeline step 2');
  // The harness run for it is recorded against that step, and the claim puts the ticket there.
  clock += 60_000;
  await harness.tick();
  assert.deepEqual((await human('GET', `/api/items/${id}`)).data.runs.at(-1).step_name, 'Build');
  const claimed = await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  assert.deepEqual([claimed.data.pipeline_step, claimed.data.resume_step, claimed.data.pipeline_returns], [1, null, 0], 'used once, then forgotten');
  assert.equal((await agent('POST', `/items/${id}/step`, { step: 0, output: 'plan again' })).status, 409);
  assert.equal((await agent('POST', `/items/${id}/step`, { step: 1, output: 'fixed' })).data.comments.at(-1).body, '**Step 2/3 · Build**\n\nfixed');
  await agent('POST', `/items/${id}/step`, { step: 2, output: 'ok' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);

  // Without a step, or with step 0, the whole pipeline runs again, as before.
  assert.equal((await reject({})).data.resume_step, null);
  assert.equal((await agent('POST', `/items/${id}/claim`, { agent: 'aider' })).data.pipeline_step, 0);
  await human('POST', `/api/items/${id}/move`, { status: 'Review' });
  assert.equal((await reject({ restart_step: 0 })).data.resume_step, null);
  // Any other move forgets the choice.
  await human('POST', `/api/items/${id}/move`, { status: 'Review' });
  assert.equal((await reject({ restart_step: 2 })).data.resume_step, 2);
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'Backlog' })).data.resume_step, null);
  // If the pipeline has become shorter meanwhile, the ticket starts at its last step, not beyond it.
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', restart_step: 2 });
  await human('PUT', '/api/harness/pipeline', { steps: steps.slice(0, 2) });
  assert.equal((await agent('POST', `/items/${id}/claim`, { agent: 'aider' })).data.pipeline_step, 1);
});

test('a test step runs a command: its failure sends the ticket to the code step, and other steps skip over it', async (t) => {
  const { human, agent, itemIn } = await start(t);
  const steps = [
    { name: 'Plan', kind: 'analyse', prompt: 'Plan it.' },
    { name: 'Build', kind: 'code', prompt: 'Build it.' },
    { name: 'Lint', kind: 'test', command: ' make lint ', prompt: 'ignored for a test step' },
    { name: 'Tests', kind: 'test', command: 'python3 -m unittest' },
    { name: 'QA', kind: 'analyse', prompt: 'Check it.' },
  ];
  const saved = await human('PUT', '/api/harness/pipeline', { steps, max_returns: 5 });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.steps[2], { name: 'Lint', kind: 'test', command: 'make lint' }, 'a test step has a command and no prompt');
  assert.deepEqual((await agent('GET', '/pipeline')).data.steps[3], { name: 'Tests', kind: 'test', command: 'python3 -m unittest' }, 'the agent is given the command');
  assert.deepEqual((await human('GET', '/api/harness')).data.pipeline[2], { name: 'Lint', kind: 'test' });
  assert.deepEqual([0, 1, 2, 3, 4].map((index) => sendBackTarget(saved.data.steps, index)), [-1, 0, 1, 1, 1]);

  const id = await itemIn('To Do');
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  const report = (step, result, output = 'x') => agent('POST', `/items/${id}/step`, { step, result, output });
  await report(0);
  await report(1);
  await report(2);
  // The second command fails: back to Build, two steps up, not to the command before it.
  let res = await report(3, 'send_back', 'The command `python3 -m unittest` failed with exit code 1.');
  assert.deepEqual([res.status, res.data.pipeline_step, res.data.sent_back, res.data.pipeline_returns], [200, 1, true, 1]);
  assert.equal(res.data.comments.at(-1).body, '**Step 4/5 · Tests · sent back to step 2 (Build), send-back 1 of 5**\n\nThe command `python3 -m unittest` failed with exit code 1.');
  // Build again, both commands again, then QA is not satisfied: that goes to Build too, since a command cannot fix anything.
  await report(1);
  await report(2);
  await report(3);
  res = await report(4, 'send_back', 'Criterion 2 is not met.');
  assert.deepEqual([res.data.pipeline_step, res.data.pipeline_returns], [1, 2]);
  assert.match(res.data.comments.at(-1).body, /^\*\*Step 5\/5 · QA · sent back to step 2 \(Build\), send-back 2 of 5\*\*/);
  // Build itself still sends back to the step before it.
  res = await report(1, 'send_back', 'The plan is wrong.');
  assert.deepEqual([res.data.pipeline_step, res.data.pipeline_returns], [0, 3]);
});

test('a step can send the ticket back one step, up to a limit, after which it moves on marked unresolved', async (t) => {
  const { human, agent, itemIn } = await start(t);
  const steps = [
    { name: 'Plan', kind: 'analyse', prompt: 'Plan it.' },
    { name: 'Build', kind: 'code', prompt: 'Build it.' },
    { name: 'Check', kind: 'analyse', prompt: 'Check it.' },
  ];
  await human('PUT', '/api/harness/pipeline', { steps, max_returns: 2 });
  const id = await itemIn('To Do');
  const claimed = (await agent('POST', `/items/${id}/claim`, { agent: 'aider' })).data;
  assert.deepEqual([claimed.pipeline_step, claimed.pipeline_returns, claimed.pipeline_unresolved], [0, 0, false]);
  const report = (step, result, output = 'x') => agent('POST', `/items/${id}/step`, { step, result, output });
  const state = (res) => [res.data.pipeline_step, res.data.pipeline_returns, res.data.sent_back, res.data.limit_reached, res.data.pipeline_done, res.data.pipeline_unresolved];

  assert.equal((await report(0, 'maybe')).status, 422);
  const first = await report(0, 'send_back');
  assert.equal(first.status, 409, 'the first step has nowhere to send the ticket');
  assert.match(first.data.error, /no step before it/);
  assert.deepEqual(state(await report(0, 'done')), [1, 0, false, false, false, false]);
  assert.deepEqual(state(await report(1)), [2, 0, false, false, false, false], 'result defaults to done');

  // The check is not satisfied: back to Build, which then runs again.
  let res = await report(2, 'send_back', 'The empty case is not handled.');
  assert.equal(res.status, 200);
  assert.deepEqual(state(res), [1, 1, true, false, false, false]);
  assert.equal(res.data.comments.at(-1).body, '**Step 3/3 · Check · sent back to step 2 (Build), send-back 1 of 2**\n\nThe empty case is not handled.');
  assert.deepEqual([res.data.status, res.data.claimed_by], ['In Progress', 'aider'], 'the ticket stays with the agent');
  assert.equal((await report(2, 'done')).status, 409, 'it is on step 2 again, so step 3 cannot be reported');

  // Back and forth, and a step in the middle can send back too.
  assert.deepEqual(state(await report(1, 'send_back', 'The plan is missing the data model.')), [0, 2, true, false, false, false]);
  assert.deepEqual(state(await report(0)), [1, 2, false, false, false, false]);
  assert.deepEqual(state(await report(1)), [2, 2, false, false, false, false]);

  // The limit of 2 is used up: the ticket moves on instead, and that is recorded.
  res = await report(2, 'send_back', 'Still not handled.');
  assert.deepEqual(state(res), [3, 2, false, true, true, true]);
  assert.equal(res.data.comments.at(-1).body, '**Step 3/3 · Check · NOT SATISFIED, but the limit of 2 send-backs is used up: moving on**\n\nStill not handled.');

  // The mark travels with the ticket into Review, and a new round starts clean.
  const review = (await agent('POST', `/items/${id}/review`, GOOD_REVIEW)).data;
  assert.deepEqual([review.status, review.pipeline_step, review.pipeline_returns, review.pipeline_unresolved], ['Review', null, 2, true]);
  assert.equal((await human('GET', '/api/items?status=Review')).data[0].pipeline_unresolved, true, 'the board can show it on the card');
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Handle the empty case.' });
  const again = (await agent('POST', `/items/${id}/claim`, { agent: 'aider' })).data;
  assert.deepEqual([again.pipeline_step, again.pipeline_returns, again.pipeline_unresolved], [0, 0, false]);

  // With the limit at 0 nothing is ever sent back.
  await human('PUT', '/api/harness/pipeline', { steps, max_returns: 0 });
  await report(0);
  assert.deepEqual(state(await report(1, 'send_back')), [2, 0, false, true, false, true]);
});

test('the harness is started again for each pipeline step, and not when a run achieved nothing', async (t) => {
  const launcher = fakeLauncher();
  let clock = 0;
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, { name: 'Build', kind: 'code', prompt: 'b' }] });
  const id = await itemIn('To Do');
  const next = async () => {
    clock += 60_000;
    return harness.tick();
  };
  // What a harness container does, played by hand: finish its step and exit cleanly.
  const containerFinishes = () => {
    launcher.state = { state: 'exited', exit_code: 0 };
  };

  await next();
  assert.equal(launcher.starts.length, 1, 'started for the ticket in To Do');
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  let view = await next();
  assert.deepEqual(view.working, { id, title: 'Item for To Do', project: '', step: 0, steps: 2, step_name: 'Plan', returns: 0, slot: 0 });
  assert.equal(launcher.starts.length, 1, 'nothing new while it runs');

  // Step 1 done, container gone, To Do empty: the ticket itself is the reason to start again.
  await agent('POST', `/items/${id}/step`, { step: 0, output: 'the plan' });
  containerFinishes();
  view = await next();
  assert.deepEqual([view.todo, launcher.starts.length, view.working.step_name], [0, 2, 'Build']);

  // That container exits cleanly without having completed its step. Starting another would loop: the ticket is set aside.
  containerFinishes();
  view = await next();
  assert.equal(launcher.starts.length, 2);
  assert.deepEqual([view.state, view.held, view.working, view.holds.map((hold) => hold.kind)], ['exited', false, null, ['stalled']]);
  assert.match(view.holds[0].reason, /^The harness run for its step 2 \(Build\) ended without making progress\./);
  await next();
  await next();
  assert.equal(launcher.starts.length, 2, 'and it stays that way');
  const nothing = await human('POST', '/api/harness/start');
  assert.equal(nothing.status, 409);
  assert.match(nothing.data.error, /no ticket to work on.* One ticket is on hold: open it and press Resume/);

  // The human looks into it and resumes the ticket.
  assert.equal((await human('POST', `/api/items/${id}/resume`)).status, 200);
  await next();
  assert.equal(launcher.starts.length, 3);
  await agent('POST', `/items/${id}/step`, { step: 1, output: 'built' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  containerFinishes();
  view = await next();
  assert.deepEqual([view.working, view.state, launcher.starts.length], [null, 'exited', 3], 'ticket handed over, nothing left to start for');

  // A harness that cannot even be started (say its image cannot be pulled) is not retried every few seconds.
  const stuck = await itemIn('To Do');
  launcher.cannotStart = 'Could not pull test/aider: not found.';
  view = await next();
  assert.equal(launcher.starts.length, 4);
  view = await next();
  assert.deepEqual([launcher.starts.length, view.state], [4, 'needs_config']);
  assert.match(view.detail, /could not be started: Could not pull test\/aider: not found\./);
  launcher.cannotStart = null;
  await human('POST', '/api/harness/start');
  assert.equal(launcher.starts.length, 5);
  await human('POST', `/api/items/${stuck}/move`, { status: 'Done' });
  launcher.state = { state: 'exited', exit_code: 0 };

  // A ticket whose step failed is not continued automatically either: it is on hold.
  const other = await itemIn('To Do');
  await next();
  await agent('POST', `/items/${other}/claim`, { agent: 'aider' });
  launcher.state = { state: 'exited', exit_code: 1 };
  view = await next();
  assert.deepEqual([view.held, view.holds.map((hold) => hold.kind), launcher.starts.length], [false, ['failed'], 6]);
  await next();
  assert.equal(launcher.starts.length, 6);
  // Someone else's In Progress ticket is no reason to start the harness.
  launcher.state = { state: 'exited', exit_code: 0 };
  await human('POST', `/api/items/${other}/move`, { status: 'To Do' });
  await agent('POST', `/items/${other}/claim`, { agent: 'another-agent' });
  await next();
  assert.equal(launcher.starts.length, 6);
});

test('a pipeline has a shape: steps side by side, and where a ticket goes when a stage is satisfied and when it is not', () => {
  // A straight line: one step per stage, on to the next, and back as it always was.
  const line = DEFAULT_PIPELINE;
  assert.deepEqual(stagesOf(line).map((stage) => stage.steps), [[0], [1], [2], [3], [4], [5]]);
  assert.deepEqual(stageExits(line).map((exit) => [exit.done, exit.back, exit.doneChosen || exit.backChosen]), [[1, -1, false], [2, 0, false], [3, 1, false], [4, 2, false], [5, 3, false], ['end', 4, false]]);
  const checks = [{ kind: 'analyse' }, { kind: 'code' }, { kind: 'test' }, { kind: 'analyse' }, { kind: 'screenshot' }];
  assert.deepEqual([0, 1, 2, 3, 4].map((index) => sendBackTarget(checks, index)), [-1, 0, 1, 1, 1], 'a check goes back to the code step, a model step to the model step before it');

  // The shaped one.
  assert.deepEqual(stagesOf(SHAPED), [{ first: 0, steps: [0] }, { first: 1, steps: [1] }, { first: 2, steps: [2, 3] }, { first: 4, steps: [4] }, { first: 5, steps: [5] }]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((index) => stageOf(SHAPED, index)), [0, 1, 2, 2, 3, 4, -1]);
  assert.deepEqual(stageExits(SHAPED), [
    { done: 1, doneChosen: false, back: -1, backChosen: false },
    { done: 2, doneChosen: false, back: 0, backChosen: false },
    { done: 4, doneChosen: true, back: 3, backChosen: true }, // skips Fix when satisfied; on to Fix when not
    { done: 4, doneChosen: false, back: 2, backChosen: false },
    { done: 'end', doneChosen: false, back: 1, backChosen: true },
  ]);
  assert.deepEqual([sendBackTarget(SHAPED, 2), sendBackTarget(SHAPED, 3), sendBackTarget(SHAPED, 5), sendBackTarget(SHAPED, 9)], [4, 4, 1, -1], 'for a step: the first step of the stage it leads to');
  assert.deepEqual(shapeProblems(SHAPED), []);
  assert.deepEqual([...reachableStages(SHAPED)].sort(), [0, 1, 2, 3, 4]);
  // Left to itself, a stage of several steps or with a check goes back to the code step before it.
  const plain = SHAPED.map(({ on_done, on_send_back, ...step }) => step);
  assert.deepEqual([automaticBack(plain, 2), automaticBack(plain, 3), automaticBack(plain, 4)], [1, 2, 3]);
  assert.equal(automaticBack([{ kind: 'analyse' }, { kind: 'analyse' }, { kind: 'analyse', parallel: true }], 1), 0, 'without a code step before it, to the model step before it');
  assert.equal(automaticBack([{ kind: 'analyse' }, { kind: 'analyse' }, { kind: 'test', parallel: true }], 1), -1, 'but a check needs a code step');

  // What cannot work, said about the step it concerns.
  const problems = (steps) => shapeProblems(steps).map((problem) => [problem.step, problem.warning === true, problem.message]);
  const with_ = (index, fields) => SHAPED.map((step, i) => (i === index ? { ...step, ...fields } : step));
  assert.match(problems(with_(0, { parallel: true }))[0][2], /^step 1: the first step has no step before it to run side by side with$/);
  assert.match(problems(with_(4, { parallel: true })).find(([step]) => step === 4)[2], /^step 5: a code step cannot run side by side with other steps/);
  assert.match(problems(with_(3, { on_done: 'end' }))[0][2], /^step 4: where the ticket goes next is said on the first of the steps that run side by side \(step 3\), not on this one$/);
  assert.match(problems(with_(5, { on_done: 1 }))[0][2], /^step 6: when it is satisfied a ticket can only go on to a later step \(or to the end\)/);
  assert.match(problems(with_(2, { on_done: 3 }))[0][2], /^step 3: when it is satisfied a ticket can only go on to a later step/, 'its own stage is not later');
  assert.match(problems(with_(5, { on_send_back: 5 }))[0][2], /^step 6: a step that is not satisfied cannot send the ticket to itself$/);
  assert.match(problems(with_(5, { on_send_back: 17 }))[0][2], /^step 6: on_send_back must be the index of a step of this pipeline$/);
  assert.match(problems(with_(5, { on_done: 'start' }))[0][2], /^step 6: on_done must be the index of a step of this pipeline, or "end"$/);
  assert.match(problems([{ name: 'T', kind: 'test', command: 'x' }])[0][2], /^step 1: a test step needs a code step somewhere before it, because that is where a failing command sends the ticket back to/);
  assert.deepEqual(problems([{ kind: 'analyse' }, { kind: 'test', on_send_back: 0 }]), [], 'unless it says where a failure leads');
  // A stage no path leads to is worth a warning, not a refusal: Fix is only reached through "not satisfied".
  assert.deepEqual(problems(with_(2, { on_send_back: 1 })), [[4, true, 'step 5: no path leads here, so it never runs. Another step has to point to it']]);

  // The editor's view: columns, whose targets are ids that survive moving things about.
  let columns = toColumns(SHAPED);
  const ids = () => columns.map((column) => column.steps.map((step) => step.name));
  const named = (name) => columns.flatMap((column) => column.steps).find((step) => step.name === name).id;
  const columnOf = (name) => columns.find((column) => column.steps.some((step) => step.name === name));
  assert.deepEqual(ids(), [['Plan'], ['Build'], ['Review', 'Tests'], ['Fix'], ['QA']]);
  assert.deepEqual([columnOf('Review').on_done, columnOf('Review').on_send_back, columnOf('QA').on_send_back, columnOf('Plan').on_done], [columnOf('QA').id, columnOf('Fix').id, columnOf('Build').id, null]);
  assert.equal(columns[2].steps[1].parallel, undefined, 'the shape is in the columns, not in the steps');
  assert.deepEqual(fromColumns(columns), SHAPED, 'and back again, unchanged');
  assert.deepEqual(arrows(columns), [
    { from: 0, to: 1, kind: 'done', chosen: false },
    { from: 1, to: 2, kind: 'done', chosen: false },
    { from: 1, to: 0, kind: 'back', chosen: false },
    { from: 2, to: 4, kind: 'done', chosen: true },
    { from: 2, to: 3, kind: 'back', chosen: true },
    { from: 3, to: 4, kind: 'done', chosen: false },
    { from: 3, to: 2, kind: 'back', chosen: false },
    { from: 4, to: 'end', kind: 'done', chosen: false },
    { from: 4, to: 1, kind: 'back', chosen: true },
  ]);
  assert.deepEqual([findStep(columns, named('Tests')).number, findStep(columns, named('Tests')).position, findStep(columns, 'nope')], [2, 1, null]);

  // Moving a step: to a place of its own, where its targets follow it; or beside others, if they may share a column.
  columns = moveStep(columns, named('QA'), { at: 0 });
  assert.deepEqual(ids(), [['QA'], ['Plan'], ['Build'], ['Review', 'Tests'], ['Fix']]);
  assert.deepEqual([columnOf('QA').on_send_back, columnOf('Review').on_done], [columnOf('Build').id, null], 'what pointed forward at it and now would point back is dropped');
  columns = moveStep(columns, named('QA'), { at: 5 });
  assert.deepEqual(ids(), [['Plan'], ['Build'], ['Review', 'Tests'], ['Fix'], ['QA']]);
  columns = moveStep(columns, named('Tests'), { at: 3 });
  assert.deepEqual(ids(), [['Plan'], ['Build'], ['Review'], ['Tests'], ['Fix'], ['QA']], 'out of its column into one of its own');
  assert.deepEqual(fromColumns(columns).map((step) => step.parallel === true), [false, false, false, false, false, false]);
  const refused = moveStep(columns, named('Fix'), { column: columnOf('Review').id });
  assert.equal(refused, columns, 'a code step shares a column with nobody');
  assert.equal(moveStep(columns, named('Review'), { column: columnOf('Build').id }), columns);
  columns = moveStep(columns, named('Tests'), { column: columnOf('QA').id });
  assert.deepEqual(ids(), [['Plan'], ['Build'], ['Review'], ['Fix'], ['QA', 'Tests']]);
  assert.deepEqual([canShare({ kind: 'test' }, [{ kind: 'analyse' }]), canShare({ kind: 'code' }, []), canShare({ kind: 'code' }, [{ kind: 'test' }]), canShare({ kind: 'analyse' }, [{ kind: 'code' }])], [true, true, false, false]);
  // Adding, changing and removing. A column that loses its last step is gone, and what pointed at it points nowhere.
  let added = addStep(columns, { name: 'Shots', kind: 'screenshot', url: 'http://localhost:1/' }, { column: columnOf('Review').id });
  columns = added.columns;
  assert.deepEqual([ids()[2], findStep(columns, added.id).step.name], [['Review', 'Shots'], 'Shots']);
  added = addStep(columns, { name: 'Docs', kind: 'code', prompt: 'p' }, { at: 1 });
  columns = added.columns;
  assert.deepEqual(ids().slice(0, 3), [['Plan'], ['Docs'], ['Build']]);
  assert.deepEqual(addStep(columns, { name: 'X', kind: 'code', prompt: 'p' }, { column: columnOf('Review').id }), { columns, id: null });
  columns = updateStep(columns, named('Docs'), { name: 'Write docs', model: 'opus' });
  assert.deepEqual([findStep(columns, named('Write docs')).step.model, columnOf('Review').on_send_back === columnOf('Fix').id], ['opus', true]);
  columns = setExit(columns, columnOf('Plan').id, 'on_done', 'end');
  columns = setExit(columns, columnOf('Build').id, 'on_send_back', columnOf('Plan').id);
  assert.deepEqual([fromColumns(columns)[0].on_done, fromColumns(columns)[2].on_send_back], ['end', 0]);
  columns = setExit(columns, columnOf('Plan').id, 'on_done', null);
  columns = removeStep(columns, named('Fix'));
  assert.deepEqual([ids(), columnOf('Review').on_send_back], [[['Plan'], ['Write docs'], ['Build'], ['Review', 'Shots'], ['QA', 'Tests']], null]);
  assert.deepEqual(fromColumns(columns).map((step) => [step.name, step.parallel === true, step.on_done, step.on_send_back]), [
    ['Plan', false, undefined, undefined],
    ['Write docs', false, undefined, undefined],
    ['Build', false, undefined, 0],
    ['Review', false, undefined, undefined],
    ['Shots', true, undefined, undefined],
    ['QA', false, undefined, 2],
    ['Tests', true, undefined, undefined],
  ]);
});

test('a ticket leaves steps that run side by side when all of them have reported, and goes where their outcome leads', async (t) => {
  const { human, agent, itemIn } = await start(t);
  const saved = await human('PUT', '/api/harness/pipeline', { steps: SHAPED, max_returns: 1 });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.steps, SHAPED);
  assert.deepEqual((await agent('GET', '/pipeline')).data.steps, SHAPED, 'the agent is given the shape too');
  // A target is kept as the first step of its stage, and not at all where it is what happens anyway.
  const tidy = await human('PUT', '/api/harness/pipeline', { steps: SHAPED.map((step, index) => (index === 2 ? { ...step, on_send_back: 4 } : index === 5 ? { ...step, on_send_back: 3, on_done: 'end' } : index === 0 ? { ...step, on_done: 1, parallel: false } : step)), max_returns: 1 });
  assert.deepEqual(tidy.data.steps.map((step) => [step.on_done, step.on_send_back]), [[undefined, undefined], [undefined, undefined], [5, 4], [undefined, undefined], [undefined, undefined], [undefined, 2]]);
  for (const [change, pattern] of [
    [[0, { parallel: true }], /^step 1: the first step has no step before it/],
    [[1, { parallel: true }], /^step 2: a code step cannot run side by side/],
    [[5, { on_done: 0 }], /^step 6: when it is satisfied a ticket can only go on to a later step/],
    [[5, { on_send_back: 5 }], /cannot send the ticket to itself/],
    [[3, { on_send_back: 1 }], /is said on the first of the steps that run side by side \(step 3\)/],
    [[1, { parallel: 'yes' }], /^step 2: parallel must be true/],
    [[1, { on_done: 'next' }], /^step 2: on_done must be the index of the step the ticket goes on to when this one is satisfied, or "end"/],
    [[1, { on_send_back: '0' }], /^step 2: on_send_back must be the index of the step/],
    [[1, { on_send_back: 9 }], /^step 2: on_send_back must be the index of a step of this pipeline/],
  ]) {
    const refused = await human('PUT', '/api/harness/pipeline', { steps: SHAPED.map((step, index) => (index === change[0] ? { ...step, ...change[1] } : step)) });
    assert.equal(refused.status, 422, JSON.stringify(change));
    assert.match(refused.data.error, pattern);
  }
  await human('PUT', '/api/harness/pipeline', { steps: SHAPED, max_returns: 1 });

  const id = await itemIn('To Do', { title: 'Shaped' });
  const report = (step, result = 'done') => agent('POST', `/items/${id}/step`, { step, output: `out ${step}`, result });
  const at = async () => {
    const { data } = await human('GET', `/api/items/${id}`);
    return [data.pipeline_step, data.stage_done, data.pipeline_returns];
  };
  const last = async (n = 1) => (await human('GET', `/api/items/${id}`)).data.comments.slice(-n).map((comment) => [comment.author, comment.body]);
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  await report(0);
  await report(1);
  assert.deepEqual(await at(), [2, {}, 0]);

  // Two steps side by side, in either order. The first to report is taken, and the ticket stays.
  let res = await report(3);
  assert.deepEqual([res.status, res.data.stage_waiting, res.data.pipeline_done, res.data.sent_back], [200, true, false, false]);
  assert.deepEqual(await at(), [2, { 3: 'done' }, 0]);
  assert.deepEqual(await last(), [['aider', '**Step 4/6 · Tests**\n\nout 3']]);
  res = await report(3);
  assert.deepEqual([res.status, /^Step 4 of item #\d+ has been reported already\. The ticket waits for the steps that run side by side with it\.$/.test(res.data.error)], [409, true]);
  res = await report(4);
  assert.deepEqual([res.status, /is at pipeline step 3 of 6; step 5 cannot be reported now/.test(res.data.error)], [409, true]);
  // The second completes the stage. Both satisfied: Fix is skipped, as the pipeline says.
  res = await report(2);
  assert.deepEqual([res.status, res.data.stage_waiting, res.data.moved_on, res.data.sent_back], [200, false, false, false]);
  assert.deepEqual(await at(), [5, {}, 0]);
  assert.deepEqual(await last(2), [['aider', '**Step 3/6 · Review**\n\nout 2'], ['BotTheBuilder', '**Steps 3 to 4 ran side by side · satisfied: on to step 6 (QA)**']]);

  // QA is not satisfied and says where to: back to Build. That is a send-back, and the one the limit allows.
  res = await report(5, 'send_back');
  assert.deepEqual([res.data.sent_back, res.data.limit_reached], [true, false]);
  assert.deepEqual(await at(), [1, {}, 1]);
  assert.deepEqual(await last(), [['aider', '**Step 6/6 · QA · sent back to step 2 (Build), send-back 1 of 1**\n\nout 5']]);
  await report(1);

  // Both not satisfied. Each says its own; when the last has reported the ticket goes where "not satisfied" leads:
  // on to Fix, which is not a send-back and does not count as one.
  res = await report(2, 'send_back');
  assert.deepEqual([res.data.stage_waiting, (await last())[0][1]], [true, '**Step 3/6 · Review · NOT SATISFIED**\n\nout 2']);
  res = await report(3, 'send_back');
  assert.deepEqual([res.data.stage_waiting, res.data.moved_on, res.data.sent_back, res.data.limit_reached], [false, true, false, false]);
  assert.deepEqual(await at(), [4, {}, 1]);
  assert.deepEqual(await last(2), [
    ['aider', '**Step 4/6 · Tests · NOT SATISFIED**\n\nout 3'],
    ['BotTheBuilder', '**Steps 3 to 4 ran side by side · not satisfied: on to step 5 (Fix)**\n\nNot satisfied: "Review", "Tests". Their comments above say what has to be put right: address every point of each of them.'],
  ]);
  await report(4);
  assert.deepEqual(await at(), [5, {}, 1]);
  // QA again, and the limit is used up: the ticket moves on as if satisfied, marked.
  res = await report(5, 'send_back');
  assert.deepEqual([res.data.limit_reached, res.data.pipeline_done, res.data.pipeline_unresolved], [true, true, true]);
  assert.match((await last())[0][1], /^\*\*Step 6\/6 · QA · NOT SATISFIED, but the limit of 1 send-backs is used up: moving on\*\*/);
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);

  // Sent back by the human to start at a step that runs beside another: it starts with all of them.
  const moved = await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Again.', restart_step: 3 });
  assert.deepEqual([moved.status, moved.data.resume_step], [200, 2]);
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  assert.deepEqual(await at(), [2, {}, 0]);
  // One of them asks the human something. The ticket waits, but the other can still hand in what it has.
  const asked = await agent('POST', `/items/${id}/question`, { question: 'Which one?', step: 3 });
  assert.equal(asked.status, 200);
  assert.match((await last())[0][1], /^\*\*Step 4\/6 · Tests · QUESTION for the human\*\*/);
  res = await report(2);
  assert.deepEqual([res.status, res.data.stage_waiting], [200, true]);
  res = await report(3);
  assert.equal(res.status, 409, 'the one that asked waits for the answer; its report would move the ticket');
  await human('POST', `/api/items/${id}/comments`, { body: 'The first.' });
  res = await report(3, 'send_back');
  assert.deepEqual([res.status, res.data.moved_on], [200, true]);
  assert.deepEqual(await at(), [4, {}, 0]);
  assert.match((await last())[0][1], /^\*\*Steps 3 to 4 ran side by side · not satisfied: on to step 5 \(Fix\)\*\*\n\nNot satisfied: "Tests"\./);

  // A stage whose steps go back when not satisfied: once, with everything, and it counts.
  await human('PUT', '/api/harness/pipeline', { steps: [SHAPED[1], { ...SHAPED[2], on_done: undefined, on_send_back: undefined }, SHAPED[3], { name: 'Docs check', kind: 'analyse', prompt: 'p', parallel: true }], max_returns: 2 });
  const second = await itemIn('To Do', { title: 'Second' });
  const tell = (step, result = 'done') => agent('POST', `/items/${second}/step`, { step, output: `out ${step}`, result });
  await agent('POST', `/items/${second}/claim`, { agent: 'aider' });
  await tell(0);
  await tell(2, 'send_back');
  await tell(1);
  res = await tell(3, 'send_back');
  assert.deepEqual([res.data.sent_back, res.data.pipeline_step, res.data.pipeline_returns], [true, 0, 1]);
  assert.equal(res.data.comments.at(-1).body, '**Steps 2 to 4 ran side by side · sent back to step 1 (Build), send-back 1 of 2**\n\nNot satisfied: "Tests", "Docs check". Their comments above say what has to be put right: address every point of each of them.');
  await tell(0);
  for (const step of [1, 2, 3]) res = await tell(step);
  assert.deepEqual([res.data.pipeline_done, res.data.comments.at(-1).body], [true, '**Step 4/4 · Docs check**\n\nout 3'], 'all satisfied and on to what comes next anyway: nothing more to say');
});

test('the harness starts a container for each step that runs side by side, as far as there is room', async (t) => {
  const launcher = parallelLauncher(3);
  let clock = 1_000_000;
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = () => {
    clock += 60_000;
    return harness.tick();
  };
  // What was started since `from`: the slot, the ticket, and the step the container was told to do (null: it finds out itself).
  const started = (from = 0) => launcher.starts.slice(from).map((payload) => [payload.slot, Number(payload.env.HARNESS_TICKET), payload.env.HARNESS_STEP ?? null]);
  const report = (id, step, result = 'done') => agent('POST', `/items/${id}/step`, { step, output: 'out', result });
  const runsOf = async (id) => (await human('GET', `/api/items/${id}`)).data.runs.map((run) => [run.slot, run.step_name, run.outcome]);
  await human('PUT', '/api/harness/pipeline', { steps: [SHAPED[1], { name: 'Review', kind: 'analyse', prompt: 'p' }, SHAPED[3], { name: 'Shots', kind: 'screenshot', url: 'http://localhost:1/', parallel: true }] });
  await human('PATCH', '/api/harness/config', { max_parallel: 3 });
  const a = await itemIn('To Do', { title: 'A', project: 'alpha' });

  // The first step is one container, as ever, and is told nothing about steps.
  await next();
  assert.deepEqual(started(), [[0, a, null]]);
  await agent('POST', `/items/${a}/claim`, { agent: 'aider' });
  await report(a, 0);
  launcher.exit(0);
  // Three steps side by side: three containers, each told which step is its own.
  let view = await next();
  assert.deepEqual(started(1), [[0, a, '1'], [1, a, '2'], [2, a, '3']]);
  assert.deepEqual([view.workers.length, view.workers[0].beside, view.workers[0].reported], [1, [1, 2, 3], []]);
  await next();
  assert.equal(launcher.starts.length, 4, 'nothing is started twice');
  // Each run is recorded for its own step, with what that step used and how it ended.
  assert.deepEqual((await agent('POST', `/items/${a}/usage`, { tokens_sent: 500, tokens_received: 50, step: 1 })).data, { recorded: true });
  await report(a, 2, 'send_back');
  launcher.exit(1);
  view = await next();
  assert.deepEqual(view.workers[0].reported, [2]);
  assert.deepEqual(await runsOf(a), [[0, 'Build', 'done'], [0, 'Review', null], [1, 'Tests', 'sent_back'], [2, 'Shots', null]]);
  assert.equal(launcher.starts.length, 4, 'the step that has reported is not started again while the others are at work');
  // One of them fails: the ticket is set aside. The third still hands in its result.
  launcher.exit(0, 1);
  await next();
  let ticket = (await human('GET', `/api/items/${a}`)).data;
  assert.deepEqual([ticket.hold_kind, /Its step 2 \(Review\) failed/.test(ticket.hold_reason)], ['failed', true]);
  assert.equal((await report(a, 3)).status, 200);
  launcher.exit(2);
  await next();
  assert.equal(launcher.starts.length, 4, 'on hold: nothing is started for it');
  // Resumed: only the step that failed is done again.
  assert.equal((await human('POST', `/api/items/${a}/resume`)).status, 200);
  await next();
  assert.deepEqual(started(4), [[0, a, '1']]);
  ticket = (await human('GET', `/api/items/${a}`)).data;
  assert.deepEqual(ticket.runs.map((run) => [run.step_name, run.outcome, run.tokens_sent]), [['Build', 'done', null], ['Review', 'failed', 500], ['Tests', 'sent_back', null], ['Shots', 'done', null], ['Review', null, null]]);
  // It reports: the stage is complete, one step was not satisfied, and the ticket goes back to Build.
  const res = await report(a, 1);
  assert.deepEqual([res.data.sent_back, res.data.pipeline_step], [true, 0]);
  launcher.exit(0);
  await next();
  assert.deepEqual(started(5), [[0, a, null]], 'one step again: one container');

  // With room for one container only, steps "side by side" are done one after the other.
  await human('PATCH', '/api/harness/config', { max_parallel: 1 });
  await report(a, 0);
  launcher.exit(0);
  await next();
  assert.deepEqual(started(6), [[0, a, '1']]);
  await next();
  assert.equal(launcher.starts.length, 7);
  await report(a, 1);
  launcher.exit(0);
  await next();
  assert.deepEqual(started(7), [[0, a, '2']]);
  await report(a, 2);
  launcher.exit(0);
  await next();
  assert.deepEqual(started(8), [[0, a, '3']]);
  // The last one reports: the pipeline is done, and one more container hands the ticket over.
  assert.equal((await report(a, 3)).data.pipeline_done, true);
  launcher.exit(0);
  await next();
  assert.deepEqual(started(9), [[0, a, null]]);
});

test('a pipeline step can name its own coding tool and its own model; left out, the harness settings apply', async (t) => {
  const launcher = fakeLauncher();
  let clock = 1_000_000;
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = () => {
    clock += 60_000;
    return harness.tick();
  };
  assert.deepEqual(TOOLS, ['aider', 'claude', 'custom']);

  // The pipeline: what a step names is kept, what it leaves out is not stored at all.
  const plan = { name: 'Plan', kind: 'analyse', prompt: 'Plan it.', tool: 'claude', model: 'opus' };
  const saved = await human('PUT', '/api/harness/pipeline', {
    steps: [plan, { name: 'Build', kind: 'code', prompt: 'Build it.', tool: '', model: '  ' }, { name: 'Test', kind: 'test', command: 'npm test', tool: 'claude', model: 'opus' }, { name: 'Review', kind: 'analyse', prompt: 'Review it.', model: 'org/Model-GGUF:Q4' }],
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.steps, [
    plan,
    { name: 'Build', kind: 'code', prompt: 'Build it.' },
    { name: 'Test', kind: 'test', command: 'npm test' }, // a command needs neither
    { name: 'Review', kind: 'analyse', prompt: 'Review it.', model: 'org/Model-GGUF:Q4' },
  ]);
  assert.deepEqual((await agent('GET', '/pipeline')).data.steps[0], plan, 'the harness is told');
  for (const [field, value, message] of [['tool', 'cursor', /tool must be one of: aider, claude, custom/], ['tool', 7, /tool must be one of/], ['model', 'two words', /model contains characters/], ['model', 5, /model must be a single line/]]) {
    const bad = await human('PUT', '/api/harness/pipeline', { steps: [{ ...plan, [field]: value }] });
    assert.equal(bad.status, 422, `${field} ${value}`);
    assert.match(bad.data.error, message);
  }

  // The setting for steps that name no tool. Only a tool other than Aider is mentioned to the harness.
  assert.equal((await human('PATCH', '/api/harness/config', { tool: 'vim' })).status, 422);
  const config = await human('PATCH', '/api/harness/config', { tool: 'custom', model: 'sonnet', variables: { ANTHROPIC_API_KEY: 'sk-ant-test-value', ANTHROPIC_BASE_URL: 'http://gateway.local', CLAUDE_CODE_USE_BEDROCK: '1' } });
  assert.equal(config.status, 200);
  assert.equal(config.data.tool, 'custom');
  assert.deepEqual(config.data.variables.map((variable) => [variable.name, variable.secret]), [['ANTHROPIC_API_KEY', true], ['ANTHROPIC_BASE_URL', false], ['CLAUDE_CODE_USE_BEDROCK', false]]);
  assert.equal(harnessEnv({ ...config.data, variables: {} }).HARNESS_TOOL, 'custom');
  assert.equal('HARNESS_TOOL' in harnessEnv({ tool: 'aider', variables: {}, timeout_minutes: 60 }), false);

  // Each run notes the tool and the model that did it: the step's own where it names them.
  const id = await itemIn('To Do');
  await next();
  assert.equal(launcher.starts[0].env.HARNESS_TOOL, 'custom');
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  for (const step of [0, 1, 2]) {
    await agent('POST', `/items/${id}/step`, { step, output: 'done' });
    launcher.state = { state: 'exited', exit_code: 0 };
    await next();
  }
  const runs = (await human('GET', `/api/items/${id}`)).data.runs;
  assert.deepEqual(runs.map((run) => [run.step_name, run.tool, run.model]), [['Plan', 'claude', 'opus'], ['Build', 'custom', 'sonnet'], ['Test', '', ''], ['Review', 'custom', 'org/Model-GGUF:Q4']]);

  // The launcher: Claude Code's own settings may come from a caller, the commands that are run may not.
  assert.deepEqual(callerEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://x', CLAUDE_CODE_USE_BEDROCK: '1', HARNESS_TOOL: 'claude', HARNESS_MODEL_PREFIX: 'openai/' }), { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://x', CLAUDE_CODE_USE_BEDROCK: '1', HARNESS_TOOL: 'claude', HARNESS_MODEL_PREFIX: 'openai/' });
  for (const name of ['HARNESS_CLAUDE_CMD', 'HARNESS_AGENT_CMD']) assert.throws(() => callerEnv({ [name]: 'sh -c evil' }), Refused, name);
  assert.equal(forwardedEnv({ HARNESS_AGENT_CMD: 'my-agent --run', ANTHROPIC_API_KEY: 'k' }).HARNESS_AGENT_CMD, 'my-agent --run', 'the host\'s own .env is where such a command comes from');
});

test('a screenshot step is defined by the pages to show; the agent can attach pictures of the running app, and nothing else', async (t) => {
  const { human, agent, itemIn, base } = await start(t);
  const code = { name: 'Build', kind: 'code', prompt: 'Build it.' };
  const shot = { name: 'Look at it', kind: 'screenshot', command: ' npm start ', url: 'http://localhost:3000/,  http://127.0.0.1:3000/settings', tool: 'claude', model: 'opus', prompt: 'ignored' };
  const saved = await human('PUT', '/api/harness/pipeline', { steps: [code, shot, { name: 'QA', kind: 'analyse', prompt: 'Check it.' }, { name: 'Static', kind: 'screenshot', url: 'http://localhost:8000/' }] });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.steps[1], { name: 'Look at it', kind: 'screenshot', url: 'http://localhost:3000/ http://127.0.0.1:3000/settings', command: 'npm start' }, 'the pages and the command; a step without a model has no tool or model');
  assert.deepEqual(saved.data.steps[3], { name: 'Static', kind: 'screenshot', url: 'http://localhost:8000/' }, 'the command is optional');
  for (const [bad, message] of [
    [{ ...shot, url: '' }, /url is required/],
    [{ ...shot, url: 'https://example.com/' }, /each starting with http:\/\/localhost/],
    [{ ...shot, url: 'http://localhost:3000/ file:///etc/passwd' }, /each starting with http:\/\/localhost/],
    [{ ...shot, url: Array.from({ length: 6 }, (unused, n) => `http://localhost:3000/${n}`).join(' ') }, /1 to 5 addresses/],
  ]) {
    const refused = await human('PUT', '/api/harness/pipeline', { steps: [code, bad] });
    assert.equal(refused.status, 422, bad.url);
    assert.match(refused.data.error, message);
  }
  const early = await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Plan', kind: 'analyse', prompt: 'p' }, shot] });
  assert.match(early.data.error, /a screenshot step needs a code step somewhere before it/);
  // What it finds wrong is for the code step to put right, and report steps skip over it when they send back.
  assert.deepEqual([sendBackTarget(saved.data.steps, 1), sendBackTarget(saved.data.steps, 2), sendBackTarget(saved.data.steps, 3)], [0, 0, 0]);

  // The pictures: only images, only while the item is being worked on, and a limited number.
  const id = await itemIn('To Do');
  const send = async (query, body, token = TOKEN) => {
    const res = await fetch(`${base}/api/agent/items/${id}/screenshots${query}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body });
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await send('?step=1', MEDIA.png, 'wrong')).status, 401);
  assert.equal((await send('?step=1', MEDIA.png)).status, 409, 'not before the item is In Progress');
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  for (const [query, body] of [['', MEDIA.png], ['?step=x', MEDIA.png], ['?step=1', MEDIA.mp4], ['?step=1', MEDIA.gif], ['?step=1', Buffer.from('<html>not a picture</html>')]]) {
    assert.equal((await send(query, body)).status, 422, query);
  }
  const first = await send('?step=1&name=step-2-page-1.png&fresh=1', MEDIA.png);
  assert.deepEqual([first.status, first.data.name, first.data.mime, first.data.source, first.data.step], [201, 'step-2-page-1.png', 'image/png', 'agent', 1]);
  await send('?step=1&name=step-2-page-2.png', MEDIA.jpeg);
  await send('?step=3&name=step-4-page-1.png', MEDIA.png);
  const names = async () => (await human('GET', `/api/items/${id}`)).data.attachments.map((entry) => [entry.name, entry.source, entry.step]);
  assert.deepEqual(await names(), [['step-2-page-1.jpg', 'agent', 1], ['step-2-page-2.jpg', 'agent', 1], ['step-4-page-1.png', 'agent', 3]].map((entry, index) => (index === 0 ? ['step-2-page-1.png', 'agent', 1] : entry)));
  // A step that is repeated replaces its own pictures, and only those.
  await send('?step=1&name=step-2-page-1.png&fresh=1', MEDIA.png);
  assert.deepEqual(await names(), [['step-4-page-1.png', 'agent', 3], ['step-2-page-1.png', 'agent', 1]]);
  // What the human attaches is counted apart, and is untouched by all this.
  const own = await fetch(`${base}/api/items/${id}/attachments?name=mockup.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: MEDIA.png });
  assert.deepEqual([own.status, (await own.json()).source], [201, 'human']);
  for (let n = 0; n < 6; n++) assert.equal((await send(`?step=5&name=more-${n}.png`, MEDIA.png)).status, 201, String(n));
  const full = await send('?step=5&name=one-too-many.png', MEDIA.png);
  assert.deepEqual([full.status, full.data.error], [409, `Item #${id} already has 8 screenshots.`]);
  assert.equal((await human('GET', `/api/items/${id}`)).data.attachments.filter((entry) => entry.source === 'human').length, 1);
  // The agent sees them like any attachment, and the human can remove one.
  const shown = (await agent('GET', `/items/${id}`)).data.attachments;
  assert.equal(shown.filter((entry) => entry.source === 'agent').length, 8);
  assert.equal((await human('DELETE', `/api/items/${id}/attachments/${shown[0].id}`)).status, 204);
});
