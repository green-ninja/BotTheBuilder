// The warning line under the top bar can be closed by the human. This decides
// whether it is shown, given what was closed. No DOM here, so that it can be
// tested with node:test.

/**
 * `message` is what the warning line would say now ('' for nothing),
 * `dismissed` the message the human closed ('' for none), and `state` the
 * state of the harness. Returns { show, dismissed }: whether to show the
 * line, and what counts as closed from now on.
 *
 * A closed message stays closed for as long as it says the same thing. It is
 * forgotten when the line has something else to say, and when the trouble is
 * over (nothing to say, and the harness state is known), so that the same
 * words are shown again if the same thing happens another time.
 */
export function reconcileNotice(message, dismissed, state) {
  const over = message === '' && state !== 'unknown';
  const changed = message !== '' && message !== dismissed;
  const kept = dismissed !== '' && !over && !changed ? dismissed : '';
  return { show: message !== '' && message !== kept, dismissed: kept };
}

/**
 * What happened between two looks at the harness status that the human may
 * want to be told about when they are not looking at the board: a ticket
 * needs their answer, is ready for review or was put on hold, or the harness
 * has stopped for a reason other than their own Stop. Returns one sentence
 * per event; nothing for the first look, when there is nothing to compare with.
 */
export function harnessEvents(before, after) {
  if (!before || !after) return [];
  const fresh = (list, old) => (list ?? []).filter((entry) => !(old ?? []).some((other) => other.id === entry.id));
  const events = [];
  for (const ticket of fresh(after.questions, before.questions)) events.push(`Ticket #${ticket.id} "${ticket.title}" needs your answer.`);
  for (const ticket of fresh(after.reviews, before.reviews)) events.push(`Ticket #${ticket.id} "${ticket.title}" is ready for your review.`);
  for (const ticket of fresh(after.holds, before.holds)) events.push(`Ticket #${ticket.id} "${ticket.title}" is on hold. ${ticket.reason}`);
  if (after.held && !before.held && !after.stopped) events.push(after.held_reason ?? 'The harness stopped with an error and will not start again by itself.');
  return events;
}
