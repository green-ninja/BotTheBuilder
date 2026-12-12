// Reads a unified diff (what `git diff` prints) line by line and says, for
// every line, which file it belongs to and which line of that file it is.
// Also words what the page says about a ticket's changes as a whole.
// No DOM here: the diff viewer uses it to let the human attach a note to a
// line, and node:test tests it.

/**
 * Returns one entry per line of `patch`: { kind, text, path, line, side }.
 * kind is 'file' (the headers of a file), 'hunk' (an @@ line), 'add', 'del',
 * 'ctx' (an unchanged line) or 'meta' (anything else). For 'add', 'del' and
 * 'ctx', `path` is the file and `line` the line number: in the new version of
 * the file (side 'new'), or for a removed line in the old one (side 'old').
 * Those are the lines a note can be attached to.
 */
export function parsePatch(patch) {
  const lines = [];
  let path = '';
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const text of String(patch ?? '').split('\n')) {
    const entry = { kind: 'meta', text, path: null, line: null, side: null };
    if (text.startsWith('diff --git ')) {
      // "diff --git a/<path> b/<path>": the name after " b/" is the file as it is now.
      path = text.slice(text.lastIndexOf(' b/') + 3);
      inHunk = false;
      entry.kind = 'file';
    } else if (!inHunk && (text.startsWith('--- ') || text.startsWith('+++ ') || /^(index|new file|deleted file|similarity|rename|old mode|new mode|Binary files) /.test(text))) {
      if (text.startsWith('+++ b/')) path = text.slice(6);
      entry.kind = 'file';
    } else if (text.startsWith('@@')) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (range) {
        oldLine = Number(range[1]);
        newLine = Number(range[2]);
        inHunk = true;
      }
      entry.kind = 'hunk';
    } else if (inHunk && text.startsWith('+')) {
      Object.assign(entry, { kind: 'add', path, line: newLine, side: 'new' });
      newLine += 1;
    } else if (inHunk && text.startsWith('-')) {
      Object.assign(entry, { kind: 'del', path, line: oldLine, side: 'old' });
      oldLine += 1;
    } else if (inHunk && text.startsWith(' ')) {
      Object.assign(entry, { kind: 'ctx', path, line: newLine, side: 'new' });
      oldLine += 1;
      newLine += 1;
    }
    lines.push(entry);
  }
  return lines;
}

/**
 * What the page says about a ticket's changes as the server gave them
 * (`changes`, which was found; `detail` is the ticket). Returns { status:
 * the sentence above the list of files; note: what else there is to know
 * about this diff, or ''; scope: the label of the button that switches
 * between all changes and those since the last review, or null where there
 * is nothing to switch to; heading and compared: the title and the first
 * sentence of the diff viewer }.
 */
export function changesText(changes, detail) {
  const count = changes.files.length;
  const files = `${count} file${count === 1 ? '' : 's'}`;
  const on = (changes.built_on ?? []).map((id) => `#${id}`).join(', ');
  // The work of the tickets it is built on is on the branch as well, and is not the ticket's: it is left out.
  const against = `${changes.base}${on ? ` and the work of ${on}, which this ticket is built on` : ''}`;
  const notes = changes.notes ?? [];
  const said = [];
  if (notes.includes('since-unknown')) said.push('The commit this ticket stood at when it was last reviewed is not in the repository any more, so all its changes are shown.');
  if (notes.includes('since-merged')) said.push("What was merged into the branch since the last review could not be told from the ticket's own changes, so it is shown as well.");
  if (notes.includes('base-conflict')) said.push('The work this ticket is built on does not merge cleanly, so some of it may be shown as changed by this ticket.');
  let status;
  if (changes.since) status = count === 0 ? `Nothing has changed on ${changes.branch} since the last review.` : `Since the last review, ${files} changed on ${changes.branch}:`;
  else status = count === 0 ? `The branch ${changes.branch} does not differ from ${against}.` : `The branch ${changes.branch} changes ${files} compared with ${against}:`;
  let scope = null;
  if (detail?.reviewed_head && !notes.includes('since-unknown')) scope = changes.since ? 'Show All Changes' : 'Show Changes Since Last Review';
  return {
    status,
    note: said.join(' '),
    scope,
    heading: `Changes of #${detail?.id ?? ''}${changes.since ? ' Since the Last Review' : ''}`,
    compared: changes.since ? `What changed on ${changes.branch} since the last review` : `${changes.branch} compared with ${against}`,
  };
}
