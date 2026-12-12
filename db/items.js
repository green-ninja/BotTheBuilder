// The items (tickets) with their comments and their activity log: reading them, and every change of an item's
// state, each in one transaction. Also what hangs on an item's own row: its replays, its pull request, a hold,
// the summary of its conversation.

const EDITABLE = ['title', 'description', 'acceptance_criteria', 'priority', 'project', 'blocked_by', 'run_model', 'run_tool'];

/**
 * The functions of the tables items, comments and activity. `q`, `tx`, `now` and `logActivity` are the helpers
 * of openDb in db.js; the second argument holds the functions of other stores that an item's detail is made of.
 * `insertItem` is returned for the stores that create items (suggestions, plans); it is not part of the store.
 */
export function itemStore({ q, tx, now, logActivity }, { listAttachments, listRuns, itemSpend, listNotes }) {

  /**
   * Whether the human lets an item be started on work that is still in Review (the harness setting
   * build_on_review). It decides which items are blocked, so it is read here, where that is worked out.
   */
  function stacking() {
    try {
      return JSON.parse(q("SELECT value FROM settings WHERE key = 'harness_config'").get()?.value ?? '{}').build_on_review === true;
    } catch {
      return false;
    }
  }

  // Work that an item can be started on before it is approved: an agent handed it over for review, in the same
  // project (so on a branch of the same repository), with every pipeline step satisfied, and it is not put away.
  const canBuildOn = (other, row) => other.status === 'Review' && other.archived_at === null && other.project === row.project && other.pipeline_unresolved === 0 && other.work_repo !== null;

  function toItem(row, stack = stacking()) {
    if (!row) return undefined;
    const blocked_by = JSON.parse(row.blocked_by);
    const { digest_upto, digest_at, ...rest } = row;
    // The items it waits for that are not Done yet.
    const open = blocked_by.map((id) => q('SELECT id, status, archived_at, project, pipeline_unresolved, work_repo FROM items WHERE id = ?').get(id)).filter((other) => other && other.status !== 'Done');
    // The items whose work, in Review and not on the base branch yet, this one is built on. Until it is taken:
    // those it would be started on now. From then on: those it was started on (stacked_on), until they are Done.
    const waiting = row.status === 'Backlog' || row.status === 'To Do';
    const builds_on = waiting ? (stack ? open.filter((other) => canBuildOn(other, row)).map((other) => other.id) : []) : JSON.parse(row.stacked_on);
    return {
      ...rest,
      // The summary that stands in for the older comments when the item is given to a model, or null. Its text
      // (`body`) is part of the item's detail only. upto: the id of the last comment it covers.
      digest: row.digest === null ? null : { upto: digest_upto, created_at: digest_at, chars: row.digest.length },
      digest_wanted: row.digest_wanted === 1,
      // Which steps of the stage the item is on have reported so far (step index -> "done" or "send_back").
      stage_done: JSON.parse(row.stage_done),
      docs_updated: row.docs_updated === null ? null : row.docs_updated === 1,
      docs_files: JSON.parse(row.docs_files),
      pipeline_unresolved: row.pipeline_unresolved === 1,
      // The pull request the item's work was published as, or null: { number, url, repo, state, ci, note, ... }.
      pull: row.pull ? JSON.parse(row.pull) : null,
      attachment_count: q('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ?').get(row.id).n,
      blocked_by,
      stacked_on: JSON.parse(row.stacked_on),
      builds_on,
      // Those of them that hold the item back: not Done, and not work it is built on. While there is one, the
      // item is blocked: no agent may take it.
      blockers_open: open.map((other) => other.id).filter((id) => !builds_on.includes(id)),
    };
  }

  function insertComment(itemId, author, body) {
    const created_at = now();
    const { lastInsertRowid } = q(
      'INSERT INTO comments (item_id, author, body, created_at) VALUES (?, ?, ?, ?)',
    ).run(itemId, author, body, created_at);
    q('UPDATE items SET updated_at = ? WHERE id = ?').run(created_at, itemId);
    const excerpt = body.length > 120 ? `${body.slice(0, 117)}...` : body;
    logActivity(itemId, author, 'comment', { detail: excerpt });
    return { id: Number(lastInsertRowid), item_id: itemId, author, body, created_at };
  }

  // Puts the item at `index` among the active (not archived) items of its
  // column in its project (end of the column when index is not an integer)
  // and renumbers them 0..n-1. Archived items keep whatever position they had.
  function place(id, status, index) {
    const ids = q(
      `SELECT id FROM items
        WHERE status = ? AND id != ? AND archived_at IS NULL AND project = (SELECT project FROM items WHERE id = ?)
        ORDER BY position, id`,
    )
      .all(status, id, id)
      .map((row) => row.id);
    const at = Number.isInteger(index) ? Math.max(0, Math.min(index, ids.length)) : ids.length;
    ids.splice(at, 0, id);
    ids.forEach((itemId, position) => {
      q('UPDATE items SET position = ? WHERE id = ?').run(position, itemId);
    });
  }

  function getItem(id) {
    return toItem(q('SELECT * FROM items WHERE id = ?').get(id));
  }

  /** The id of an item's newest comment, or 0 if it has none. */
  function lastCommentId(id) {
    return q('SELECT COALESCE(MAX(id), 0) AS id FROM comments WHERE item_id = ?').get(id).id;
  }

  function getComments(id) {
    return q('SELECT * FROM comments WHERE item_id = ? ORDER BY id').all(id).map((row) => ({ ...row }));
  }

  /** Item plus its comment history; `activity: true` also adds the activity log. */
  function getItemDetail(id, { activity = false } = {}) {
    const item = getItem(id);
    if (!item) return undefined;
    item.comments = getComments(id);
    if (item.digest) {
      item.digest.body = q('SELECT digest FROM items WHERE id = ?').get(id).digest;
      item.digest.comments = item.comments.filter((comment) => comment.id <= item.digest.upto).length;
    }
    item.attachments = listAttachments(id);
    if (activity) {
      item.activity = q('SELECT * FROM activity WHERE item_id = ? ORDER BY id')
        .all(id)
        .map((row) => ({ ...row }));
      item.runs = listRuns(id);
      item.spend = itemSpend(id);
      item.notes = listNotes(id); // the human's own, until they are sent with a rejection
    }
    // Every agent that has taken the item, in order: who worked on it, and when each started.
    item.assignments = q(
      "SELECT actor AS agent, created_at AS at FROM activity WHERE item_id = ? AND action = 'status' AND to_status = 'In Progress' AND detail LIKE 'claimed by %' ORDER BY id",
    )
      .all(id)
      .map((row) => ({ ...row }));
    return item;
  }

  /**
   * Board order (position) by default; `byPriority` gives the agent's pick
   * order. `archived` is 'active' (default: archived items are left out),
   * 'only' or 'all'.
   */
  function listItems({ status, byPriority = false, archived = 'active', project } = {}) {
    const where = [];
    const params = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (project !== undefined) {
      where.push('project = ?');
      params.push(project);
    }
    if (archived === 'active') where.push('archived_at IS NULL');
    if (archived === 'only') where.push('archived_at IS NOT NULL');
    const order = byPriority ? 'priority, position, id' : 'position, id';
    const stack = stacking();
    return q(`SELECT * FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`)
      .all(...params)
      .map((row) => toItem(row, stack));
  }

  /**
   * The To Do item the agent should take next: lowest priority number, then
   * top of the column. Items that wait for another item to be Done are passed
   * over.
   */
  function nextItem() {
    const item = listItems({ status: 'To Do', byPriority: true }).find((candidate) => candidate.blockers_open.length === 0);
    return item ? getItemDetail(item.id) : undefined;
  }

  // New items always go to the bottom of Backlog of their project. Call inside a transaction.
  function insertItem({ title, description = '', acceptance_criteria = '', priority = 3, project = '', blocked_by = [], github_issue = null, replay_of = null, run_model = '', run_tool = '' }, actor) {
    const t = now();
    const { lastInsertRowid } = q(
      `INSERT INTO items (title, description, acceptance_criteria, status, priority, project, blocked_by, github_issue, replay_of, run_model, run_tool, position, created_at, updated_at)
       VALUES (?, ?, ?, 'Backlog', ?, ?, ?, ?, ?, ?, ?,
               (SELECT COALESCE(MAX(position), -1) + 1 FROM items WHERE status = 'Backlog' AND project = ?), ?, ?)`,
    ).run(title, description, acceptance_criteria, priority, project, JSON.stringify(blocked_by), github_issue, replay_of, run_model, run_tool, project, t, t);
    const id = Number(lastInsertRowid);
    logActivity(id, actor, 'created', { to: 'Backlog' });
    return getItem(id);
  }

  function createItem(fields, actor = 'human') {
    return tx(() => insertItem(fields, actor));
  }

  /** Bulk create in one transaction: either every item is created or none. */
  function createItems(list, actor = 'human') {
    return tx(() => list.map((fields) => insertItem(fields, actor)));
  }

  /** Updates the editable fields that actually differ. Returns the item, or undefined if missing. */
  function updateItem(id, fields, actor = 'human') {
    return tx(() => {
      const item = getItem(id);
      if (!item) return undefined;
      // Lists are stored, and compared, as JSON text.
      const stored = (value) => (Array.isArray(value) ? JSON.stringify(value) : value);
      const changed = EDITABLE.filter((key) => fields[key] !== undefined && stored(fields[key]) !== stored(item[key]));
      if (changed.length === 0) return item;
      q(`UPDATE items SET ${changed.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...changed.map((key) => stored(fields[key])),
        now(),
        id,
      );
      // In another project the item joins the bottom of its column there.
      if (changed.includes('project')) place(id, item.status);
      logActivity(id, actor, 'edited', { detail: changed.join(', ') });
      return getItem(id);
    });
  }

  /** Deletes an item. Items that were waiting for it no longer are, and none counts as built on it any more. */
  function deleteItem(id) {
    return tx(() => {
      for (const row of q("SELECT id, blocked_by FROM items WHERE blocked_by != '[]'").all()) {
        const rest = JSON.parse(row.blocked_by).filter((other) => other !== id);
        if (rest.length !== JSON.parse(row.blocked_by).length) q('UPDATE items SET blocked_by = ? WHERE id = ?').run(JSON.stringify(rest), row.id);
      }
      unstack(id);
      return q('DELETE FROM items WHERE id = ?').run(id).changes > 0;
    });
  }

  // Takes an item out of every list of work that other items are built on: it is Done (its work is on the base
  // branch, so nothing is "built on" it any more) or deleted. Call inside a transaction.
  function unstack(id) {
    for (const row of q("SELECT id, stacked_on FROM items WHERE stacked_on != '[]'").all()) {
      const list = JSON.parse(row.stacked_on);
      if (list.includes(id)) q('UPDATE items SET stacked_on = ? WHERE id = ?').run(JSON.stringify(list.filter((other) => other !== id)), row.id);
    }
  }

  /** The items whose branch was started on the work of item `id` while that was not Done, whatever column they are in. */
  function itemsBuiltOn(id) {
    const stack = stacking();
    return q("SELECT * FROM items WHERE stacked_on != '[]' ORDER BY id")
      .all()
      .filter((row) => JSON.parse(row.stacked_on).includes(id))
      .map((row) => toItem(row, stack));
  }

  /**
   * Admin (human) move and/or reorder. No workflow rules are checked here;
   * server.js decides whether the move is allowed. Any status change clears
   * claimed_by: only the agent's claim sets it, so it can only be non-null
   * while the item is In Progress. The assignee stays with the item unless it
   * goes back to Backlog or To Do, where it is nobody's until it is claimed.
   *
   * `from`, if given, is the status the caller saw the item in before it
   * went off to wait for something (a merge, an answer from GitHub). The move
   * then happens only if the item is still there, as one conditional UPDATE:
   * if it was moved meanwhile, nothing is changed (no comment either) and the
   * result is false. Returns the item, or undefined if there is none.
   *
   * `seen` says whether a move out of Review is somebody's verdict on the
   * work as it stands (the human's, unless told otherwise): the commit that
   * was handed over is then noted as the one last reviewed. An item that
   * becomes Done is taken out of the lists of work other items are built on.
   */
  function moveItem(id, to, { actor = 'human', index, comment, resumeStep = null, from, seen = actor === 'human' } = {}) {
    return tx(() => {
      const item = getItem(id);
      if (!item) return undefined;
      if (from !== undefined && item.status !== from) return false;
      if (item.status !== to) {
        // resumeStep: the pipeline step the item starts at when it is claimed next (only for a move to To Do).
        const { changes } = q(
          `UPDATE items SET status = ?, claimed_by = NULL, pipeline_step = NULL, stage_done = '{}', question_at = NULL, resume_step = ?, updated_at = ?,
                  hold_kind = NULL, hold_reason = NULL, retries = 0, retry_at = NULL,
                  reviewed_head = CASE WHEN ? THEN submitted_head ELSE reviewed_head END,
                  assignee = CASE WHEN ? IN ('Backlog', 'To Do') THEN NULL ELSE assignee END
            WHERE id = ? AND status = ?`,
        ).run(to, resumeStep, now(), item.status === 'Review' && seen ? 1 : 0, to, id, from ?? item.status);
        if (changes === 0) return false;
        if (to === 'Done') unstack(id);
        const detail = resumeStep ? `to start again at pipeline step ${resumeStep + 1}` : null;
        logActivity(id, actor, 'status', { from: item.status, to, detail });
        place(id, to, index);
      } else if (Number.isInteger(index)) {
        place(id, to, index);
      }
      if (comment) insertComment(id, actor, comment);
      return getItem(id);
    });
  }

  /**
   * Atomic claim (To Do -> In Progress). The single conditional UPDATE is the
   * whole check: whoever changes the row wins, everyone else gets false.
   * `step` is the pipeline step the item starts at (0 unless the human chose
   * another one when sending it back).
   */
  function claimItem(id, agent, { step = 0 } = {}) {
    return tx(() => {
      // The work in Review the item is started on: what its branch will hold besides its own, until that is Done.
      const stackedOn = getItem(id)?.builds_on ?? [];
      const { changes } = q(
        `UPDATE items
            SET status = 'In Progress', claimed_by = ?, assignee = ?, updated_at = ?, stacked_on = ?,
                round_run = (SELECT COALESCE(MAX(id), 0) FROM runs WHERE item_id = items.id AND ended_at IS NOT NULL),
                hold_kind = NULL, hold_reason = NULL, budget_grants = 0, retries = 0, retry_at = NULL,
                pipeline_step = ?, stage_done = '{}', pipeline_returns = 0, pipeline_unresolved = 0, question_at = NULL, resume_step = NULL,
                position = (SELECT COALESCE(MAX(position), -1) + 1 FROM items WHERE status = 'In Progress')
          WHERE id = ? AND status = 'To Do' AND claimed_by IS NULL AND archived_at IS NULL`,
      ).run(agent, agent, now(), JSON.stringify(stackedOn), step, id);
      if (changes === 0) return false;
      // The wording "claimed by <agent>" is what the list of an item's assignments is read from: it stays first.
      const onto = stackedOn.length > 0 ? `, built on the work of ${stackedOn.map((other) => `#${other}`).join(', ')}, which is in Review` : '';
      logActivity(id, agent, 'status', { from: 'To Do', to: 'In Progress', detail: `claimed by ${agent}${onto}` });
      return true;
    });
  }

  /**
   * In Progress -> Review, again as one conditional UPDATE. Stores the docs
   * checklist on the item and the summary as a comment by the claiming agent.
   * `head` is the commit the item's branch stands at, if the agent says so.
   */
  function submitReview(id, { summary, docs_updated, docs_files, docs_skipped_reason, head = null }) {
    return tx(() => {
      const before = getItem(id);
      const { changes } = q(
        `UPDATE items
            SET status = 'Review', claimed_by = NULL, pipeline_step = NULL, stage_done = '{}', question_at = NULL, updated_at = ?, hold_kind = NULL, hold_reason = NULL,
                retries = 0, retry_at = NULL,
                docs_updated = ?, docs_files = ?, docs_skipped_reason = ?, submitted_head = ?,
                position = (SELECT COALESCE(MAX(position), -1) + 1 FROM items WHERE status = 'Review')
          WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL`,
      ).run(now(), docs_updated ? 1 : 0, JSON.stringify(docs_files), docs_skipped_reason, head, id);
      if (changes === 0) return false;
      const author = before.claimed_by ?? 'agent';
      const detail = docs_updated
        ? `docs updated: ${docs_files.join(', ')}`
        : `docs NOT updated: ${docs_skipped_reason}`;
      logActivity(id, author, 'status', { from: 'In Progress', to: 'Review', detail });
      insertComment(id, author, summary);
      return true;
    });
  }

  /**
   * A step of the stage the item is on reports its result. `first` is the
   * first step of that stage (where the item's pipeline_step stands), `steps`
   * the indexes of all its steps, `step` the one reporting and `result`
   * "done" or "send_back". The stage is left only when all its steps have
   * reported. `decide(results, complete)` words the outcome: it is given the
   * results so far (step index -> result) and whether they are complete, and
   * returns { body } (the step's comment) and, when complete, { next,
   * returned, unresolved, note }: the step the item goes to, whether that
   * counts as a send-back, whether it moved on unsatisfied, and a comment of
   * the board's own to add (or none).
   *
   * One transaction: returns false, changing nothing, if the item is not at
   * that stage any more, the step has reported already, or the item waits
   * for an answer and this report would move it. Otherwise { complete, ...what decide returned }.
   */
  function reportStep(id, { first, steps, step, result, author }, decide) {
    return tx(() => {
      const item = getItem(id);
      const here = item && item.status === 'In Progress' && !item.archived_at && (item.pipeline_step ?? 0) === first;
      if (!here || !steps.includes(step) || item.stage_done[step] !== undefined) return false;
      const results = { ...item.stage_done, [step]: result };
      const complete = steps.every((index) => results[index] !== undefined);
      // While the item waits for the human's answer it does not move: only a step beside the one that asked may still report.
      if (item.question_at && complete) return false;
      const outcome = decide(results, complete);
      insertComment(id, author, outcome.body);
      if (!complete) {
        q('UPDATE items SET stage_done = ?, retries = 0, retry_at = NULL, updated_at = ? WHERE id = ?').run(JSON.stringify(results), now(), id);
        return { complete, ...outcome };
      }
      q(
        `UPDATE items
            SET pipeline_step = ?, stage_done = '{}', pipeline_returns = pipeline_returns + ?, retries = 0, retry_at = NULL,
                pipeline_unresolved = MAX(pipeline_unresolved, ?), updated_at = ?
          WHERE id = ?`,
      ).run(outcome.next, outcome.returned ? 1 : 0, outcome.unresolved ? 1 : 0, now(), id);
      if (outcome.note) insertComment(id, 'BotTheBuilder', outcome.note);
      return { complete, ...outcome };
    });
  }

  /**
   * Notes in which repository an item's work was done ('' = the repository
   * pinned on the host), when it is submitted for review. New work is not
   * merged yet.
   */
  function recordWork(id, repo) {
    q('UPDATE items SET work_repo = ?, merged_at = NULL WHERE id = ?').run(repo, id);
  }

  /** Marks an item's branch as merged into the base branch and says so on the item. */
  function markMerged(id, author, body) {
    return tx(() => {
      q('UPDATE items SET merged_at = ? WHERE id = ?').run(now(), id);
      insertComment(id, author, body);
      return getItem(id);
    });
  }

  /**
   * Archiving hides an item from the board and from the agent without
   * deleting anything: status, claim, comments and activity stay as they are.
   * Already archived: returns the item unchanged.
   */
  function archiveItem(id, actor = 'human') {
    return tx(() => {
      const t = now();
      const { changes } = q('UPDATE items SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL').run(t, t, id);
      if (changes > 0) logActivity(id, actor, 'archived');
      return getItem(id);
    });
  }

  /** Brings an archived item back, at the bottom of the column it was in. */
  function unarchiveItem(id, actor = 'human') {
    return tx(() => {
      const { changes } = q('UPDATE items SET archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL').run(now(), id);
      if (changes > 0) {
        place(id, getItem(id).status);
        logActivity(id, actor, 'unarchived');
      }
      return getItem(id);
    });
  }

  /** Adds a comment. With `answers`, it also ends the item's wait for an answer from the human. */
  function addComment(id, author, body, { answers = false } = {}) {
    return tx(() => {
      const comment = insertComment(id, author, body);
      if (answers) q('UPDATE items SET question_at = NULL WHERE id = ?').run(id);
      return comment;
    });
  }

  /**
   * The agent asks the human a question about an In Progress item: the
   * question becomes a comment, and the item is marked as waiting for the
   * answer. One conditional UPDATE; false if the item is not In Progress, is
   * archived, or is waiting already.
   */
  function askQuestion(id, author, body) {
    return tx(() => {
      const t = now();
      const { changes } = q(
        "UPDATE items SET question_at = ?, updated_at = ? WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL AND question_at IS NULL",
      ).run(t, t, id);
      if (changes === 0) return false;
      insertComment(id, author, body);
      return true;
    });
  }

  // --- Replays ---------------------------------------------------------------

  /**
   * Creates a copy of an item in Backlog, to have the same ticket done again
   * in another way and compare: same text, priority, project and attached
   * files of the human, a title that says it is a replay, and the model and
   * coding tool given (which may be empty, for "as the pipeline says").
   * Returns the new item, or undefined if there is no such item.
   */
  function replayItem(id, { run_model = '', run_tool = '' } = {}) {
    return tx(() => {
      const item = getItem(id);
      if (!item) return undefined;
      const origin = item.replay_of ?? item.id; // a replay of a replay belongs to the same original
      const how = [run_tool, run_model].filter(Boolean).join(', ');
      const copy = insertItem(
        { title: `${item.title} (replay${how ? `: ${how}` : ''})`.slice(0, 200), description: item.description, acceptance_criteria: item.acceptance_criteria, priority: item.priority, project: item.project, replay_of: origin, run_model, run_tool },
        'human',
      );
      q("INSERT INTO attachments (item_id, name, mime, size, data, created_at, source) SELECT ?, name, mime, size, data, ?, 'human' FROM attachments WHERE item_id = ? AND source = 'human' ORDER BY id").run(copy.id, now(), id);
      return getItem(copy.id);
    });
  }

  /** An item together with its replays (or, for a replay, the original and its other replays), oldest first. */
  function replayFamily(id) {
    const item = getItem(id);
    if (!item) return [];
    const origin = item.replay_of ?? item.id;
    return q('SELECT * FROM items WHERE id = ? OR replay_of = ? ORDER BY id').all(origin, origin).map((row) => toItem(row));
  }

  // --- Pull requests ---------------------------------------------------------

  /**
   * Notes what is known about the pull request of an item: `changes` is
   * merged into what is stored ({ number, url, repo, state, ci, note, review,
   * rejected }). With `comment`, that is posted on the item by `author`.
   * Returns the item.
   */
  function setPull(id, changes, { author = 'BotTheBuilder', comment } = {}) {
    return tx(() => {
      const current = getItem(id);
      if (!current) return undefined;
      q('UPDATE items SET pull = ? WHERE id = ?').run(JSON.stringify({ ...current.pull, ...changes }), id);
      if (comment) insertComment(id, author, comment);
      return getItem(id);
    });
  }

  /** The items in Review whose pull request is open: the ones whose checks and reviews are worth asking GitHub about. */
  function itemsWithOpenPulls() {
    return listItems({ status: 'Review' }).filter((item) => item.pull?.state === 'open');
  }

  /** The numbers of the GitHub issues that items of a project were imported from. */
  function issueNumbers(project) {
    return new Set(q('SELECT github_issue FROM items WHERE project = ? AND github_issue IS NOT NULL').all(project).map((row) => row.github_issue));
  }

  // --- Holds -----------------------------------------------------------------

  /**
   * Puts an In Progress item on hold: the harness sets it aside and works on
   * other items until the human resumes it. `kind` says what kind of reason
   * it is ('budget', 'failed', 'stalled', 'folder' or 'timeout'), `reason` is the sentence shown to the human, and
   * `comment`, if given, is posted on the item by `author`. One conditional
   * UPDATE; false if the item is not In Progress or is on hold already.
   */
  function holdItem(id, kind, reason, { author = 'BotTheBuilder', comment } = {}) {
    return tx(() => {
      const { changes } = q(
        "UPDATE items SET hold_kind = ?, hold_reason = ?, updated_at = ? WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL AND hold_reason IS NULL",
      ).run(kind, reason, now(), id);
      if (changes === 0) return false;
      if (comment) insertComment(id, author, comment);
      return true;
    });
  }

  /**
   * Keeps a summary of the item's conversation up to and including comment `upto`. Undefined if that is not a
   * comment of the item, or lies before what an earlier summary covers.
   */
  function setDigest(id, { summary, upto }, actor) {
    return tx(() => {
      const item = getItem(id);
      const comments = getComments(id);
      const covered = comments.filter((comment) => comment.id <= upto).length;
      if (!item || !comments.some((comment) => comment.id === upto) || upto < (item.digest?.upto ?? 0)) return undefined;
      q('UPDATE items SET digest = ?, digest_upto = ?, digest_at = ?, digest_wanted = 0 WHERE id = ?').run(summary, upto, now(), id);
      logActivity(id, actor, 'edited', { detail: `summarised the first ${covered} of ${comments.length} comments for the model (${summary.length} characters)` });
      return getItem(id);
    });
  }

  /** The human asks for a summary: the harness writes one at the item's next step, however short the conversation. */
  function requestDigest(id) {
    return tx(() => {
      q('UPDATE items SET digest_wanted = 1, updated_at = ? WHERE id = ?').run(now(), id);
      logActivity(id, 'human', 'edited', { detail: 'asked for the conversation to be summarised for the model' });
      return getItem(id);
    });
  }

  /** The human discards the summary (and a request for one): the model is given the whole conversation again. */
  function clearDigest(id) {
    return tx(() => {
      const item = getItem(id);
      if (!item?.digest && !item?.digest_wanted) return undefined;
      q('UPDATE items SET digest = NULL, digest_upto = NULL, digest_at = NULL, digest_wanted = 0, updated_at = ? WHERE id = ?').run(now(), id);
      logActivity(id, 'human', 'edited', { detail: item.digest ? 'discarded the summary of the conversation' : 'withdrew the request for a summary' });
      return getItem(id);
    });
  }

  /**
   * The human takes an item off hold. An item that was held because its
   * budget was used up is given that budget once more. Returns the item, or
   * undefined if it was not on hold.
   */
  function resumeItem(id, actor = 'human') {
    return tx(() => {
      const item = getItem(id);
      if (!item?.hold_reason) return undefined;
      q('UPDATE items SET hold_kind = NULL, hold_reason = NULL, retries = 0, retry_at = NULL, budget_grants = budget_grants + ?, updated_at = ? WHERE id = ?').run(
        item.hold_kind === 'budget' ? 1 : 0,
        now(),
        id,
      );
      logActivity(id, actor, 'edited', { detail: `taken off hold (${item.hold_kind})` });
      return getItem(id);
    });
  }

  /**
   * Notes that the step an In Progress item is on failed in a way that may
   * pass (the model provider had trouble) and is to be tried again at `at`.
   * Returns false if the item is not In Progress or is on hold.
   */
  function scheduleRetry(id, at) {
    return q("UPDATE items SET retries = retries + 1, retry_at = ? WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL AND hold_reason IS NULL").run(at, id).changes > 0;
  }

  /** Forgets every pause before a retry: the human wants work to go on now. */
  function clearRetryTimes() {
    q('UPDATE items SET retry_at = NULL WHERE retry_at IS NOT NULL').run();
  }

  /** How many items each project has: { name: { total, open } }; open = not archived and not Done. */
  function projectCounts() {
    const rows = q(
      `SELECT project, COUNT(*) AS total, SUM(archived_at IS NULL AND status != 'Done') AS open FROM items GROUP BY project`,
    ).all();
    return Object.fromEntries(rows.map((row) => [row.project, { total: row.total, open: row.open }]));
  }

  return {
    getItem,
    getItemDetail,
    listItems,
    nextItem,
    insertItem,
    createItem,
    createItems,
    updateItem,
    deleteItem,
    itemsBuiltOn,
    moveItem,
    claimItem,
    submitReview,
    reportStep,
    recordWork,
    markMerged,
    archiveItem,
    unarchiveItem,
    addComment,
    lastCommentId,
    askQuestion,
    replayItem,
    replayFamily,
    setPull,
    itemsWithOpenPulls,
    issueNumbers,
    holdItem,
    resumeItem,
    setDigest,
    requestDigest,
    clearDigest,
    scheduleRetry,
    clearRetryTimes,
    projectCounts,
  };
}
