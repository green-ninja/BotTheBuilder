// The workflow rules: which moves between the columns are allowed, to whom, and what stands in their way.
import { HttpError } from './validation.js';

/** The only two moves an agent may make. */
export const AGENT_TRANSITIONS = { 'To Do': 'In Progress', 'In Progress': 'Review' };

/**
 * Decides whether `actor` ('human' or 'agent') may move an item from `from`
 * to `to`. Returns null when allowed, otherwise the error message for a 409.
 */
export function checkTransition(actor, from, to, { comment } = {}) {
  if (actor === 'agent') {
    if (AGENT_TRANSITIONS[from] === to) return null;
    return `Agents may not move an item from "${from}" to "${to}". Agents may only claim ("To Do" -> "In Progress") and submit for review ("In Progress" -> "Review").`;
  }
  if (from === 'Review' && to === 'To Do' && !comment) {
    return 'Rejecting an item ("Review" -> "To Do") requires a comment explaining what to fix.';
  }
  return null; // the human is the admin: every other move is allowed
}

export function assertTransition(...args) {
  const problem = checkTransition(...args);
  if (problem) throw new HttpError(409, problem);
}

/** Archived items are frozen: they cannot be moved, claimed or submitted. */
export function assertNotArchived(item, hint) {
  if (item.archived_at) throw new HttpError(409, `Item #${item.id} is archived. ${hint}`);
}

/** While the agent's question about an item is unanswered, the agent can do nothing more with the item. */
export function assertNotWaiting(item) {
  if (item.question_at) throw new HttpError(409, `Item #${item.id} is waiting for the human's answer to a question. Work on it continues once the human has answered in a comment.`);
}

export const HUMAN_ARCHIVED_HINT = 'Unarchive it before moving it.';
export const AGENT_ARCHIVED_HINT = 'The human has put it aside: stop working on it and poll for the next item.';
