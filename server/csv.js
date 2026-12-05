// The import of items from pasted CSV text: reading the text, and checking every row.
import { IMPORT_COLUMNS, MAX_IMPORT_ROWS } from './constants.js';
import { HttpError, itemFields } from './validation.js';

// Comma, semicolon or tab: whichever the first non-blank line uses most.
// Cells copied from a spreadsheet arrive tab-separated.
function detectDelimiter(text) {
  const header = text.split(/\r?\n/).find((line) => line.trim()) ?? '';
  const count = (delimiter) => header.split(delimiter).length - 1;
  return [',', ';', '\t'].reduce((best, delimiter) => (count(delimiter) > count(best) ? delimiter : best));
}

/**
 * Parses CSV text into records `{ line, fields }`, where `line` is the
 * 1-based line the record starts on. Handles quoted fields ("" is a literal
 * quote; separators and line breaks may appear inside quotes), LF and CRLF
 * line ends and a leading byte order mark. Blank lines are skipped.
 */
export function parseCsv(text) {
  const input = text.replace(/^﻿/, '');
  const delimiter = detectDelimiter(input);
  const records = [];
  let fields = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  let quoteLine = 1;

  function endRecord() {
    fields.push(field);
    field = '';
    const blank = fields.length === 1 && fields[0].trim() === '';
    if (!blank) records.push({ line: recordLine, fields });
    fields = [];
  }

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch !== '"') {
        if (ch === '\n') line++;
        field += ch;
      } else if (input[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
      quoteLine = line;
    } else if (ch === delimiter) {
      fields.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  if (quoted) throw new HttpError(422, `Line ${quoteLine}: a quoted field is opened with " but never closed`);
  if (field !== '' || fields.length > 0) endRecord();
  return records;
}

/**
 * Turns pasted CSV into a list of validated item fields. The first record is
 * the header row. Collects the problems of every row and throws one 422 that
 * lists them, so nothing is imported unless the whole paste is valid.
 */
export function importRows(csv) {
  const allowed = `Allowed columns: ${IMPORT_COLUMNS.join(', ')}`;
  if (typeof csv !== 'string' || !csv.trim()) throw new HttpError(422, `csv is required: CSV text with a header row. ${allowed}.`);

  const [header, ...records] = parseCsv(csv);
  if (!header) throw new HttpError(422, `The CSV is empty. ${allowed}.`);
  const columns = header.fields.map((name) => name.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const unknown = columns.filter((name) => !IMPORT_COLUMNS.includes(name));
  if (unknown.length > 0) {
    throw new HttpError(422, `The first line must be a header row naming the columns. Unknown column(s): ${unknown.map((name) => `"${name}"`).join(', ')}. ${allowed}.`);
  }
  if (new Set(columns).size !== columns.length) throw new HttpError(422, 'The header row names a column more than once.');
  if (!columns.includes('title')) throw new HttpError(422, `The header row must contain a "title" column. ${allowed}.`);
  if (records.length === 0) throw new HttpError(422, 'The CSV has a header row but no items below it.');
  if (records.length > MAX_IMPORT_ROWS) throw new HttpError(422, `The CSV has ${records.length} items; at most ${MAX_IMPORT_ROWS} can be imported at once.`);

  const problems = [];
  const items = records.map(({ line, fields }) => {
    try {
      if (fields.length > columns.length) {
        throw new HttpError(422, `has ${fields.length} fields but the header has ${columns.length} (put quotes around a field that contains the separator)`);
      }
      const row = Object.fromEntries(columns.map((name, i) => [name, fields[i] ?? '']));
      const priority = row.priority?.trim();
      delete row.priority; // empty or absent: the default applies
      if (priority) {
        if (!/^\d{1,9}$/.test(priority)) throw new HttpError(422, 'priority must be a non-negative integer (lower = more important)');
        row.priority = Number(priority);
      }
      return itemFields(row, { partial: false });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      problems.push(`Line ${line}: ${err.message}`);
      return null;
    }
  });
  if (problems.length > 0) {
    const shown = problems.slice(0, 20);
    if (problems.length > shown.length) shown.push(`... and ${problems.length - shown.length} more`);
    throw new HttpError(422, `Nothing was imported. ${problems.length} line(s) need fixing:\n${shown.join('\n')}`);
  }
  return items;
}
