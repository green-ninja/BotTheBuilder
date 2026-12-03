// Whether a ticket says enough to be worked on. No DOM here: the board uses it
// for a badge, the server for the harness setting that leaves such tickets in
// To Do, and node:test tests it.

const MIN_DESCRIPTION = 30; // characters; less than a sentence says little

/**
 * What a ticket lacks to be done well by an agent that knows nothing but the
 * ticket: a list of short reasons, empty if it is ready. Deliberately only
 * what can be told without a model: whether there is a description to speak
 * of, and whether there is anything to check the result against.
 */
export function readyProblems(item) {
  const problems = [];
  if ((item.description ?? '').trim().length < MIN_DESCRIPTION) problems.push('the description says little or nothing');
  if ((item.acceptance_criteria ?? '').trim() === '') problems.push('there are no acceptance criteria');
  return problems;
}
