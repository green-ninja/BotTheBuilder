// What the ticket dialog says about the summary of a long conversation. No DOM
// here: app.js shows the result, and node:test tests it.
//
// The harness replaces the older comments of a long conversation by a summary
// when it hands the ticket to a model (see `summarise_conversation` in
// harness.py). The human still sees every comment. This says what the model
// is given instead, and what the human can do about it.

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const chars = (n) => `${n.toLocaleString('en-US')} characters`;

/**
 * For the detail of a ticket (`comments`, `digest`, `digest_wanted`, `status`,
 * `archived_at`): `text` to show (empty: nothing to say), `summary` (the
 * summary's text, or null), `upto` (the id of the last comment it covers, 0 if
 * there is none), and whether the human can ask for a summary (`canRequest`)
 * or discard what there is (`canDiscard`, with `discardLabel` for the button).
 */
export function digestNote(detail) {
  const comments = detail?.comments ?? [];
  const digest = detail?.digest ?? null;
  const wanted = Boolean(detail?.digest_wanted);
  const frozen = Boolean(detail?.archived_at);
  const size = comments.reduce((sum, comment) => sum + comment.body.length, 0);
  const lines = [];
  if (digest) {
    const covered = comments.filter((comment) => comment.id <= digest.upto);
    const after = comments.length - covered.length;
    lines.push(
      `The model is given a summary in place of the first ${count(covered.length, 'comment')}: ${chars(digest.chars)} instead of ${chars(covered.reduce((sum, comment) => sum + comment.body.length, 0))}. ` +
        `What you wrote in them it still gets word for word${after ? `, and the ${count(after, 'comment')} after them in full` : ''}. You see every comment, as before.`,
    );
    if (wanted) lines.push("You asked for a new summary. It is written when the ticket's next step starts.");
  } else if (wanted) {
    lines.push("You asked for a summary of this conversation. It is written when the ticket's next step starts; until then nothing changes.");
  } else if (comments.length >= 2) {
    lines.push(`The model is given this conversation in full: ${count(comments.length, 'comment')}, ${chars(size)}.`);
  }
  return {
    text: lines.join(' '),
    summary: digest?.body ?? null,
    upto: digest?.upto ?? 0,
    canRequest: !frozen && !wanted && detail?.status !== 'Done' && comments.filter((comment) => comment.id > (digest?.upto ?? 0)).length >= 2,
    canDiscard: !frozen && Boolean(digest || wanted),
    discardLabel: digest ? 'Discard the summary' : 'Withdraw the request',
  };
}
