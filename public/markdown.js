// Reads the Markdown that agents and the human write in comments into a plain
// structure. No DOM here: app.js builds elements from the structure, with
// textContent only (the text may come from an agent, so no HTML is ever made
// from it), and node:test tests the reading.
//
// It knows what such comments use: headings, paragraphs, lists (also nested
// and numbered), fenced code, quotes, rules, and inside a line `code`,
// **bold**, *italic* and links. Anything else stays as the text it is.

// What a link may lead to. Everything else is shown as the text that was written.
const SAFE_LINK = /^https?:\/\/[^\s]+$/i;

// One alternative per kind of span, tried in this order at each place of the text:
// 1-2 code, 3-4 link, 5 bold with stars, 6 bold with underscores, 7 italic with a star,
// 8 italic with underscores (not inside a word: snake_case_names are not italic), 9 a bare address.
const INLINE = new RegExp(
  [
    '(`+)(?!`)([\\s\\S]*?[^`])\\1(?!`)',
    '\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)',
    '\\*\\*([^\\s*](?:[\\s\\S]*?[^\\s*])?)\\*\\*',
    '__([^\\s_](?:[\\s\\S]*?[^\\s_])?)__',
    '\\*([^\\s*](?:[^*]*?[^\\s*])?)\\*',
    '(?<![A-Za-z0-9_])_([^\\s_](?:[^_]*?[^\\s_])?)_(?![A-Za-z0-9_])',
    '(https?:\\/\\/[^\\s<>()]*[^\\s<>().,;:!?\'"])',
  ].join('|'),
  'g',
);

/**
 * The spans of one piece of running text: each `{ text }`, with `bold`,
 * `italic` or `code` set where it applies, and `href` for a link. `style`
 * is what the text is already inside of (bold inside a link, say).
 */
export function parseInline(text, style = {}) {
  const spans = [];
  const plain = (piece) => {
    if (piece !== '') spans.push({ ...style, text: piece });
  };
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    plain(text.slice(at, match.index));
    at = match.index + match[0].length;
    const [whole, , code, label, target, bold, boldToo, italic, italicToo, address] = match;
    if (code !== undefined) spans.push({ ...style, text: code.trim() === '' ? code : code.replace(/^ (.*) $/s, '$1'), code: true });
    else if (label !== undefined) {
      // A link that leads somewhere else than the web is not made a link.
      if (SAFE_LINK.test(target)) spans.push(...parseInline(label, { ...style, href: target }));
      else plain(whole);
    } else if (bold !== undefined || boldToo !== undefined) spans.push(...parseInline(bold ?? boldToo, { ...style, bold: true }));
    else if (italic !== undefined || italicToo !== undefined) spans.push(...parseInline(italic ?? italicToo, { ...style, italic: true }));
    else if (style.href === undefined) spans.push({ ...style, text: address, href: address });
    else plain(address);
  }
  plain(text.slice(at));
  return spans;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;

/**
 * The blocks of a text, in order. Each is one of
 * `{ type: 'heading', level, spans }`, `{ type: 'paragraph', spans }` (line
 * ends inside it are kept: agents write one thought per line),
 * `{ type: 'list', ordered, items: [{ level, spans }] }` (`level` 0 for the
 * outer list, up to 3), `{ type: 'code', text, language }`,
 * `{ type: 'quote', spans }` and `{ type: 'rule' }`.
 */
export function parseMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  const startsBlock = (line) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || QUOTE.test(line);
  let at = 0;
  while (at < lines.length) {
    const line = lines[at];
    if (line.trim() === '') {
      at += 1;
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      // Everything up to a closing fence of the same kind, or to the end if the writer forgot it.
      const code = [];
      at += 1;
      while (at < lines.length && !(lines[at].trim().startsWith(fence[1][0].repeat(fence[1].length)) && /^[`~\s]*$/.test(lines[at]))) {
        code.push(lines[at]);
        at += 1;
      }
      at += 1;
      blocks.push({ type: 'code', text: code.join('\n'), language: fence[2] });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, spans: parseInline(heading[2]) });
      at += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: 'rule' });
      at += 1;
      continue;
    }
    if (ITEM.test(line)) {
      const first = line.match(ITEM);
      const items = [];
      const base = first[1].length;
      while (at < lines.length) {
        const item = lines[at].match(ITEM);
        if (item && !RULE.test(lines[at])) {
          items.push({ level: Math.min(3, Math.max(0, Math.floor((item[1].length - base) / 2))), text: item[3] });
        } else if (lines[at].trim() !== '' && /^\s/.test(lines[at]) && items.length > 0 && !FENCE.test(lines[at])) {
          // An indented line under an item goes on with that item.
          items.at(-1).text += `\n${lines[at].trim()}`;
        } else break;
        at += 1;
      }
      blocks.push({ type: 'list', ordered: /\d/.test(first[2]), items: items.map((item) => ({ level: item.level, spans: parseInline(item.text) })) });
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (at < lines.length && QUOTE.test(lines[at])) {
        quoted.push(lines[at].match(QUOTE)[1]);
        at += 1;
      }
      blocks.push({ type: 'quote', spans: parseInline(quoted.join('\n')) });
      continue;
    }
    const text = [line];
    at += 1;
    while (at < lines.length && lines[at].trim() !== '' && !startsBlock(lines[at])) {
      text.push(lines[at]);
      at += 1;
    }
    blocks.push({ type: 'paragraph', spans: parseInline(text.join('\n')) });
  }
  return blocks;
}
