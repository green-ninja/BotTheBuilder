// The agent's side of the API (/api/agent): what an agent may read, and the few things it may do to an item.
// Every route needs the agent token.
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { pipelineShape, stageExits, stageOf, stagesOf } from '../public/pipeline.js';
import { bearerOf, sha256 } from './auth.js';
import {
  MAX_BUDGET_USD,
  MAX_DIGEST,
  MAX_LESSON,
  MAX_PENDING_LESSONS_PER_ITEM,
  MAX_SCREENSHOTS,
  MAX_SCREENSHOT_BYTES,
  MAX_SUGGESTIONS_PER_ITEM,
  MAX_SUGGESTION_TEXT,
  MAX_TITLE,
  MAX_TOKENS,
  ROOT,
} from './constants.js';
import { loadPipeline, startStep } from './pipeline-config.js';
import {
  HttpError,
  agentName,
  attachmentName,
  bodyOf,
  optionalText,
  planTickets,
  requiredText,
  reviewPayload,
  singleLine,
  sniffMedia,
  statusFilter,
} from './validation.js';
import { AGENT_ARCHIVED_HINT, assertNotArchived, assertNotWaiting, checkTransition } from './workflow.js';

/** Registers the agent's routes on `app`. `existingItem` and `sendAttachment` are createApp's. */
export function agentRoutes(app, { db, token, harness, existingItem, sendAttachment }) {
  const expectedToken = sha256(token);

  // --- Agent endpoints (bearer token) -----------------------------------------

  app.use('/api/agent', (req, res, next) => {
    const presented = bearerOf(req);
    if (!presented || !timingSafeEqual(sha256(presented), expectedToken)) {
      res.set('WWW-Authenticate', 'Bearer');
      throw new HttpError(401, 'Missing or invalid agent token. Send "Authorization: Bearer <AGENT_TOKEN>".');
    }
    next();
  });

  app.get('/api/agent/instructions', (req, res) => {
    res.type('text/plain').send(readFileSync(join(ROOT, 'AGENT_API.md'), 'utf8'));
  });

  app.get('/api/agent/next', (req, res) => {
    const item = db.nextItem();
    if (!item) return res.status(204).end();
    res.json(item);
  });

  app.get('/api/agent/items', (req, res) => {
    res.json(db.listItems({ status: statusFilter(req.query.status), byPriority: true }));
  });

  app.get('/api/agent/items/:id', (req, res) => {
    res.json(db.getItemDetail(existingItem(req).id));
  });

  // The agent can look at what the human attached; adding and removing attachments is the human's.
  app.get('/api/agent/items/:id/attachments/:attachment', sendAttachment);

  // A picture the harness took of the running app in a screenshot step. The agent can add these, and only these:
  // images, while it works on the item, a limited number, and a repeated step replaces its earlier pictures.
  app.post('/api/agent/items/:id/screenshots', express.raw({ type: () => true, limit: MAX_SCREENSHOT_BYTES }), (req, res) => {
    const item = existingItem(req);
    const data = req.body;
    const step = Number(req.query.step);
    if (!Number.isInteger(step) || step < 0 || step > 99) throw new HttpError(422, 'step is required: the index of the pipeline step that took the picture');
    if (!Buffer.isBuffer(data) || data.length === 0) throw new HttpError(422, 'The request body must be the picture itself: a PNG or JPEG image.');
    const kind = sniffMedia(data);
    if (!kind || !['image/png', 'image/jpeg'].includes(kind.mime)) throw new HttpError(422, 'A screenshot must be a PNG or JPEG image.');
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Screenshots can only be added while it is "In Progress".`);
    if (req.query.fresh === '1') db.clearScreenshots(item.id, step);
    if (db.countAttachments(item.id, 'agent') >= MAX_SCREENSHOTS) throw new HttpError(409, `Item #${item.id} already has ${MAX_SCREENSHOTS} screenshots.`);
    const name = attachmentName(typeof req.query.name === 'string' ? req.query.name : '', kind.ext, 'screenshot');
    res.status(201).json(db.addAttachment(item.id, { name, mime: kind.mime, data, source: 'agent', step }, item.claimed_by ?? 'agent'));
  });

  app.post('/api/agent/items/:id/claim', (req, res) => {
    const item = existingItem(req);
    const agent = agentName(bodyOf(req).agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status === 'To Do' && item.blockers_open.length > 0) {
      throw new HttpError(409, `Item #${item.id} cannot be claimed yet: it is blocked by ${item.blockers_open.map((id) => `#${id}`).join(', ')}, which must be Done first${harness.buildsOnReview() ? ' (or in Review with work that can be built on)' : ''}. Poll for the next item.`);
    }
    // A rejected ticket may start at a later step than the first; the pipeline may have become shorter since.
    const step = startStep(loadPipeline(db, item.project).steps, item.resume_step);
    if (checkTransition('agent', item.status, 'In Progress') || !db.claimItem(item.id, agent, { step })) {
      const holder = item.claimed_by ? ` and claimed by "${item.claimed_by}"` : '';
      throw new HttpError(409, `Item #${item.id} cannot be claimed: it is in "${item.status}"${holder}. Agents can only claim unclaimed items in "To Do".`);
    }
    res.json(db.getItemDetail(item.id));
  });

  app.post('/api/agent/items/:id/comment', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const text = requiredText(body.body, 'body');
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status === 'Backlog' || item.status === 'Done') {
      throw new HttpError(409, `Agents may not comment on items in "${item.status}".`);
    }
    res.status(201).json(db.addComment(item.id, author, text));
  });

  app.post('/api/agent/items/:id/suggestions', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const title = singleLine(requiredText(body.title, 'title', MAX_TITLE), 'title', MAX_TITLE);
    const description = optionalText(body.description, 'description', MAX_SUGGESTION_TEXT)?.trim() ?? '';
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Follow-up work can only be suggested while working on an item that is "In Progress".`);
    if (db.pendingSuggestionsOf(item.id) >= MAX_SUGGESTIONS_PER_ITEM) {
      throw new HttpError(409, `Item #${item.id} already has ${MAX_SUGGESTIONS_PER_ITEM} suggestions waiting for the human. Suggest no more for now.`);
    }
    const suggestion = db.addSuggestion(item, { title, description, author });
    // A title the project already has, as a ticket or as an earlier suggestion, is not stored again.
    if (!suggestion) return res.json({ stored: false, reason: `The project already has a ticket or a suggestion titled "${title}".` });
    res.status(201).json({ stored: true, suggestion });
  });

  // The agent proposes a lesson: a rule it had to learn on this item that will hold for later ones. The human decides.
  app.post('/api/agent/items/:id/lessons', (req, res) => {
    const item = existingItem(req);
    const text = requiredText(bodyOf(req).text, 'text', MAX_LESSON).replace(/\s+/g, ' ');
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". A lesson can only be proposed while working on an item that is "In Progress".`);
    if (db.pendingLessonsOf(item.id) >= MAX_PENDING_LESSONS_PER_ITEM) throw new HttpError(409, `Item #${item.id} already has ${MAX_PENDING_LESSONS_PER_ITEM} lessons waiting for the human. Propose no more for now.`);
    const lesson = db.addLesson({ project: item.project, text, source: 'agent', item_id: item.id, status: 'pending' });
    if (!lesson) return res.json({ stored: false, reason: 'The project has that lesson already, or the human turned it down before.' });
    return res.status(201).json({ stored: true, lesson });
  });

  app.post('/api/agent/items/:id/question', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const question = requiredText(body.question, 'question');
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". A question can only be asked about an item that is "In Progress".`);
    assertNotWaiting(item);
    const { steps } = loadPipeline(db, item.project);
    // step: which step asks, where the ticket is on several at once. Otherwise it is the one the ticket is on.
    const beside = stagesOf(steps)[stageOf(steps, item.pipeline_step ?? 0)]?.steps ?? [];
    const step = Number.isInteger(body.step) && beside.includes(body.step) ? body.step : (item.pipeline_step ?? 0);
    const where = item.pipeline_step !== null && step < steps.length ? `Step ${step + 1}/${steps.length} · ${steps[step].name} · ` : '';
    if (!db.askQuestion(item.id, author, `**${where}QUESTION for the human**\n\n${question}`)) {
      throw new HttpError(409, `Item #${item.id} is no longer "In Progress".`);
    }
    db.noteRunOutcome(item.id, 'question', beside.length > 1 ? step : null);
    harness.notify('question', item, `Ticket #${item.id} "${item.title}" needs your answer: ${question.slice(0, 300)}`);
    res.json(db.getItemDetail(item.id));
  });

  // What the coding tool used in the harness run that is under way for the item. Reported once per run, whatever its outcome.
  app.post('/api/agent/items/:id/usage', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const whole = (name) => {
      if (!Number.isInteger(body[name]) || body[name] < 0 || body[name] > MAX_TOKENS) throw new HttpError(422, `${name} is required: a whole number of tokens, 0 or more`);
      return body[name];
    };
    const usage = { tokens_sent: whole('tokens_sent'), tokens_received: whole('tokens_received'), cost_usd: null };
    if (body.cost_usd !== undefined && body.cost_usd !== null) {
      if (typeof body.cost_usd !== 'number' || !Number.isFinite(body.cost_usd) || body.cost_usd < 0 || body.cost_usd > MAX_BUDGET_USD) throw new HttpError(422, 'cost_usd must be an amount in US dollars, 0 or more (or left out if the price is not known)');
      usage.cost_usd = body.cost_usd;
    }
    // recorded: false if no harness run is under way for the item (an agent that was not started by BotTheBuilder).
    // step: which of the item's runs this is about, where several are under way (steps side by side).
    res.json({ recorded: db.noteRunUsage(item.id, usage, Number.isInteger(body.step) && body.step >= 0 ? body.step : null) });
  });

  // The agent hands in the summary it wrote of the older comments; from then on it is given to the model in their place.
  app.post('/api/agent/items/:id/digest', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const summary = requiredText(body.summary, 'summary', MAX_DIGEST);
    if (!Number.isInteger(body.upto) || body.upto < 1) throw new HttpError(422, 'upto is required: the id of the last comment the summary covers');
    const actor = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Its conversation can only be summarised while working on it ("In Progress").`);
    const stored = db.setDigest(item.id, { summary, upto: body.upto }, actor);
    if (!stored) throw new HttpError(422, `upto must be the id of a comment of item #${item.id}, and not lie before what the summary there is covers`);
    res.json({ stored: true, digest: stored.digest });
  });

  // A plan as the agent that writes its tickets needs it: the goal, and the tickets the project already has.
  app.get('/api/agent/plans/:id', (req, res) => {
    const plan = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getPlan(Number(req.params.id)) : undefined;
    if (!plan) throw new HttpError(404, `There is no plan ${req.params.id.slice(0, 20)}`);
    const existing = db
      .listItems({ project: plan.project })
      .filter((item) => item.status !== 'Done')
      .slice(0, 100)
      .map((item) => ({ id: item.id, title: item.title, status: item.status }));
    res.json({ id: plan.id, project: plan.project, goal: plan.goal, status: plan.status, existing });
  });

  // The agent hands in its proposal, or says why there is none. Either way the plan stops being written.
  app.post('/api/agent/plans/:id/result', (req, res) => {
    const plan = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getPlan(Number(req.params.id)) : undefined;
    if (!plan) throw new HttpError(404, `There is no plan ${req.params.id.slice(0, 20)}`);
    const body = bodyOf(req);
    const usage = body.usage && typeof body.usage === 'object' ? body.usage : {};
    const whole = (value) => (Number.isInteger(value) && value >= 0 && value <= MAX_TOKENS ? value : null);
    const used = { tokens_sent: whole(usage.tokens_sent), tokens_received: whole(usage.tokens_received), cost_usd: typeof usage.cost_usd === 'number' && usage.cost_usd >= 0 && usage.cost_usd <= MAX_BUDGET_USD ? usage.cost_usd : null };
    let outcome;
    if (body.error !== undefined) outcome = { error: requiredText(body.error, 'error', 20_000) };
    else {
      try {
        outcome = { tickets: planTickets(body.tickets) };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        // A proposal that cannot be used is the plan's failure, said in the plan, not an error for the agent to deal with.
        outcome = { error: `The agent's proposal could not be used: ${err.message}.` };
      }
    }
    if (!db.finishPlan(plan.id, { ...outcome, usage: used })) throw new HttpError(409, `Plan ${plan.id} is ${plan.status}: it is not being written, so no result is taken for it.`);
    res.json(db.getPlan(plan.id));
  });

  app.get('/api/agent/pipeline', (req, res) => {
    // ?project= gives the pipeline for tickets of that project, which may have its own.
    const project = typeof req.query.project === 'string' ? req.query.project : '';
    const { steps, max_returns, questions, general_prompt } = loadPipeline(db, project);
    // lessons: what the project has learned from rejected work. They hold in every step, like the general instructions.
    // shape: the stages and where a ticket goes from each, worked out here so that the harness need not know the rules.
    res.json({ steps, max_returns, questions, general_prompt, shape: pipelineShape(steps), lessons: db.activeLessons(project) });
  });

  app.post('/api/agent/items/:id/step', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    if (!Number.isInteger(body.step) || body.step < 0) throw new HttpError(422, 'step is required: the index (0 = first) of the pipeline step that was run');
    const result = body.result ?? 'done';
    if (!['done', 'send_back'].includes(result)) throw new HttpError(422, 'result must be "done" or "send_back"');
    const output = requiredText(body.output, 'output');
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') {
      throw new HttpError(409, `Item #${item.id} is in "${item.status}". Pipeline steps can only be reported while it is "In Progress".`);
    }
    const { steps, max_returns } = loadPipeline(db, item.project);
    const current = item.pipeline_step ?? 0;
    const step = body.step;
    const stages = stagesOf(steps);
    const number = stageOf(steps, current);
    const stage = stages[number];
    if (!stage || !stage.steps.includes(step)) {
      throw new HttpError(409, `Item #${item.id} is at pipeline step ${current + 1} of ${steps.length}; step ${step + 1} cannot be reported now.`);
    }
    const alone = stage.steps.length === 1;
    // A ticket that waits for an answer takes no report from the step that asked. Steps beside it may still hand in theirs.
    if (alone) assertNotWaiting(item);
    if (item.stage_done[step] !== undefined) {
      throw new HttpError(409, `Step ${step + 1} of item #${item.id} has been reported already. The ticket waits for the steps that run side by side with it.`);
    }
    const exits = stageExits(steps)[number];
    if (result === 'send_back' && exits.back < 0) {
      throw new HttpError(409, `Step ${step + 1} of the pipeline has no step before it that the ticket could be sent back to.`);
    }
    const called = (target) => `step ${stages[target].first + 1} (${steps[stages[target].first].name})`;
    const title = `Step ${step + 1}/${steps.length} · ${steps[step].name}`;

    // The ticket leaves the stage when all its steps have reported. If one of them is not satisfied it goes where
    // "not satisfied" leads: back to an earlier step as long as the limit of send-backs allows, or on to a later
    // one, which is not a send-back. Past the limit the ticket moves on as if satisfied, marked unresolved, so that
    // it reaches the human instead of looping forever.
    const outcome = db.reportStep(item.id, { first: stage.first, steps: stage.steps, step, result, author }, (results, complete) => {
      if (!complete) return { body: `**${title}${result === 'send_back' ? ' · NOT SATISFIED' : ''}**\n\n${output}` };
      const failed = stage.steps.filter((index) => results[index] === 'send_back');
      const backward = failed.length > 0 && exits.back < number;
      const sentBack = backward && item.pipeline_returns < max_returns;
      const onward = failed.length > 0 && !backward; // "not satisfied" leads to a later step
      const limitReached = backward && !sentBack;
      const to = sentBack || onward ? exits.back : exits.done;
      const next = to === 'end' ? steps.length : stages[to].first;
      const skipped = !sentBack && !onward && exits.doneChosen;
      let said = '';
      if (sentBack) said = ` · sent back to ${called(to)}, send-back ${item.pipeline_returns + 1} of ${max_returns}`;
      else if (onward) said = ` · not satisfied: on to ${called(to)}`;
      else if (limitReached) said = ` · NOT SATISFIED, but the limit of ${max_returns} send-backs is used up: moving on`;
      else if (skipped) said = to === 'end' ? ' · satisfied: the remaining steps are skipped' : ` · satisfied: on to ${called(to)}`;
      const move = { next, returned: sentBack, unresolved: limitReached, onward, to };
      if (alone) return { body: `**${title}${said}**\n\n${output}`, ...move };
      // Several steps side by side: each has said its own; what follows from all of them together is said once.
      const names = (list) => list.map((index) => `"${steps[index].name}"`).join(', ');
      const range = `Steps ${stage.steps[0] + 1} to ${stage.steps.at(-1) + 1} ran side by side`;
      let note = null;
      if (failed.length > 0) {
        note = `**${range}${said}**\n\nNot satisfied: ${names(failed)}.${sentBack || onward ? ' Their comments above say what has to be put right: address every point of each of them.' : ''}`;
      } else if (skipped) {
        note = `**${range}${said}**`;
      }
      return { body: `**${title}${result === 'send_back' ? ' · NOT SATISFIED' : ''}**\n\n${output}`, note, ...move };
    });
    if (!outcome) throw new HttpError(409, `Item #${item.id} is no longer at pipeline step ${step + 1}.`);
    // What the run of this step is recorded as: it sent the ticket back if it was not satisfied and that counts.
    const wouldReturn = result === 'send_back' && (exits.back > number || item.pipeline_returns < max_returns);
    db.noteRunOutcome(item.id, wouldReturn ? 'sent_back' : 'done', alone ? null : step);
    res.json({
      ...db.getItemDetail(item.id),
      // stage_waiting: the step is taken, and the ticket waits for the steps beside it before it moves.
      stage_waiting: !outcome.complete,
      pipeline_done: outcome.complete && outcome.next >= steps.length,
      sent_back: outcome.complete && outcome.returned,
      moved_on: outcome.complete && Boolean(outcome.onward),
      limit_reached: outcome.complete && outcome.unresolved,
    });
  });

  app.post('/api/agent/items/:id/review', (req, res) => {
    const item = existingItem(req);
    const review = reviewPayload(bodyOf(req));
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status === 'In Progress') assertNotWaiting(item);
    if (checkTransition('agent', item.status, 'Review') || !db.submitReview(item.id, review)) {
      throw new HttpError(409, `Item #${item.id} cannot be submitted for review: it is in "${item.status}". Agents can only submit items that are "In Progress".`);
    }
    // Note that an agent's work is waiting on this ticket's branch, in its project's repository.
    db.recordWork(item.id, item.project);
    db.noteRunOutcome(item.id, 'done');
    harness.notify('review', item, `Ticket #${item.id} "${item.title}" is ready for your review.`);
    // A project that delivers by pull request has the branch pushed and the pull request opened now; nobody waits for it.
    harness.publishLater(db.getItem(item.id));
    res.json(db.getItemDetail(item.id));
  });
}
