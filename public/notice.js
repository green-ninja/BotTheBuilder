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
