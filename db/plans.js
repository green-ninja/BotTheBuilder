// Plans (the table plans): a goal the human wants broken down into tickets, and the tickets an agent proposed for it.

/**
 * The functions of the table plans. `q`, `tx` and `now` are the helpers of openDb in db.js; `insertItem` is the
 * item store's, for the Backlog items an accepted proposal becomes.
 */
export function planStore({ q, tx, now }, { insertItem }) {

  const toPlan = (row) => (row ? { ...row, tickets: JSON.parse(row.tickets) } : undefined);
  const OPEN_PLANS = "('pending', 'running', 'ready', 'failed')";

  /** Notes a goal to be broken down into tickets for a project. It waits until an agent is started for it. */
  function createPlan({ project, goal }) {
    const { lastInsertRowid } = q('INSERT INTO plans (project, goal, created_at) VALUES (?, ?, ?)').run(project, goal, now());
    return getPlan(Number(lastInsertRowid));
  }

  function getPlan(id) {
    return toPlan(q('SELECT * FROM plans WHERE id = ?').get(id));
  }

  /** The plans the human has not decided on yet (waiting, being written, proposed or failed), oldest first; of one project if given. */
  function listPlans({ project } = {}) {
    const rows =
      project === undefined
        ? q(`SELECT * FROM plans WHERE status IN ${OPEN_PLANS} ORDER BY id`).all()
        : q(`SELECT * FROM plans WHERE status IN ${OPEN_PLANS} AND project = ? ORDER BY id`).all(project);
    return rows.map(toPlan);
  }

  /** The plan an agent should be started for next, if any: the oldest that waits. */
  function nextPlan() {
    return toPlan(q("SELECT * FROM plans WHERE status = 'pending' ORDER BY id LIMIT 1").get());
  }

  /** The plans an agent is at work on. */
  function runningPlans() {
    return q("SELECT * FROM plans WHERE status = 'running' ORDER BY id").all().map(toPlan);
  }

  /** Notes that a harness container was started for a waiting plan, in `slot`. False if it does not wait any more. */
  function startPlan(id, slot, at) {
    return q("UPDATE plans SET status = 'running', slot = ?, started_at = ?, error = NULL WHERE id = ? AND status = 'pending'").run(slot, at, id).changes > 0;
  }

  /**
   * Ends the work on a plan that is being written: with the proposed
   * `tickets` it is ready for the human, with an `error` it has failed.
   * `usage` is what the run used, if known. One conditional UPDATE: false if
   * the plan is not being written (the human discarded it meanwhile).
   */
  function finishPlan(id, { tickets, error, usage = {} }) {
    return (
      q(
        `UPDATE plans SET status = ?, tickets = ?, error = ?, ended_at = ?, tokens_sent = ?, tokens_received = ?, cost_usd = ?
          WHERE id = ? AND status = 'running'`,
      ).run(error ? 'failed' : 'ready', JSON.stringify(tickets ?? []), error ?? null, now(), usage.tokens_sent ?? null, usage.tokens_received ?? null, usage.cost_usd ?? null, id).changes > 0
    );
  }

  /** The human wants a failed plan written again. False if it has not failed. */
  function retryPlan(id) {
    return q("UPDATE plans SET status = 'pending', slot = NULL, started_at = NULL, ended_at = NULL WHERE id = ? AND status = 'failed'").run(id).changes > 0;
  }

  /** The human does not want the plan (any longer). False if it was decided already. */
  function discardPlan(id) {
    return q(`UPDATE plans SET status = 'discarded', ended_at = COALESCE(ended_at, ?) WHERE id = ? AND status IN ${OPEN_PLANS}`).run(now(), id).changes > 0;
  }

  /**
   * The human accepts a proposal: every one of `tickets` becomes a Backlog
   * item of the plan's project, in the order given, and an item that
   * `depends_on` earlier ones (their positions in the list, from 1) is
   * blocked by the items those became. All in one transaction. Returns the
   * items, or undefined if the plan is not ready.
   */
  function acceptPlan(id, tickets) {
    return tx(() => {
      const plan = getPlan(id);
      if (!plan || plan.status !== 'ready') return undefined;
      const created = [];
      for (const ticket of tickets) {
        const blocked_by = (ticket.depends_on ?? []).map((position) => created[position - 1]?.id).filter(Boolean);
        const note = `(From the plan for: ${plan.goal.length > 200 ? `${plan.goal.slice(0, 197)}...` : plan.goal})`;
        created.push(
          insertItem(
            { title: ticket.title, description: ticket.description ? `${ticket.description}\n\n${note}` : note, acceptance_criteria: ticket.acceptance_criteria ?? '', priority: ticket.priority ?? 3, project: plan.project, blocked_by },
            'human',
          ),
        );
      }
      q("UPDATE plans SET status = 'accepted', ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(now(), id);
      return created;
    });
  }

  return { createPlan, getPlan, listPlans, nextPlan, runningPlans, startPlan, finishPlan, retryPlan, discardPlan, acceptPlan };
}
