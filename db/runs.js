// Harness runs (the table runs): one row per harness container that was started for an item, with how it
// ended, what it printed and what it used.

// The output of this many of the newest runs is kept; older runs keep their times and outcome only.
const RUN_LOGS_KEPT = 300;

/** The functions of the table runs. `q` and `tx` are the helpers of openDb in db.js. */
export function runStore({ q, tx }) {

  function toRun(row) {
    const { returns, has_log, ...run } = row;
    // tokens_sent, tokens_received and cost_usd are null where the tool reported none (a test step, or an unknown price).
    const seconds = run.ended_at ? Math.max(0, Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1000)) : null;
    return { ...run, seconds, has_log: has_log === 1 };
  }
  const RUN_COLUMNS = 'id, item_id, project, step, step_name, step_kind, returns, agent, model, tool, slot, started_at, ended_at, exit_code, outcome, tokens_sent, tokens_received, cost_usd, log IS NOT NULL AS has_log';

  /** The harness runs of an item, oldest first, without their output. */
  function listRuns(itemId) {
    return q(`SELECT ${RUN_COLUMNS} FROM runs WHERE item_id = ? ORDER BY id`).all(itemId).map(toRun);
  }

  /** Every harness run that has ended, oldest first, without its output; of one project if `project` is given. */
  function listEndedRuns({ project } = {}) {
    const rows =
      project === undefined
        ? q(`SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at IS NOT NULL ORDER BY id`).all()
        : q(`SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at IS NOT NULL AND project = ? ORDER BY id`).all(project);
    return rows.map(toRun);
  }

  /** Notes that a harness container was started for an item. `returns` is the item's send-back count at that moment. */
  function startRun({ item_id, project, step, step_name, step_kind, returns, agent = '', model = '', tool = '', slot = 0, started_at }) {
    const { lastInsertRowid } = q(
      'INSERT INTO runs (item_id, project, step, step_name, step_kind, returns, agent, model, tool, slot, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(item_id, project, step, step_name, step_kind, returns, agent, model, tool, slot, started_at);
    return Number(lastInsertRowid);
  }

  /**
   * Notes on the run that is under way for an item what the agent has just
   * reported (a step done, a send-back, a question). Recorded when it
   * happens, so that it does not depend on where the item stands by the time
   * the container has exited.
   */
  function noteRunOutcome(itemId, outcome, step = null) {
    // With steps side by side an item has several runs under way: `step` says whose outcome this is.
    if (step === null) q('UPDATE runs SET outcome = ? WHERE item_id = ? AND ended_at IS NULL').run(outcome, itemId);
    else q('UPDATE runs SET outcome = ? WHERE item_id = ? AND step = ? AND ended_at IS NULL').run(outcome, itemId, step);
  }

  /**
   * Notes on the run that is under way for an item what the coding tool used:
   * tokens sent to the model and received from it, and what that cost (null
   * if the tool does not know the model's price). Returns false if no run is
   * under way for the item.
   */
  function noteRunUsage(itemId, { tokens_sent, tokens_received, cost_usd }, step = null) {
    // `step`: which of the item's runs it is, when several are under way (steps side by side). Without it, or if
    // no run is under way for that step, the item's one run.
    const one = step === null ? null : q('SELECT id FROM runs WHERE item_id = ? AND step = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(itemId, step);
    if (one) return q('UPDATE runs SET tokens_sent = ?, tokens_received = ?, cost_usd = ? WHERE id = ?').run(tokens_sent, tokens_received, cost_usd, one.id).changes > 0;
    return q('UPDATE runs SET tokens_sent = ?, tokens_received = ?, cost_usd = ? WHERE item_id = ? AND ended_at IS NULL').run(tokens_sent, tokens_received, cost_usd, itemId).changes > 0;
  }

  const SPEND = 'COUNT(*) AS runs, COALESCE(SUM(tokens_sent), 0) AS tokens_sent, COALESCE(SUM(tokens_received), 0) AS tokens_received, COALESCE(SUM(cost_usd), 0) AS cost_usd';

  /**
   * What the harness runs of an item have used: { total, round }, each with
   * runs, tokens_sent, tokens_received and cost_usd. The round is the work
   * since the item was last claimed, which is what its budget is about: the
   * runs after the last one that had ended by then (the run that claimed the
   * item was already under way, so it belongs to the round).
   */
  function itemSpend(itemId) {
    const total = { ...q(`SELECT ${SPEND} FROM runs WHERE item_id = ?`).get(itemId) };
    const round = { ...q(`SELECT ${SPEND} FROM runs WHERE item_id = ? AND id > (SELECT round_run FROM items WHERE id = ?)`).get(itemId, itemId) };
    return { total, round };
  }

  /** What all harness runs that started at or after `since` (an ISO time) have used. */
  function spendSince(since) {
    return { ...q(`SELECT ${SPEND} FROM runs WHERE started_at >= ?`).get(since) };
  }

  /** The newest run that was done in a harness container slot, without its output, or undefined. */
  function lastRunInSlot(slot) {
    const row = q(`SELECT ${RUN_COLUMNS} FROM runs WHERE slot = ? ORDER BY id DESC LIMIT 1`).get(slot);
    return row ? toRun(row) : undefined;
  }

  /** The newest `count` runs that have ended, newest first, without their output. */
  function lastEndedRuns(count) {
    return q(`SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT ?`).all(count).map(toRun);
  }

  /** The runs that have not ended yet, oldest first: one per harness container that is at work. */
  function openRuns() {
    return q('SELECT * FROM runs WHERE ended_at IS NULL ORDER BY id').all().map((row) => ({ ...row }));
  }

  /** Stores how a run ended and what it printed. Output older than the newest RUN_LOGS_KEPT runs is dropped. */
  function finishRun(id, { ended_at, exit_code, outcome, log }) {
    return tx(() => {
      q('UPDATE runs SET ended_at = ?, exit_code = ?, outcome = ?, log = ? WHERE id = ?').run(ended_at, exit_code, outcome, log, id);
      q('UPDATE runs SET log = NULL WHERE log IS NOT NULL AND id <= (SELECT id FROM runs ORDER BY id DESC LIMIT 1 OFFSET ?)').run(RUN_LOGS_KEPT);
    });
  }

  /** What a run printed, or undefined if the item has no such run or its output is no longer kept. */
  function getRunLog(itemId, runId) {
    return q('SELECT log FROM runs WHERE id = ? AND item_id = ?').get(runId, itemId)?.log ?? undefined;
  }

  return { listRuns, listEndedRuns, startRun, noteRunOutcome, noteRunUsage, itemSpend, spendSince, lastRunInSlot, lastEndedRuns, openRuns, finishRun, getRunLog };
}
