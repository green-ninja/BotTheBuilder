// Reads a unified diff (what `git diff` prints) line by line and says, for
// every line, which file it belongs to and which line of that file it is.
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
