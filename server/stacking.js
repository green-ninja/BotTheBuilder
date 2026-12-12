// Tickets that were started on work which is still in Review ("built on" it): what stands in the way of
// approving them, and what happens to them when that work is sent back.
import { loadPipeline, startStep } from './pipeline-config.js';
import { HttpError } from './validation.js';

const numbers = (ids) => ids.map((id) => `#${id}`).join(', ');

/**
 * Refuses to move an item to Done while work its branch was started on is not
 * Done: the branch contains that work, so delivering it would deliver work
 * nobody has approved.
 */
export function assertBaseApproved(item) {
  const on = item.stacked_on;
  if (on.length === 0) return;
  throw new HttpError(
    409,
    `Ticket #${item.id} is built on the work of ${numbers(on)}, which ${on.length === 1 ? 'is' : 'are'} not Done yet. Its branch contains that work, so approving it would deliver that work as well. Approve ${numbers(on)} first (so the ticket was not moved to Done).`,
  );
}

/**
 * An item has left Review without being approved (it was rejected, or taken
 * back), so its work is going to change. The items that were built on it and
 * are In Progress or in Review go back to To Do, where they are blocked until
 * it is in Review again; they then start again where the code is written (or
 * where they were, if they had not got that far), on top of the changed work.
 * The same goes for what was built on them in turn. Returns the items sent back.
 */
export function sendBackBuiltOn(db, changed) {
  const sent = [];
  const queue = [changed];
  const visited = new Set();
  while (queue.length > 0) {
    const base = queue.shift();
    for (const item of db.itemsBuiltOn(base.id)) {
      if (visited.has(item.id) || item.archived_at || !['In Progress', 'Review'].includes(item.status)) continue;
      visited.add(item.id);
      const { steps } = loadPipeline(db, item.project);
      const code = steps.findIndex((step) => step.kind === 'code');
      const at = item.status === 'Review' ? code : Math.min(item.pipeline_step ?? 0, code);
      const resumeStep = at > 0 ? startStep(steps, at) || null : null;
      const where = resumeStep ? ` at step ${resumeStep + 1} (${steps[resumeStep].name})` : '';
      const comment =
        `Ticket #${base.id}, whose work this ticket is built on, was sent back, so that work is going to change. ` +
        `This ticket goes back to To Do and waits until #${base.id} is in Review again (or Done). It is then taken again${where}, ` +
        `on top of the changed work of #${base.id}: check that what was done for this ticket still fits it, and adapt it where it does not.`;
      const moved = db.moveItem(item.id, 'To Do', { actor: 'BotTheBuilder', comment, resumeStep, from: item.status });
      if (!moved) continue;
      sent.push(moved);
      queue.push(item);
    }
  }
  return sent;
}
