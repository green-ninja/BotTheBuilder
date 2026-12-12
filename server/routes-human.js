// The human's side of the API, which the board uses: projects, items, attachments, the backup, suggestions,
// lessons, replays, plans and the harness control. Behind the board key (the lock is middleware in createApp).
import { createReadStream, rmSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream';
import express from 'express';
import { STATUSES } from '../db.js';
import { MAX_ATTACHMENTS, MAX_IMAGE_BYTES, MAX_LESSON, MAX_LESSONS, MAX_NOTE, MAX_NOTES, MAX_VIDEO_BYTES } from './constants.js';
import { importRows } from './csv.js';
import {
  loadPipeline,
  loadProjectSettings,
  runStats,
  saveProjectSettings,
  startStep,
  validateGeneralPrompt,
  validateMaxReturns,
  validatePipeline,
  validateQuestions,
} from './pipeline-config.js';
import {
  HttpError,
  MAX_GOAL,
  archivedFilter,
  attachmentName,
  bodyOf,
  itemFields,
  optionalIndex,
  optionalText,
  requiredText,
  singleLine,
  sniffMedia,
  statusFilter,
  withoutTickets,
} from './validation.js';
import { assertBaseApproved, sendBackBuiltOn } from './stacking.js';
import { HUMAN_ARCHIVED_HINT, assertNotArchived, assertTransition } from './workflow.js';

/**
 * Turns the notes the human made on lines of an item's changes into the text
 * that goes into the rejection comment: for each note the file and line, the
 * line itself as it stood in the diff, and what the human said about it.
 */
export function notesText(notes) {
  if (notes.length === 0) return '';
  const entries = notes.map((note) => {
    const where = `\`${note.path}:${note.line}\`${note.side === 'old' ? ' (a line that was removed)' : ''}`;
    const quoted = note.quote ? `\n  > ${note.quote}` : '';
    return `- ${where}${quoted}\n  ${note.body.replace(/\n/g, '\n  ')}`;
  });
  return `**Notes on the changes** (${notes.length}), each on the line it is about:\n\n${entries.join('\n')}`;
}

/**
 * Registers the human's routes on `app`. `existingItem` and `sendAttachment` are createApp's: the agent's routes
 * use them too.
 */
export function humanRoutes(app, { db, harness, existingItem, sendAttachment }) {
  /** Merges a ticket's branch and records it on the ticket. `consequence` completes the error message if it fails. */
  async function mergeWork(item, consequence) {
    let result;
    try {
      result = await harness.deliver(item);
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) throw Object.assign(new HttpError(409, `${err.message.replace(/\s*$/, '')} (${consequence}).`), { conflict: err.conflict });
      throw err;
    }
    if (result.merged) {
      const where = result.repo ? ` in the repository "${result.repo}"` : '';
      db.markMerged(item.id, 'BotTheBuilder', `Merged the branch \`${result.branch}\` into \`${result.base}\`${where}. The work is now on \`${result.base}\`.`);
    }
    return result;
  }

  // --- Human / UI endpoints (the board key, if the lock is on) -----------------

  app.get('/api/projects', async (req, res) => {
    res.json(await harness.projects());
  });

  /** The project a /api/projects/:name/... request is about; 404 unless it exists. */
  async function existingProject(req) {
    const name = req.params.name;
    if (!(await harness.projects()).projects.some((project) => project.name === name && name !== '')) throw new HttpError(404, `"${name.slice(0, 100)}" is not a project`);
    return name;
  }
  const projectSettingsView = (name, own) => ({ project: name, ...own, shared: { ...harness.sharedProjectSettings(), pipeline: loadPipeline(db) } });

  app.get('/api/projects/:name/settings', async (req, res) => {
    const name = await existingProject(req);
    res.json(projectSettingsView(name, loadProjectSettings(db, name)));
  });

  app.patch('/api/projects/:name/settings', async (req, res) => {
    const name = await existingProject(req);
    res.json(projectSettingsView(name, saveProjectSettings(db, name, bodyOf(req))));
  });

  // Creates a Backlog item for every open GitHub issue of the project's repository that has none yet.
  app.post('/api/projects/:name/github/import', async (req, res) => {
    const name = await existingProject(req);
    const { remote, items, skipped } = await harness.importIssues(name);
    res.status(201).json({ remote, imported: items.length, skipped, items });
  });

  app.get('/api/items', (req, res) => {
    const project = typeof req.query.project === 'string' ? req.query.project : undefined;
    res.json(db.listItems({ status: statusFilter(req.query.status), archived: archivedFilter(req.query.archived), project }));
  });

  /**
   * Checks the items an item is to wait for: each must exist, none may be the
   * item itself, and none may in turn be waiting for it (directly or through
   * others), or neither would ever be taken.
   */
  function assertBlockers(ids, itemId) {
    for (const id of ids ?? []) {
      if (id === itemId) throw new HttpError(422, `Item #${id} cannot be blocked by itself`);
      if (!db.getItem(id)) throw new HttpError(422, `blocked_by: item #${id} does not exist`);
      const seen = new Set();
      const reaches = (from) => {
        if (from === itemId) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return (db.getItem(from)?.blocked_by ?? []).some(reaches);
      };
      if (itemId !== undefined && reaches(id)) {
        throw new HttpError(422, `blocked_by: #${id} is itself waiting for #${itemId} (directly or through other items), so neither could ever start`);
      }
    }
  }

  // A new ticket belongs to the project named in the request, else to the current project.
  async function projectFor(body) {
    const { project } = itemFields({ project: body.project }, { partial: true });
    if (project === undefined) return harness.currentProject();
    await harness.assertProject(project);
    return project;
  }

  app.post('/api/items', async (req, res) => {
    const body = bodyOf(req);
    const fields = itemFields(body, { partial: false });
    assertBlockers(fields.blocked_by);
    res.status(201).json(db.createItem({ ...fields, project: await projectFor(body) }));
  });

  app.post('/api/items/import', async (req, res) => {
    const body = bodyOf(req);
    const rows = importRows(body.csv);
    const project = await projectFor(body);
    res.status(201).json(db.createItems(rows.map((row) => ({ ...row, project }))));
  });

  app.get('/api/items/:id', (req, res) => {
    res.json(db.getItemDetail(existingItem(req).id, { activity: true }));
  });

  app.patch('/api/items/:id', async (req, res) => {
    const item = existingItem(req);
    const fields = itemFields(bodyOf(req), { partial: true });
    if (fields.project !== undefined && fields.project !== item.project) {
      // The work of a ticket in progress is on a branch in its project's repository.
      if (item.status === 'In Progress') throw new HttpError(409, `Item #${item.id} is In Progress in the project "${item.project}". Move it out of In Progress before changing its project.`);
      await harness.assertProject(fields.project);
    }
    assertBlockers(fields.blocked_by, item.id);
    res.json(db.updateItem(item.id, fields));
  });

  app.delete('/api/items/:id', (req, res) => {
    db.deleteItem(existingItem(req).id);
    res.status(204).end();
  });

  app.post('/api/items/:id/move', async (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    if (!STATUSES.includes(body.status)) throw new HttpError(422, `status must be one of: ${STATUSES.join(', ')}`);
    const index = optionalIndex(body.position);
    const said = optionalText(body.comment, 'comment')?.trim() || undefined;
    // The notes the human made on lines of the changes are part of a rejection: with them, no other comment is needed.
    const rejecting = item.status === 'Review' && body.status === 'To Do';
    const notes = rejecting ? db.listNotes(item.id) : [];
    const comment = [said, notesText(notes)].filter(Boolean).join('\n\n') || undefined;
    // restart_step: where in the pipeline a ticket that goes (back) to To Do starts when it is taken next.
    let resumeStep = null;
    if (body.restart_step !== undefined && body.restart_step !== null) {
      const { steps } = loadPipeline(db, item.project);
      if (body.status !== 'To Do') throw new HttpError(422, 'restart_step can only be given when moving an item to "To Do"');
      if (!Number.isInteger(body.restart_step) || body.restart_step < 0 || body.restart_step >= steps.length) {
        throw new HttpError(422, `restart_step must be the index of a pipeline step: 0 (the first step) to ${steps.length - 1}`);
      }
      resumeStep = startStep(steps, body.restart_step) || null; // the first step is where a ticket starts anyway; steps side by side start together
    }
    // lesson: with a rejection, the rule behind it, to be kept for every later ticket of the project.
    const lesson = body.lesson === undefined || body.lesson === null || body.lesson === '' ? null : requiredText(body.lesson, 'lesson', MAX_LESSON).replace(/\s+/g, ' ');
    if (lesson && !(item.status === 'Review' && body.status === 'To Do')) throw new HttpError(422, 'lesson can only be given with a rejection ("Review" -> "To Do")');
    // Checked before anything is moved: a rejection whose lesson cannot be kept is not made half.
    if (lesson) assertRoomForLesson(item.project);
    assertNotArchived(item, HUMAN_ARCHIVED_HINT);
    assertTransition('human', item.status, body.status, { comment });
    // Work that is built on work still in Review is approved after it, never before.
    if (body.status === 'Done' && item.status !== 'Done') assertBaseApproved(item);
    // Done means delivered: the work the harness did on the ticket's branch is
    // merged into the base branch first. If that fails the ticket stays where
    // it is, and the error says why.
    if (body.status === 'Done' && item.status !== 'Done' && item.work_repo !== null && !item.merged_at) {
      if (item.pull?.state === 'open') {
        // The work is a pull request on GitHub: Done merges that. If GitHub refuses, the ticket stays where it is.
        await harness.mergePull(item);
        db.markMerged(item.id, 'BotTheBuilder', `Merged pull request #${item.pull.number} on GitHub (${item.pull.url}). Pull the base branch to have the work in your folder.`);
      } else if (harness.deliveryFor(item.project) === 'pr' && !item.pull?.number) {
        throw new HttpError(409, `Ticket #${item.id} has no pull request yet, and this project delivers by pull request. Press "Open pull request" in the ticket first (so the ticket was not moved to Done).`);
      } else if (!item.pull?.number && harness.mergesOnDone()) {
        await mergeWork(item, 'so the ticket was not moved to Done');
      }
    }
    // The merge above took a while. If the item was moved meanwhile (GitHub sent it back, an agent took it), this
    // move would undo that on the strength of what was true before: it is not made. Unless the item is where it
    // was to go anyway, which is what happens when the look at GitHub saw the merge first.
    let moved = db.moveItem(item.id, body.status, { index, comment, resumeStep, from: item.status });
    if (moved === false) {
      const current = db.getItem(item.id);
      if (current.status !== body.status) {
        throw new HttpError(409, `Item #${item.id} was moved to "${current.status}" while this request was being worked on, so it was not moved to "${body.status}".${current.merged_at ? ' Its branch has been merged, though.' : ''} Look at the ticket again, and move it if that is still right.`);
      }
      moved = current;
      if (comment) db.addComment(item.id, 'human', comment); // what the human said with the move is kept all the same
    }
    // The review of this round is over, whichever way: its notes were sent, or are no longer needed.
    if (item.status === 'Review' && body.status !== 'Review') db.clearNotes(item.id);
    // Work that leaves Review without being approved is going to change: what was built on it goes back to wait for it.
    if (item.status === 'Review' && !['Review', 'Done'].includes(moved.status)) sendBackBuiltOn(db, item);
    if (lesson) db.addLesson({ project: item.project, text: lesson, source: 'human', item_id: item.id });
    res.json(moved);
  });

  app.post('/api/items/:id/merge', async (req, res) => {
    const item = existingItem(req);
    if (!['Review', 'Done'].includes(item.status)) throw new HttpError(409, `Item #${item.id} is in "${item.status}". Its branch can be merged once it is in "Review" or "Done".`);
    const result = await mergeWork(item, 'nothing was changed');
    if (!result.merged) throw new HttpError(409, `No branch of ticket #${item.id} was found in the repository${result.repo ? ` "${result.repo}"` : ''}. There is nothing to merge.`);
    res.json(db.getItemDetail(item.id, { activity: true }));
  });

  // Publishes the item's work as a pull request on GitHub (again): pushes its branch and opens the pull request, or updates the open one.
  app.post('/api/items/:id/pr', async (req, res) => {
    const item = existingItem(req);
    if (!['Review', 'Done'].includes(item.status)) throw new HttpError(409, `Item #${item.id} is in "${item.status}". A pull request can be opened once it is in "Review".`);
    await harness.publish(item);
    await harness.syncPulls({ force: true });
    res.json(db.getItemDetail(item.id, { activity: true }));
  });

  // A note on one line of the item's changes, made while reviewing. It is sent to the agent when the item is rejected.
  app.post('/api/items/:id/notes', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const path = singleLine(requiredText(body.path, 'path', 500), 'path', 500);
    if (!Number.isInteger(body.line) || body.line < 1 || body.line > 10_000_000) throw new HttpError(422, 'line is required: the number of the line in the file');
    const side = body.side ?? 'new';
    if (!['new', 'old'].includes(side)) throw new HttpError(422, 'side must be "new" (a line of the file as it is now) or "old" (a line that was removed)');
    const quote = optionalText(body.quote, 'quote', 2000)?.replace(/[\r\n]+/g, ' ').slice(0, 300) ?? '';
    const text = requiredText(body.body, 'body', MAX_NOTE);
    if (item.status !== 'Review') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Notes on its changes can be made while it is in "Review".`);
    if (db.listNotes(item.id).length >= MAX_NOTES) throw new HttpError(409, `Item #${item.id} already has ${MAX_NOTES} notes. Reject it with those first.`);
    res.status(201).json(db.addNote(item.id, { path, line: body.line, side, quote, body: text }));
  });

  app.delete('/api/items/:id/notes/:note', (req, res) => {
    const item = existingItem(req);
    const removed = /^[1-9]\d{0,14}$/.test(req.params.note) && db.deleteNote(item.id, Number(req.params.note));
    if (!removed) throw new HttpError(404, `Item #${item.id} has no note ${req.params.note.slice(0, 20)}`);
    res.status(204).end();
  });

  // ?since=review: only what changed since the human last took the ticket out of Review.
  app.get('/api/items/:id/changes', async (req, res) => {
    const item = existingItem(req);
    const since = req.query.since;
    if (since !== undefined && since !== 'review') throw new HttpError(422, 'since must be "review" (what changed since the last review), or be left out');
    res.json(await harness.changes(item, { sinceReview: since === 'review' }));
  });

  app.get('/api/items/:id/runs/:run/log', (req, res) => {
    const item = existingItem(req);
    const log = /^[1-9]\d{0,14}$/.test(req.params.run) ? db.getRunLog(item.id, Number(req.params.run)) : undefined;
    if (log === undefined) throw new HttpError(404, `Item #${item.id} has no harness run ${req.params.run.slice(0, 20)} with a stored log`);
    res.type('text/plain').send(log);
  });

  app.post('/api/items/:id/reorder', (req, res) => {
    const item = existingItem(req);
    const index = optionalIndex(bodyOf(req).position);
    if (index === undefined) throw new HttpError(422, 'position is required (0 = top of the column)');
    assertNotArchived(item, HUMAN_ARCHIVED_HINT);
    res.json(db.moveItem(item.id, item.status, { index }));
  });

  // Takes an item off hold. An item held because its budget was used up gets the same budget once more.
  app.post('/api/items/:id/resume', (req, res) => {
    const item = existingItem(req);
    const resumed = db.resumeItem(item.id);
    if (!resumed) throw new HttpError(409, `Item #${item.id} is not on hold.`);
    harness.forget(item.id);
    res.json(resumed);
  });

  // The summary that stands in for the older comments when the item is given to a model. Writing it takes a model,
  // so the human can only ask for one (the harness writes it at the item's next step) or discard the one there is.
  app.post('/api/items/:id/digest', (req, res) => {
    const item = existingItem(req);
    assertNotArchived(item, HUMAN_ARCHIVED_HINT);
    if (item.status === 'Done') throw new HttpError(409, `Item #${item.id} is Done: no step will be run on it, so nothing would write the summary.`);
    if (db.getItemDetail(item.id).comments.length < 2) throw new HttpError(409, `Item #${item.id} has fewer than two comments: there is nothing to summarise yet.`);
    res.json(db.getItemDetail(db.requestDigest(item.id).id, { activity: true }));
  });

  app.delete('/api/items/:id/digest', (req, res) => {
    const item = existingItem(req);
    const cleared = db.clearDigest(item.id);
    if (!cleared) throw new HttpError(409, `Item #${item.id} has no summary of its conversation, and none was asked for.`);
    res.json(db.getItemDetail(cleared.id, { activity: true }));
  });

  app.post('/api/items/:id/archive', (req, res) => {
    res.json(db.archiveItem(existingItem(req).id));
  });

  app.post('/api/items/:id/unarchive', (req, res) => {
    res.json(db.unarchiveItem(existingItem(req).id));
  });

  // The file is the request body itself: no form, no multipart. Anything may be sent; what it is, is decided by its content.
  app.post('/api/items/:id/attachments', express.raw({ type: () => true, limit: MAX_VIDEO_BYTES }), (req, res) => {
    const item = existingItem(req);
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) throw new HttpError(422, 'The request body must be the file itself: an image (PNG, JPEG, GIF or WebP) or a video (MP4, MOV or WebM).');
    const kind = sniffMedia(data);
    if (!kind) throw new HttpError(422, 'This is not a PNG, JPEG, GIF or WebP image, nor an MP4, MOV or WebM video. Only those can be attached.');
    if (!kind.video && data.length > MAX_IMAGE_BYTES) throw new HttpError(413, `The image is too large: at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
    if (db.countAttachments(item.id) >= MAX_ATTACHMENTS) throw new HttpError(409, `Item #${item.id} already has ${MAX_ATTACHMENTS} attachments. Remove one first.`);
    const name = attachmentName(typeof req.query.name === 'string' ? req.query.name : '', kind.ext, kind.video ? 'video' : 'image');
    res.status(201).json(db.addAttachment(item.id, { name, mime: kind.mime, data }));
  });

  app.get('/api/items/:id/attachments/:attachment', sendAttachment);

  app.delete('/api/items/:id/attachments/:attachment', (req, res) => {
    const item = existingItem(req);
    const removed = /^[1-9]\d{0,14}$/.test(req.params.attachment) && db.deleteAttachment(item.id, Number(req.params.attachment));
    if (!removed) throw new HttpError(404, `Item #${item.id} has no attachment ${req.params.attachment.slice(0, 20)}`);
    res.status(204).end();
  });

  app.post('/api/items/:id/comments', (req, res) => {
    const item = existingItem(req);
    // A comment by the human on a ticket whose agent is waiting for an answer is that answer.
    res.status(201).json(db.addComment(item.id, 'human', requiredText(bodyOf(req).body, 'body'), { answers: Boolean(item.question_at) }));
  });

  // --- Backup -------------------------------------------------------------------

  // The whole database as one file to keep somewhere else: tickets, comments, attachments, runs and settings. It is
  // a copy made at this moment (not the live file, which may be in the middle of a write), sent and then removed.
  // The settings hold the stored credentials in plain text, which is why this is the human's and behind the key.
  app.get('/api/backup', (req, res) => {
    let file;
    try {
      file = db.snapshot();
    } catch (err) {
      throw new HttpError(500, `The copy of the database could not be written: ${err.message}`);
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    res.set({
      'Content-Type': 'application/vnd.sqlite3',
      'Content-Disposition': `attachment; filename="botthebuilder-${stamp}.db"`,
      'Content-Length': String(statSync(file).size),
      'Cache-Control': 'no-store',
    });
    // Sent or broken off, the copy has served its purpose.
    pipeline(createReadStream(file), res, () => rmSync(file, { force: true }));
  });

  // --- Suggestions for follow-up tickets (human: the board key) -----------------

  function pendingSuggestion(req) {
    const suggestion = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getSuggestion(Number(req.params.id)) : undefined;
    if (!suggestion || suggestion.status !== 'pending') throw new HttpError(404, `There is no open suggestion ${req.params.id.slice(0, 20)}`);
    return suggestion;
  }

  app.get('/api/suggestions', (req, res) => {
    res.json(db.listSuggestions({ project: typeof req.query.project === 'string' ? req.query.project : undefined }));
  });

  app.post('/api/suggestions/:id/accept', (req, res) => {
    const item = db.decideSuggestion(pendingSuggestion(req).id, 'accepted');
    if (!item) throw new HttpError(404, `There is no open suggestion ${req.params.id}`);
    res.status(201).json(item);
  });

  app.delete('/api/suggestions/:id', (req, res) => {
    db.decideSuggestion(pendingSuggestion(req).id, 'discarded');
    res.status(204).end();
  });

  // --- Lessons: what a project has learned from rejected work (human: the board key) ----

  const lessonText = (value) => requiredText(value, 'text', MAX_LESSON).replace(/\s+/g, ' ');
  function existingLesson(req) {
    const lesson = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getLesson(Number(req.params.id)) : undefined;
    if (!lesson || lesson.status === 'discarded') throw new HttpError(404, `There is no lesson ${String(req.params.id).slice(0, 20)}`);
    return lesson;
  }
  function assertRoomForLesson(project) {
    if (db.activeLessons(project).length >= MAX_LESSONS) throw new HttpError(409, `This project has ${MAX_LESSONS} lessons in force, and every one of them is read by the model at every step. Remove or merge some first.`);
  }

  app.get('/api/lessons', (req, res) => {
    res.json(db.listLessons({ project: typeof req.query.project === 'string' ? req.query.project : undefined }));
  });

  app.post('/api/lessons', async (req, res) => {
    const body = bodyOf(req);
    const text = lessonText(body.text);
    const project = await projectFor(body);
    assertRoomForLesson(project);
    const lesson = db.addLesson({ project, text, source: 'human' });
    if (!lesson) throw new HttpError(409, 'This project has that lesson already (or had it, and it was discarded).');
    res.status(201).json(lesson);
  });

  // Changes the words of a lesson, or its status: "active" keeps a proposed one, "discarded" drops one.
  app.patch('/api/lessons/:id', (req, res) => {
    const lesson = existingLesson(req);
    const body = bodyOf(req);
    if (body.status !== undefined && !['active', 'discarded'].includes(body.status)) throw new HttpError(422, 'status must be "active" (keep it) or "discarded" (drop it)');
    if (body.status === 'active' && lesson.status !== 'active') assertRoomForLesson(lesson.project);
    res.json(db.updateLesson(lesson.id, { text: body.text === undefined ? undefined : lessonText(body.text), status: body.status }));
  });

  // --- Replays: the same ticket done again another way (human: the board key) ----

  app.post('/api/items/:id/replay', (req, res) => {
    const item = existingItem(req);
    const { run_model = '', run_tool = '' } = itemFields({ run_model: bodyOf(req).model ?? '', run_tool: bodyOf(req).tool ?? '' }, { partial: true });
    res.status(201).json(db.replayItem(item.id, { run_model, run_tool }));
  });

  // An item beside its replays: what each one took, so that models, tools and pipelines can be told apart by their results.
  app.get('/api/items/:id/compare', (req, res) => {
    const item = existingItem(req);
    res.json(
      db.replayFamily(item.id).map((entry) => {
        const runs = db.listRuns(entry.id);
        const models = [...new Set(runs.map((run) => [run.tool && run.tool !== 'aider' ? run.tool : '', run.model].filter(Boolean).join(' ')).filter(Boolean))];
        return {
          id: entry.id,
          title: entry.title,
          status: entry.status,
          replay_of: entry.replay_of,
          run_model: entry.run_model,
          run_tool: entry.run_tool,
          models,
          runs: runs.length,
          seconds: runs.reduce((sum, run) => sum + (run.seconds ?? 0), 0),
          sent_back: runs.filter((run) => run.outcome === 'sent_back').length,
          failed: runs.filter((run) => run.outcome === 'failed').length,
          unresolved: entry.pipeline_unresolved,
          ...db.itemSpend(entry.id).total,
        };
      }),
    );
  });

  // --- Plans: a goal broken down into tickets (human: the board key) ------------

  function existingPlan(req) {
    const plan = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getPlan(Number(req.params.id)) : undefined;
    if (!plan) throw new HttpError(404, `There is no plan ${String(req.params.id).slice(0, 20)}`);
    return plan;
  }

  app.get('/api/plans', (req, res) => {
    res.json(db.listPlans({ project: typeof req.query.project === 'string' ? req.query.project : undefined }));
  });

  app.post('/api/plans', async (req, res) => {
    const body = bodyOf(req);
    const goal = requiredText(body.goal, 'goal', MAX_GOAL);
    const project = await projectFor(body);
    // The agent that writes the tickets has to read the project, so there must be one.
    if (project === '') throw new HttpError(422, 'A plan needs a project: choose the project the tickets are for.');
    res.status(201).json(db.createPlan({ project, goal }));
  });

  app.get('/api/plans/:id', (req, res) => {
    res.json(existingPlan(req));
  });

  // Turns the proposal into Backlog items. `skip` lists the positions (from 1) of proposed tickets to leave out.
  app.post('/api/plans/:id/accept', (req, res) => {
    const plan = existingPlan(req);
    const skip = bodyOf(req).skip ?? [];
    if (!Array.isArray(skip) || skip.some((position) => !Number.isInteger(position) || position < 1 || position > plan.tickets.length)) {
      throw new HttpError(422, `skip must list positions of proposed tickets (1 to ${plan.tickets.length})`);
    }
    if (plan.status !== 'ready') throw new HttpError(409, `Plan ${plan.id} is ${plan.status}. Tickets can only be created from a plan that is ready.`);
    const wanted = withoutTickets(plan.tickets, skip);
    if (wanted.length === 0) throw new HttpError(422, 'Every proposed ticket is left out, so there is nothing to create. Discard the plan instead.');
    const items = db.acceptPlan(plan.id, wanted);
    if (!items) throw new HttpError(409, `Plan ${plan.id} is no longer ready.`);
    res.status(201).json(items);
  });

  app.post('/api/plans/:id/retry', (req, res) => {
    const plan = existingPlan(req);
    if (!db.retryPlan(plan.id)) throw new HttpError(409, `Plan ${plan.id} is ${plan.status}. Only a plan that failed can be written again.`);
    res.json(db.getPlan(plan.id));
  });

  app.delete('/api/plans/:id', (req, res) => {
    const plan = existingPlan(req);
    if (!db.discardPlan(plan.id)) throw new HttpError(409, `Plan ${plan.id} is ${plan.status} already.`);
    res.status(204).end();
  });

  // --- Harness control (human: the board key) ---------------------------------

  app.get('/api/harness', (req, res) => {
    res.json(harness.view());
  });

  app.post('/api/harness/start', async (req, res) => {
    res.json(await harness.start());
  });

  app.post('/api/harness/stop', async (req, res) => {
    res.json(await harness.stop());
  });

  app.post('/api/harness/auto-start', (req, res) => {
    res.json(harness.setAutoStart(bodyOf(req).enabled));
  });

  app.get('/api/harness/config', async (req, res) => {
    res.json(await harness.getConfig());
  });

  app.patch('/api/harness/config', async (req, res) => {
    res.json(await harness.setConfig(bodyOf(req)));
  });

  app.post('/api/harness/repos', async (req, res) => {
    res.status(201).json(await harness.createRepo(bodyOf(req)));
  });

  app.post('/api/harness/notify-test', async (req, res) => {
    res.json(await harness.testNotification());
  });

  app.get('/api/harness/pipeline', (req, res) => {
    res.json(loadPipeline(db));
  });

  app.put('/api/harness/pipeline', (req, res) => {
    const { steps, max_returns, questions, general_prompt } = bodyOf(req);
    // steps: null puts the built-in default pipeline (and its send-back limit) back.
    const stored = steps === null ? '' : JSON.stringify({ steps: validatePipeline(steps), max_returns: validateMaxReturns(max_returns), questions: validateQuestions(questions), general_prompt: validateGeneralPrompt(general_prompt) });
    db.setSetting('harness_pipeline', stored);
    res.json(loadPipeline(db));
  });

  app.get('/api/harness/stats', (req, res) => {
    const project = typeof req.query.project === 'string' ? req.query.project : undefined;
    res.json({ project: project ?? null, ...runStats(db.listEndedRuns({ project }), loadPipeline(db, project ?? '').steps) });
  });

  app.get('/api/harness/logs', async (req, res) => {
    const tail = req.query.tail === undefined ? 200 : Number(req.query.tail);
    if (!Number.isInteger(tail) || tail < 1 || tail > 5000) throw new HttpError(422, 'tail must be an integer between 1 and 5000');
    // slot: which of the harness containers, when several run side by side (see `workers` in GET /api/harness).
    const slot = req.query.slot === undefined ? undefined : Number(req.query.slot);
    if (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot > 63)) throw new HttpError(422, 'slot must be the number of a harness container (0 = the first)');
    res.type('text/plain').send(await harness.logs(tail, slot));
  });
}
