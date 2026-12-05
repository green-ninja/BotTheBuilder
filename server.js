// HTTP layer: routes, validation, agent auth and the workflow rules.
// Storage and the atomic state changes live in db.js.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import express from 'express';
import { FORMER_AUTHOR, STATUSES, openDb } from './db.js';
import { CHECK_KINDS, sendBackTarget, shapeProblems, stageExits, stageOf, stagesOf } from './public/pipeline.js';
import { readyProblems } from './public/ready.js';

const ROOT = import.meta.dirname;
const MAX_TITLE = 200;
const MAX_TEXT = 100_000;
const MAX_AGENT_NAME = 64;
const MAX_IMPORT_ROWS = 1000;
const HARNESS_TICK_MS = 3000; // how often the harness is checked and, if needed, started
const AUTO_START_GAP_MS = 5_000; // never auto-start more often than this
const LLM_CHECK_MS = 15_000; // how long a detected local LLM is trusted before it is probed again
const LLM_PROBE_TIMEOUT_MS = 4_000;
const RUN_LOG_LINES = 5000; // how much of a harness run's output is kept with the ticket
const RUN_LOG_CHARS = 200_000;
const IMPORT_COLUMNS = ['title', 'description', 'acceptance_criteria', 'priority'];
const MAX_BLOCKERS = 20; // how many other items one item may wait for
const MAX_SUGGESTIONS_PER_ITEM = 5; // undecided follow-up suggestions one item may have at a time
const MAX_SUGGESTION_TEXT = 5000;
const MAX_NOTES = 50; // notes on the lines of one item's changes
const MAX_NOTE = 2000;
const MAX_LESSON = 500; // a lesson is a rule in a sentence or two
const MAX_DIGEST = 20000; // the summary that stands in for the older comments of a long conversation
// The settings for long tickets, in characters: from when a conversation is summarised, and how much of a diff is read at once.
const MIN_PROMPT_CHARS = 4000;
const MAX_PROMPT_CHARS = 400000;
const MAX_DIFF_PARTS = 40;
const MAX_LESSONS = 30; // lessons in force per project: all of them go into every prompt
const MAX_PENDING_LESSONS_PER_ITEM = 3;
const MAX_ATTACHMENTS = 10; // files per item
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_ATTACHMENT_NAME = 120;
const MAX_SCREENSHOTS = 8; // pictures the harness may attach to one item
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024; // a request body that is JSON: every route but the two that take a file
const MAX_SHOT_URLS = 5; // pages one screenshot step may take a picture of
const DAY_MS = 24 * 60 * 60 * 1000;
// How long the harness waits before it tries a step again that failed because the model provider had trouble:
// after the first such failure, the second, and so on.
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
const MAX_RETRY_LIMIT = RETRY_DELAYS_MS.length;
const TRANSIENT_EXIT = 3; // the exit code with which harness.py says "this may pass"
const CONFIG_EXIT = 2; // and "the setup is wrong", which no other ticket would survive either
const BREAKER_RUNS = 3; // this many failed runs in a row stop everything: something is wrong beyond one ticket
// A harness container that is still up after this many time limits, and this much more, is taken to hang.
// harness.py ends each call of a coding tool or a command after one time limit, and a step may need a few calls
// (a long diff is read in parts, a summary is written first), so no working step comes near it.
const WATCHDOG_LIMITS = 3;
const WATCHDOG_GRACE_MS = 10 * 60_000;
// What the human can be told about through the notification address.
export const NOTIFY_EVENTS = ['question', 'review', 'hold', 'stopped'];
const NOTIFY_TIMEOUT_MS = 5000;
const GITHUB_POLL_MS = 60_000; // how often GitHub is asked about the open pull requests
const GITHUB_TIMEOUT_MS = 15_000;
const DELIVERIES = ['merge', 'pr']; // how approved work is delivered: merged in the local repository, or as a pull request on GitHub
const MAX_BUDGET_USD = 1_000_000;
const MAX_TOKENS = 1e12;

// Everything the page needs comes from this origin; nothing inline is allowed
// on the board, so ticket text can never turn into running script.
// blob: lets the page preview an image or video the human has chosen but not uploaded yet.
const CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
// An attachment opened on its own is a picture or a film and nothing else.
const ATTACHMENT_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
// /docs is a single self-contained file, so it needs its inline script and style.
const DOCS_CSP = "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Workflow rules
// ---------------------------------------------------------------------------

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

function assertTransition(...args) {
  const problem = checkTransition(...args);
  if (problem) throw new HttpError(409, problem);
}

/** Archived items are frozen: they cannot be moved, claimed or submitted. */
function assertNotArchived(item, hint) {
  if (item.archived_at) throw new HttpError(409, `Item #${item.id} is archived. ${hint}`);
}

/** While the agent's question about an item is unanswered, the agent can do nothing more with the item. */
function assertNotWaiting(item) {
  if (item.question_at) throw new HttpError(409, `Item #${item.id} is waiting for the human's answer to a question. Work on it continues once the human has answered in a comment.`);
}

const HUMAN_ARCHIVED_HINT = 'Unarchive it before moving it.';
const AGENT_ARCHIVED_HINT = 'The human has put it aside: stop working on it and poll for the next item.';

// ---------------------------------------------------------------------------
// Agent token
// ---------------------------------------------------------------------------

/**
 * AGENT_TOKEN from the environment wins. Otherwise use the token stored in
 * the database, generating and persisting one on first run.
 */
export function resolveToken(db, envToken) {
  if (envToken) return { token: envToken, source: 'env' };
  const stored = db.getSetting('agent_token');
  if (stored) return { token: stored, source: 'db' };
  const token = randomBytes(32).toString('hex');
  db.setSetting('agent_token', token);
  return { token, source: 'generated' };
}

/**
 * The board key: what the human's side of the API asks for, so that an agent
 * container, which can reach the server too, cannot act as the human (approve
 * its own work, change the settings). BOARD_KEY from the environment wins;
 * "off" switches the lock off. Otherwise the key stored in the database is
 * used, and one is generated and stored on first run. Returns { key, source }
 * with key null if the lock is off.
 */
export function resolveBoardKey(db, envKey) {
  if (['off', 'none', 'false', '0'].includes(String(envKey ?? '').toLowerCase())) return { key: null, source: 'off' };
  if (envKey) return { key: envKey, source: 'env' };
  const stored = db.getSetting('board_key');
  if (stored) return { key: stored, source: 'db' };
  const key = randomBytes(24).toString('hex');
  db.setSetting('board_key', key);
  return { key, source: 'generated' };
}

const BOARD_COOKIE = 'btb_key';
// What the cookie holds is made from the board key and this label, not the key itself: a cookie that is read
// somewhere (a browser profile, a proxy log) then gives away no key that also works in a header.
const COOKIE_LABEL = 'botthebuilder board cookie v1';
// Requests with these methods change nothing, so it does not matter which page sent them.
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

function sha256(text) {
  return createHash('sha256').update(text).digest();
}

/**
 * The value of the cookie `name` in a Cookie header, or undefined. Only the
 * first "=" of a pair separates name and value: a value may contain more of
 * them (base64 ends in "=").
 */
export function cookieValue(header, name) {
  for (const pair of String(header ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at > 0 && pair.slice(0, at).trim() === name) return pair.slice(at + 1).trim();
  }
  return undefined;
}

/** What follows "Bearer " in an Authorization header, whole (a key may contain a space), or undefined. */
function bearerOf(req) {
  return /^bearer (.+)$/i.exec(req.get('authorization') ?? '')?.[1];
}

/**
 * The link that unlocks a browser, as printed when the server starts. The key
 * is encoded: in an address "+" would be read as a space, and "&", "#" or
 * "=" would cut the key short.
 */
export function unlockLink(port, key) {
  return `http://127.0.0.1:${port}/?key=${encodeURIComponent(key)}`;
}

// ---------------------------------------------------------------------------
// Request helpers and validation
// ---------------------------------------------------------------------------

function bodyOf(req) {
  const body = req.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function requiredText(value, name, max = MAX_TEXT) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(422, `${name} is required and must be a non-empty string`);
  if (value.length > max) throw new HttpError(422, `${name} must be at most ${max} characters`);
  return value.trim();
}

function optionalText(value, name, max = MAX_TEXT) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(422, `${name} must be a string`);
  if (value.length > max) throw new HttpError(422, `${name} must be at most ${max} characters`);
  return value;
}

function optionalIndex(value) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new HttpError(422, 'position must be a non-negative integer (0 = top of the column)');
  return value;
}

function itemFields(body, { partial }) {
  const fields = {};
  if (!partial || body.title !== undefined) fields.title = requiredText(body.title, 'title', MAX_TITLE);
  fields.description = optionalText(body.description, 'description');
  fields.acceptance_criteria = optionalText(body.acceptance_criteria, 'acceptance_criteria');
  if (body.priority !== undefined) {
    if (!Number.isInteger(body.priority) || body.priority < 0) throw new HttpError(422, 'priority must be a non-negative integer (lower = more important)');
    fields.priority = body.priority;
  }
  if (body.project !== undefined) {
    if (typeof body.project !== 'string' || !/^([A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/.test(body.project)) throw new HttpError(422, 'project must be the name of a project folder (or empty for none)');
    fields.project = body.project;
  }
  if (body.blocked_by !== undefined) {
    const ids = body.blocked_by;
    if (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id) || id < 1) || ids.length > MAX_BLOCKERS) {
      throw new HttpError(422, `blocked_by must be a list of at most ${MAX_BLOCKERS} item ids`);
    }
    fields.blocked_by = [...new Set(ids)].sort((a, b) => a - b);
  }
  // The model and the coding tool this one item is to be done with, in every model step, whatever the pipeline says. Empty: as the pipeline says.
  if (body.run_model !== undefined) fields.run_model = singleLine(body.run_model ?? '', 'run_model', 200, MODEL_NAME);
  if (body.run_tool !== undefined) {
    if (body.run_tool !== '' && !TOOLS.includes(body.run_tool)) throw new HttpError(422, `run_tool must be one of: ${TOOLS.join(', ')} (or empty, to use what the pipeline says)`);
    fields.run_tool = body.run_tool;
  }
  return fields;
}

// The names the server itself writes comments and moves under. A comment by "human" or "github" is an instruction
// to every later step, and one by "BotTheBuilder" is the board's own word, so no agent may sign with them.
// The board's former name belongs to them: an upgrade step in db.js renames whatever was written under it to
// "BotTheBuilder" at every start, so a comment signed with it would turn into one of the board's own.
const RESERVED_NAMES = ['human', 'github', 'botthebuilder', FORMER_AUTHOR];
// Plain ASCII only, so that no name can merely look like a reserved one ("humаn" with a Cyrillic letter).
const AGENT_NAME = /^[A-Za-z0-9._-]+$/;

/** The name an agent gives for itself: checked wherever it becomes the author of something. */
function agentName(value) {
  const name = requiredText(value, 'agent', MAX_AGENT_NAME);
  if (!AGENT_NAME.test(name)) throw new HttpError(422, 'agent must consist of letters (A-Z, a-z), digits, dots, underscores and hyphens only, for example "claude-1"');
  if (RESERVED_NAMES.includes(name.toLowerCase())) throw new HttpError(422, `agent must not be "${name}": that name is reserved for the human and for the board itself`);
  return name;
}

// ?archived= on the human item list: false (default) hides archived items,
// true returns only archived items, all returns both.
function archivedFilter(value) {
  const modes = { false: 'active', true: 'only', all: 'all' };
  if (value === undefined) return 'active';
  if (!Object.hasOwn(modes, value)) throw new HttpError(422, 'archived must be one of: false, true, all');
  return modes[value];
}

function statusFilter(value) {
  if (value === undefined) return undefined;
  if (!STATUSES.includes(value)) throw new HttpError(422, `status must be one of: ${STATUSES.join(', ')}`);
  return value;
}

/** Validates the review payload, including the mandatory docs checklist. */
export function reviewPayload(body) {
  const summary = requiredText(body.summary, 'summary');
  if (typeof body.docs_updated !== 'boolean') throw new HttpError(422, 'docs_updated is required and must be true or false');
  const files = body.docs_files ?? [];
  if (!Array.isArray(files) || files.some((file) => typeof file !== 'string' || !file.trim() || file.length > 500)) {
    throw new HttpError(422, 'docs_files must be an array of non-empty path strings');
  }
  const docs_files = files.map((file) => file.trim());
  if (body.docs_updated && docs_files.length === 0) {
    throw new HttpError(422, 'docs_updated is true, so docs_files must list at least one updated doc file');
  }
  let docs_skipped_reason = null;
  if (!body.docs_updated) {
    if (typeof body.docs_skipped_reason !== 'string' || !body.docs_skipped_reason.trim()) {
      throw new HttpError(422, 'docs_updated is false, so docs_skipped_reason is required');
    }
    docs_skipped_reason = requiredText(body.docs_skipped_reason, 'docs_skipped_reason', 2000);
  }
  return { summary, docs_updated: body.docs_updated, docs_files, docs_skipped_reason };
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/**
 * Says what kind of file `data` (a Buffer) is by its first bytes, not by what
 * the sender claims: { mime, ext, video } for the image and video formats
 * that may be attached, otherwise null. Only these are ever stored, and they
 * are served under the type found here, so an upload can never be handed to
 * a browser as a page or a script.
 */
export function sniffMedia(data) {
  const ascii = (from, to) => data.subarray(from, to).toString('latin1');
  if (data.length < 12) return null;
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png', video: false };
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg', video: false };
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return { mime: 'image/gif', ext: 'gif', video: false };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp', video: false };
  if (ascii(4, 8) === 'ftyp') return ascii(8, 12) === 'qt  ' ? { mime: 'video/quicktime', ext: 'mov', video: true } : { mime: 'video/mp4', ext: 'mp4', video: true };
  if (data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { mime: 'video/webm', ext: 'webm', video: true };
  return null;
}

/** A safe display name for an attachment: the last path segment of what was given, without control characters, with the right extension. */
function attachmentName(raw, ext, fallback) {
  const base = String(raw ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\0-\x1f\x7f"<>|:*?]/g, '')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, MAX_ATTACHMENT_NAME);
  const stem = base.replace(/\.[A-Za-z0-9]{1,5}$/, '') || fallback;
  return `${stem}.${ext}`;
}

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Review notes
// ---------------------------------------------------------------------------

/**
 * Turns the notes the human made on lines of an item's changes into the text
 * that goes into the rejection comment: for each note the file and line, the
 * line itself as it stood in the diff, and what the human said about it.
 */
export function notesText(notes) {
  if (notes.length === 0) return '';
  const entries = notes.map((note) => {
    const where = `\`${note.path}:${note.line}\`${note.side === 'old' ? ' (a line that was removed)' : ''}`;
    const quoted = note.quote ? `\n  > ${note.quote}` : '';
    return `- ${where}${quoted}\n  ${note.body.replace(/\n/g, '\n  ')}`;
  });
  return `**Notes on the changes** (${notes.length}), each on the line it is about:\n\n${entries.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Plans: a goal broken down into tickets
// ---------------------------------------------------------------------------

const MAX_GOAL = 20_000;
const MAX_PLAN_TICKETS = 20;

/**
 * Checks the tickets an agent proposes for a goal and returns them in stored
 * form: { title, description, acceptance_criteria, priority, depends_on }.
 * `depends_on` lists the positions (from 1) of earlier tickets of the same
 * list that have to be done first. Throws a 422 that says what is wrong.
 */
export function planTickets(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PLAN_TICKETS) throw new HttpError(422, `tickets must be a list of 1 to ${MAX_PLAN_TICKETS} tickets`);
  return list.map((ticket, index) => {
    const where = `ticket ${index + 1}`;
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) throw new HttpError(422, `${where} must be an object with a title`);
    const title = requiredText(ticket.title, `${where}: title`, MAX_TITLE).replace(/\s+/g, ' ');
    const priority = ticket.priority ?? 3;
    if (!Number.isInteger(priority) || priority < 0 || priority > 99) throw new HttpError(422, `${where}: priority must be a whole number, 1 for the most urgent`);
    const needs = ticket.depends_on ?? [];
    if (!Array.isArray(needs) || needs.some((position) => !Number.isInteger(position) || position < 1 || position > index)) {
      throw new HttpError(422, `${where}: depends_on must list positions of tickets before it in the list (1 to ${index})`);
    }
    return {
      title,
      description: optionalText(ticket.description, `${where}: description`)?.trim() ?? '',
      acceptance_criteria: optionalText(ticket.acceptance_criteria, `${where}: acceptance_criteria`)?.trim() ?? '',
      priority,
      depends_on: [...new Set(needs)].sort((a, b) => a - b),
    };
  });
}

/** `tickets` without those at the positions (from 1) in `skip`; what depended on a ticket that is left out no longer does. */
export function withoutTickets(tickets, skip) {
  const kept = tickets.map((ticket, index) => (skip.includes(index + 1) ? null : ticket));
  const position = (old) => kept.slice(0, old).filter(Boolean).length; // where the ticket at an old position is in the new list
  return kept.filter(Boolean).map((ticket) => ({ ...ticket, depends_on: ticket.depends_on.filter((old) => kept[old - 1]).map(position) }));
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

const MAX_PIPELINE_STEPS = 12;
// analyse: the model reads and writes a report. code: the model changes the code.
// test: no model; a command is run, and if it fails the ticket goes back to the code step before it.
// screenshot: no model either; the app is started and pictures of its pages are attached to the ticket.
const STEP_KINDS = ['analyse', 'code', 'test', 'screenshot'];
// CHECK_KINDS (test, screenshot: no model; what they find wrong is for a code step to put right) and the shape of
// a pipeline (which steps run side by side, where a ticket goes from each) are in public/pipeline.js.
const MAX_COMMAND = 500;
// What a model step is done with. aider: the model proposes changes and Aider applies them, in one go.
// claude: Claude Code, which works on its own (reads files, runs commands, tries again) until it is done.
// custom: an agent command set on the host (HARNESS_AGENT_CMD), for any other tool.
export const TOOLS = ['aider', 'claude', 'custom'];
const MODEL_NAME = /^[\w.:/@-]*$/;

// The step a ticket returns to when a step is not satisfied: see `sendBackTarget` in public/pipeline.js.
export { sendBackTarget };

/**
 * The steps every ticket goes through, used until the human defines their
 * own. Each step runs in its own fresh harness container; what a step
 * produces is posted on the ticket, which is how later steps learn of it.
 */
export const DEFAULT_PIPELINE = [
  {
    name: 'Plan',
    kind: 'analyse',
    prompt:
      'Read the ticket and write an implementation plan. Do not write code.\n' +
      'Cover: what will change and why; which existing files and functions are affected; new files with their paths; data or API changes; tests to add; documentation to update; risks and open questions together with the answer you will assume.\n' +
      'Be concrete and name real files from this repository.',
  },
  {
    name: 'Check the plan against the codebase',
    kind: 'analyse',
    prompt:
      'The previous step wrote an implementation plan (see the conversation). Check it against the actual codebase.\n' +
      'Do the files, functions and patterns it relies on really exist? Does every change sit in the right place for this project\'s structure and conventions? Would it duplicate something that already exists? Is anything missing?\n' +
      'Correct the plan where needed, then output the complete final plan that the next step will implement. Do not write code.\n' +
      'Requirement of this step: a final plan that fits the codebase. If the plan is so wrong or incomplete that it has to be written again from scratch, send the ticket back and say what the new plan must cover.',
  },
  {
    name: 'Write the code',
    kind: 'code',
    prompt:
      'Implement the ticket by following the final plan from the previous steps. Meet every acceptance criterion.\n' +
      'Add or update tests where the project has tests, and update every documentation file the change affects.\n' +
      'Requirement of this step: the plan can be implemented as written. If it cannot (it contradicts the codebase or the ticket, or leaves out something essential), do not guess: change nothing, send the ticket back and say what the plan must settle.',
  },
  {
    name: 'Review the code',
    kind: 'analyse',
    prompt:
      'Review the changes on this ticket\'s branch (the diff is included below) as a strict senior reviewer. Do not change any code.\n' +
      'Check: correctness; each acceptance criterion; edge cases and error handling; security; tests; documentation; the project\'s conventions; leftover debug code.\n' +
      'Output a numbered list of concrete findings, the most important first and at most ten. For each: the file, what is wrong, how to fix it, and a severity (must fix, should fix, or nit). Report only real problems you can point to in the diff; do not list what is fine, and do not speculate about things that might be missing. If there is nothing to fix, say "No findings."\n' +
      'Requirement of this step: there is an implementation worth reviewing. Findings that can be fixed are work for the next step, so list them and finish. Send the ticket back only if the implementation is missing or misses the point of the ticket so badly that it must be written again.',
  },
  {
    name: 'Fix the review findings',
    kind: 'code',
    prompt:
      'Fix what is still open: every "must fix" and "should fix" finding of the code review and, if quality assurance sent the ticket back to this step, everything its report says is not satisfied. Do not make unrelated changes.\n' +
      'If there is nothing to fix, change nothing.\n' +
      'Requirement of this step: the findings can be acted on. If one is too unclear or plainly wrong to act on, send the ticket back and say which and why.',
  },
  {
    name: 'Quality assurance',
    kind: 'analyse',
    prompt:
      'Do the final quality check of the changes on this ticket\'s branch (the diff is included below). Do not change any code.\n' +
      'Go through the acceptance criteria one by one and state for each whether the code satisfies it, with the evidence. Check that new behaviour is covered by tests and that the documentation was updated.\n' +
      'Requirement of this step: every acceptance criterion is satisfied, with tests and documentation in place. If anything is not, send the ticket back and list exactly what has to be fixed.',
  },
];

// How often a ticket may be sent back a step before the pipeline moves on regardless.
export const DEFAULT_MAX_RETURNS = 3;
const MAX_RETURNS_LIMIT = 20;

/** Checks the send-back limit the human submitted. */
export function validateMaxReturns(value) {
  if (value === undefined) return DEFAULT_MAX_RETURNS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_RETURNS_LIMIT) {
    throw new HttpError(422, `max_returns must be a whole number from 0 (never send back) to ${MAX_RETURNS_LIMIT}`);
  }
  return value;
}

const MAX_GENERAL_PROMPT = 8000;

/**
 * Checks the general instructions of a pipeline: text that every model step
 * is given in front of its own instructions. Empty if left out.
 */
export function validateGeneralPrompt(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > MAX_GENERAL_PROMPT) throw new HttpError(422, `general_prompt must be text of at most ${MAX_GENERAL_PROMPT} characters`);
  return value.trim();
}

/** Checks the switch that lets steps ask the human a question. On unless switched off. */
export function validateQuestions(value) {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new HttpError(422, 'questions must be true (steps may ask the human a question) or false');
  return value;
}

/** Checks a pipeline the human submitted and returns it in stored form. */
export function validatePipeline(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_PIPELINE_STEPS) {
    throw new HttpError(422, `steps must be a list of 1 to ${MAX_PIPELINE_STEPS} steps`);
  }
  const checked = steps.map((step, i) => {
    const where = `step ${i + 1}`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new HttpError(422, `${where} must be an object with name, kind and prompt (or command, for a test step; or url, for a screenshot step)`);
    if (!STEP_KINDS.includes(step.kind)) throw new HttpError(422, `${where}: kind must be "analyse" (writes a report), "code" (changes the code), "test" (runs a command) or "screenshot" (takes pictures of the running app)`);
    const name = singleLine(requiredText(step.name, `${where}: name`, 80), `${where}: name`, 80);
    // The shape: whether the step runs side by side with the one before it, and where the ticket goes from its stage.
    const shape = {};
    if (step.parallel !== undefined && step.parallel !== null && step.parallel !== false) {
      if (step.parallel !== true) throw new HttpError(422, `${where}: parallel must be true (the step runs side by side with the step before it) or left out`);
      shape.parallel = true;
    }
    if (step.on_done !== undefined && step.on_done !== null) {
      if (step.on_done !== 'end' && !Number.isInteger(step.on_done)) throw new HttpError(422, `${where}: on_done must be the index of the step the ticket goes on to when this one is satisfied, or "end"`);
      shape.on_done = step.on_done;
    }
    if (step.on_send_back !== undefined && step.on_send_back !== null) {
      if (!Number.isInteger(step.on_send_back)) throw new HttpError(422, `${where}: on_send_back must be the index of the step the ticket goes to when this one is not satisfied`);
      shape.on_send_back = step.on_send_back;
    }
    if (step.kind === 'test') return { name, kind: 'test', command: singleLine(requiredText(step.command, `${where}: command`, MAX_COMMAND), `${where}: command`, MAX_COMMAND), ...shape };
    if (step.kind === 'screenshot') {
      // The pages to take pictures of are pages of the app the step starts, inside the harness container: nothing else.
      const urls = singleLine(requiredText(step.url, `${where}: url`, 1000), `${where}: url`, 1000).split(/[\s,]+/).filter(Boolean);
      const local = (url) => ['localhost', '127.0.0.1'].includes(URL.parse(url)?.hostname) && URL.parse(url).protocol === 'http:';
      if (urls.length > MAX_SHOT_URLS || !urls.every(local)) throw new HttpError(422, `${where}: url must be 1 to ${MAX_SHOT_URLS} addresses of the app as it runs in the harness container, each starting with http://localhost, for example http://localhost:3000/`);
      const command = step.command === undefined || step.command === null ? '' : singleLine(step.command, `${where}: command`, MAX_COMMAND);
      return { name, kind: 'screenshot', url: urls.join(' '), ...(command ? { command } : {}), ...shape };
    }
    // A model step may name its own model and its own coding tool; left out, the harness settings apply.
    const own = {};
    const model = step.model === undefined || step.model === null ? '' : singleLine(step.model, `${where}: model`, 200, MODEL_NAME);
    if (model) own.model = model;
    if (step.tool !== undefined && step.tool !== null && step.tool !== '') {
      if (!TOOLS.includes(step.tool)) throw new HttpError(422, `${where}: tool must be one of: ${TOOLS.join(', ')} (or left out, to use the one from the harness settings)`);
      own.tool = step.tool;
    }
    return { name, kind: step.kind, prompt: requiredText(step.prompt, `${where}: prompt`, 8000), ...own, ...shape };
  });
  const wrong = shapeProblems(checked).find((problem) => !problem.warning);
  if (wrong) throw new HttpError(422, wrong.message);
  // A target is stored as the first step of the stage it lies in, and not at all where it is what happens anyway.
  const stages = stagesOf(checked);
  const first = (index) => stages[stageOf(checked, index)].first;
  return checked.map((step, i) => {
    const { on_done: done, on_send_back: back, ...rest } = step;
    const next = stages[stageOf(checked, i) + 1]?.first;
    return {
      ...rest,
      ...(done === 'end' && next !== undefined ? { on_done: 'end' } : {}),
      ...(Number.isInteger(done) && first(done) !== next ? { on_done: first(done) } : {}),
      ...(Number.isInteger(back) ? { on_send_back: first(back) } : {}),
    };
  });
}

/**
 * The step a ticket starts at when it is taken: the one the human chose when sending it back (`resume`), else the
 * first. Always the first step of a stage, and within the pipeline as it is now.
 */
export function startStep(steps, resume) {
  const index = Math.min(Math.max(resume ?? 0, 0), steps.length - 1);
  return stagesOf(steps)[stageOf(steps, index)]?.first ?? 0;
}

// What a project may set differently from the shared harness settings.
const PROJECT_FIELDS = ['base_branch', 'read_files', 'aider_args', 'delivery'];

/**
 * What one project sets differently from the shared settings: its own base
 * branch, context files, Aider arguments and pipeline. null means "as
 * shared". Stored together for all projects as JSON under `project_config`.
 */
export function loadProjectSettings(db, project) {
  let own = {};
  try {
    const all = JSON.parse(db.getSetting('project_config') || '{}');
    if (all && typeof all === 'object' && Object.hasOwn(all, project) && all[project] && typeof all[project] === 'object') own = all[project];
  } catch {
    // Unreadable setting: the project has nothing of its own.
  }
  const settings = Object.fromEntries(PROJECT_FIELDS.map((name) => [name, typeof own[name] === 'string' ? own[name] : null]));
  const steps = own.pipeline?.steps;
  settings.pipeline = Array.isArray(steps) && steps.length > 0 ? { steps, max_returns: own.pipeline.max_returns ?? DEFAULT_MAX_RETURNS, questions: own.pipeline.questions ?? true, general_prompt: own.pipeline.general_prompt ?? '' } : null;
  return settings;
}

/** Applies a PATCH body to a project's own settings (null = as shared) and stores the result. */
function saveProjectSettings(db, project, body) {
  const next = loadProjectSettings(db, project);
  const limits = { base_branch: [200, /^[\w./-]*$/], read_files: [1000], aider_args: [2000] };
  for (const name of PROJECT_FIELDS) {
    if (body[name] === undefined) continue;
    if (name === 'delivery' && body.delivery !== null && !DELIVERIES.includes(body.delivery)) throw new HttpError(422, 'delivery must be "merge", "pr" or null (as in the shared settings)');
    next[name] = body[name] === null ? null : name === 'delivery' ? body.delivery : singleLine(body[name], name, ...limits[name]);
  }
  if (body.pipeline !== undefined) {
    const pipeline = body.pipeline;
    if (pipeline !== null && (typeof pipeline !== 'object' || Array.isArray(pipeline))) throw new HttpError(422, 'pipeline must be an object with steps and max_returns, or null to use the shared pipeline');
    next.pipeline = pipeline === null ? null : { steps: validatePipeline(pipeline.steps), max_returns: validateMaxReturns(pipeline.max_returns), questions: validateQuestions(pipeline.questions), general_prompt: validateGeneralPrompt(pipeline.general_prompt) };
  }
  let all = {};
  try {
    all = JSON.parse(db.getSetting('project_config') || '{}') ?? {};
  } catch {
    // Start again from nothing.
  }
  const kept = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== null));
  if (Object.keys(kept).length > 0) all[project] = kept;
  else delete all[project];
  db.setSetting('project_config', JSON.stringify(all));
  return loadProjectSettings(db, project);
}

/**
 * The pipeline in force for the tickets of `project`: the project's own if
 * it has one, else the shared one the human saved, else the default.
 */
export function loadPipeline(db, project = '') {
  const own = project ? loadProjectSettings(db, project).pipeline : null;
  if (own) return { ...own, is_default: false };
  try {
    const stored = JSON.parse(db.getSetting('harness_pipeline') || 'null');
    // Version 1.6 stored just the list of steps.
    const steps = Array.isArray(stored) ? stored : stored?.steps;
    if (Array.isArray(steps) && steps.length > 0) {
      return { steps, max_returns: stored.max_returns ?? DEFAULT_MAX_RETURNS, questions: stored.questions ?? true, general_prompt: stored.general_prompt ?? '', is_default: false };
    }
  } catch {
    // Unreadable setting: fall back to the default.
  }
  return { steps: DEFAULT_PIPELINE, max_returns: DEFAULT_MAX_RETURNS, questions: true, general_prompt: '', is_default: true };
}

/**
 * Sums up harness runs per pipeline step: how often the step ran, for how
 * many tickets, how long, and how its runs ended. This is what shows which
 * steps earn their time. Steps are identified by name and kind as they were
 * when the run started; those of `steps` (the current pipeline) come first,
 * in pipeline order.
 */
export function runStats(runs, steps = []) {
  const byStep = new Map();
  const byModel = new Map();
  const total = { tokens_sent: 0, tokens_received: 0, cost_usd: 0 };
  const tickets = new Set();
  let seconds = 0;
  for (const run of runs) {
    const key = `${run.step_kind}\n${run.step_name}`;
    if (!byStep.has(key)) {
      byStep.set(key, { step_name: run.step_name, step_kind: run.step_kind, runs: 0, tickets: new Set(), seconds: 0, longest_seconds: 0, done: 0, sent_back: 0, question: 0, failed: 0, other: 0, tokens_sent: 0, tokens_received: 0, cost_usd: 0 });
    }
    const entry = byStep.get(key);
    // What the runs used is summed up three ways: per step, per model, and in all.
    if (run.model || run.tool) {
      const name = `${run.tool}\n${run.model}`;
      if (!byModel.has(name)) byModel.set(name, { model: run.model, tool: run.tool, runs: 0, seconds: 0, tokens_sent: 0, tokens_received: 0, cost_usd: 0 });
      byModel.get(name).runs += 1;
      byModel.get(name).seconds += run.seconds ?? 0;
    }
    for (const sum of [entry, total, byModel.get(`${run.tool}\n${run.model}`)].filter(Boolean)) {
      sum.tokens_sent += run.tokens_sent ?? 0;
      sum.tokens_received += run.tokens_received ?? 0;
      sum.cost_usd += run.cost_usd ?? 0;
    }
    entry.runs += 1;
    entry.tickets.add(run.item_id);
    entry.seconds += run.seconds ?? 0;
    entry.longest_seconds = Math.max(entry.longest_seconds, run.seconds ?? 0);
    entry[['done', 'sent_back', 'question', 'failed'].includes(run.outcome) ? run.outcome : 'other'] += 1;
    tickets.add(run.item_id);
    seconds += run.seconds ?? 0;
  }
  const place = (entry) => {
    const index = steps.findIndex((step) => step.name === entry.step_name && step.kind === entry.step_kind);
    return index === -1 ? steps.length : index;
  };
  return {
    runs: runs.length,
    tickets: tickets.size,
    seconds,
    ...total,
    models: [...byModel.values()].sort((a, b) => b.cost_usd - a.cost_usd || b.tokens_sent + b.tokens_received - (a.tokens_sent + a.tokens_received) || a.model.localeCompare(b.model, 'en')),
    steps: [...byStep.values()]
      .sort((a, b) => place(a) - place(b) || a.step_name.localeCompare(b.step_name, 'en'))
      .map((entry) => ({ ...entry, tickets: entry.tickets.size, average_seconds: Math.round(entry.seconds / entry.runs) })),
  };
}

// ---------------------------------------------------------------------------
// Harness control
// ---------------------------------------------------------------------------

/** HTTP client for the launcher sidecar (launcher.js), which owns Docker access. */
export function launcherClient(baseUrl) {
  async function call(method, path, body) {
    const res = await fetch(baseUrl + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok && path.startsWith('/logs')) return res.text();
    const data = await res.json();
    if (!res.ok) {
      // 400: the launcher answered and refuses the request (bad repository, name or setting).
      // conflict: a merge was refused because the ticket's branch conflicts with the base branch.
      throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { refused: res.status === 400, conflict: data.conflict === true });
    }
    return data;
  }
  return {
    status: () => call('GET', '/status'),
    repos: () => call('GET', '/repos'),
    createRepo: (name) => call('POST', '/repos', { name }),
    mergeTicket: ({ repo, ticket, base }) => call('POST', '/merge', { repo, ticket, base }),
    pushTicket: ({ repo, ticket, base, token }) => call('POST', '/push', { repo, ticket, base, token }),
    diffTicket: ({ repo, ticket, base }) => call('POST', '/diff', { repo, ticket, base }),
    start: ({ agentToken, repo, env, slot = 0, cache = false }) => call('POST', '/start', { agent_token: agentToken, repo, env, slot, cache }),
    // slot: only that container; without it, all of them.
    stop: (slot = null) => call('POST', '/stop', slot === null ? undefined : { slot }),
    logs: (tail, slot = 0) => call('GET', `/logs?tail=${tail}&slot=${slot}`),
  };
}

// Both "http://host:port" and "http://host:port/v1" are accepted as the address of an LLM server.
function llmBase(url) {
  return url.replace(/\/+$/, '').replace(/\/v1$/, '');
}

/**
 * Asks an LLM server what it is and which models it offers. Understands
 * Ollama (GET /api/tags) and everything OpenAI-compatible (GET /v1/models):
 * llama.cpp's llama-server, LM Studio, vLLM and others. Never throws; an
 * unreachable or unrecognised server gives { ok: false, error }.
 */
export async function detectLlm(url) {
  const base = llmBase(url);
  async function request(path, body) {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(LLM_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  // Model names end up in an environment variable: keep only sane single-line strings.
  const sane = (name) => typeof name === 'string' && /^[^\0-\x1f]{1,300}$/.test(name);
  const names = (list, key) => (Array.isArray(list) ? list.map((entry) => entry?.[key]).filter(sane).slice(0, 100) : null);
  try {
    const models = names((await request('/api/tags')).models, 'name');
    if (models) {
      // Ollama says per model what it can do; ask for the first few.
      const sees = await Promise.all(
        models.slice(0, 8).map((model) =>
          request('/api/show', { model })
            .then((shown) => Array.isArray(shown.capabilities) && shown.capabilities.includes('vision'))
            .catch(() => false),
        ),
      );
      return { ok: true, kind: 'ollama', models, vision: models.filter((model, index) => sees[index]), error: null };
    }
  } catch {
    // Not Ollama; try the OpenAI-compatible route.
  }
  try {
    const list = (await request('/v1/models')).data;
    const models = names(list, 'id');
    if (!models) throw new Error('the answer is not a list of models');
    // Which models accept images. A server with several models says so per model ("architecture", as
    // llama.cpp's router and OpenRouter do); llama.cpp serving one model says so in /props.
    const described = list.filter((entry) => sane(entry?.id) && Array.isArray(entry.architecture?.input_modalities));
    let vision = described.filter((entry) => entry.architecture.input_modalities.includes('image')).map((entry) => entry.id);
    if (described.length === 0 && models.length > 0) {
      const props = await request('/props').catch(() => null);
      if (props?.modalities?.vision === true) vision = models;
    }
    return { ok: true, kind: 'openai', models, vision, error: null };
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'no answer in time' : (err.cause?.code ?? err.cause?.message ?? err.message);
    return { ok: false, kind: null, models: [], vision: [], error: reason };
  }
}

/**
 * What the harness needs in its environment about images attached to
 * tickets. `images` is the setting: 'off' never gives them to the model;
 * 'auto' gives them to a hosted model (Aider knows which of those can see)
 * and to a local model the server reports as able to see; 'on' gives them to
 * a local model regardless. HARNESS_VISION makes the harness tell Aider that
 * the model accepts images, which Aider cannot know of a local model.
 */
export function imageEnv(images, llm) {
  if (images === 'off') return {};
  if (!llm?.model) return { HARNESS_IMAGES: '1' };
  return images === 'on' || llm.vision ? { HARNESS_IMAGES: '1', HARNESS_VISION: '1' } : {};
}

/** What Aider needs in its environment to use a detected local LLM server. */
export function llmEnv(llm, address, variables = {}) {
  if (!llm?.model) return {};
  // A local server has its own sampling settings, chosen for the model it serves.
  // Aider would override them with temperature 0, which sends some reasoning
  // models into endless repetition; this tells the harness to leave them alone.
  const sampling = { HARNESS_SERVER_SAMPLING: '1' };
  // HARNESS_MODEL_PREFIX: what Aider needs in front of a model name of this server, for a pipeline step that names its own model.
  if (llm.kind === 'ollama') return { OLLAMA_API_BASE: llmBase(address), AIDER_MODEL: `ollama_chat/${llm.model}`, HARNESS_MODEL_PREFIX: 'ollama_chat/', ...sampling };
  // OpenAI-compatible servers usually ignore the key, but Aider insists on one being set.
  return { OPENAI_API_BASE: `${llmBase(address)}/v1`, OPENAI_API_KEY: variables.OPENAI_API_KEY ?? 'local', AIDER_MODEL: `openai/${llm.model}`, HARNESS_MODEL_PREFIX: 'openai/', ...sampling };
}

// The harness settings the human edits in the board. Stored as JSON in the
// settings table under `harness_config`.
const HARNESS_DEFAULTS = {
  repo: '', // name of a repository in the launcher's projects folder
  llm_url: '', // address of a local LLM server; when set, its model is used and `model` is ignored
  llm_model: '', // a model of that server; empty = the first one it reports
  model: '',
  tool: 'aider', // the coding tool for pipeline steps that name none: aider, claude or custom (see TOOLS)
  base_branch: '',
  read_files: 'docs/CONVENTIONS.md',
  aider_args: '',
  timeout_minutes: 60,
  max_parallel: 1, // how many tickets the harness works on at the same time, each in a container of its own
  // Budgets; 0 means no limit. Per ticket: what one ticket may use from the moment it is taken until it is
  // handed over. Per day: what all harness runs together may use within any 24 hours.
  budget_ticket_usd: 0,
  budget_ticket_tokens: 0,
  budget_day_usd: 0,
  budget_day_tokens: 0,
  // How finished work is delivered. merge: moving a ticket to Done merges its branch in the local repository.
  // pr: when a ticket is submitted for review its branch is pushed to GitHub and a pull request is opened.
  delivery: 'merge',
  github_token: '', // a GitHub token that may push and open pull requests; a credential, never returned
  pr_ci_reject: false, // whether a pull request whose checks fail sends its ticket back to the agent by itself
  dep_cache: false, // whether harness containers get their project's download cache (a Docker volume per project)
  // Long tickets. history_chars: when the conversation on a ticket is longer than this, its older part is given to
  // the model as a summary (0: never). diff_chars: how much of a ticket's diff a report step reads at once.
  // diff_parts: a longer diff is read in up to this many parts of that size (0: it is cut off instead).
  history_chars: 30000,
  diff_chars: 20000,
  diff_parts: 8,
  require_ready: false, // whether the harness leaves To Do tickets alone that say too little (see readyProblems)
  retry_limit: 2, // how often a step is tried again by itself after a passing failure of the model provider
  notify_url: '', // where a message is POSTed when something needs the human; a credential, never returned
  notify_events: NOTIFY_EVENTS, // which events are worth a message
  merge_on_done: true, // moving a ticket to Done merges its branch into the base branch
  images: 'auto', // whether images attached to tickets are given to the model: auto, on or off (see imageEnv)
  variables: {}, // provider keys and endpoints, and any other AIDER_* option
};
const VARIABLE_NAME = /^(?:(?:AIDER|ANTHROPIC|CLAUDE_CODE)_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_API_(?:KEY|BASE|VERSION))$/;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/;
const MAX_VARIABLES = 30;

function singleLine(value, name, max, pattern) {
  if (typeof value !== 'string' || value.length > max || /[\0\r\n]/.test(value)) throw new HttpError(422, `${name} must be a single line of at most ${max} characters`);
  const text = value.trim();
  if (pattern && !pattern.test(text)) throw new HttpError(422, `${name} contains characters that are not allowed`);
  return text;
}

/** Applies a PATCH body to the stored harness settings and returns the new settings. */
export function mergeHarnessConfig(current, body, { repos, slots = 1 }) {
  const next = { ...current, variables: { ...current.variables } };
  if (body.repo !== undefined) {
    if (body.repo !== '' && !repos.includes(body.repo)) {
      throw new HttpError(422, 'repo must be the name of a project: one of the git repositories in the projects folder (or empty)');
    }
    next.repo = body.repo;
  }
  if (body.llm_url !== undefined) {
    const address = singleLine(body.llm_url, 'llm_url', 500);
    const parsed = address ? URL.parse(address) : null;
    if (address && (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)) {
      throw new HttpError(422, 'llm_url must be an http or https address without user name or password, for example http://localhost:8080');
    }
    next.llm_url = address;
  }
  if (body.llm_model !== undefined) next.llm_model = singleLine(body.llm_model, 'llm_model', 300);
  if (body.model !== undefined) next.model = singleLine(body.model, 'model', 200, MODEL_NAME);
  if (body.tool !== undefined) {
    if (!TOOLS.includes(body.tool)) throw new HttpError(422, `tool must be one of: ${TOOLS.join(', ')}`);
    next.tool = body.tool;
  }
  if (body.base_branch !== undefined) next.base_branch = singleLine(body.base_branch, 'base_branch', 200, /^[\w./-]*$/);
  if (body.read_files !== undefined) next.read_files = singleLine(body.read_files, 'read_files', 1000);
  if (body.aider_args !== undefined) next.aider_args = singleLine(body.aider_args, 'aider_args', 2000);
  if (body.timeout_minutes !== undefined) {
    if (!Number.isInteger(body.timeout_minutes) || body.timeout_minutes < 1 || body.timeout_minutes > 1440) {
      throw new HttpError(422, 'timeout_minutes must be a whole number between 1 and 1440');
    }
    next.timeout_minutes = body.timeout_minutes;
  }
  if (body.max_parallel !== undefined) {
    // `slots` is how many harness containers the launcher runs at most (HARNESS_MAX_PARALLEL on the host).
    if (!Number.isInteger(body.max_parallel) || body.max_parallel < 1 || body.max_parallel > slots) {
      throw new HttpError(422, `max_parallel must be a whole number from 1 to ${slots}: this installation runs at most ${slots} harness container${slots === 1 ? '' : 's'} at a time (HARNESS_MAX_PARALLEL in .env)`);
    }
    next.max_parallel = body.max_parallel;
  }
  if (body.delivery !== undefined) {
    if (!DELIVERIES.includes(body.delivery)) throw new HttpError(422, 'delivery must be "merge" (merge the branch locally) or "pr" (open a pull request on GitHub)');
    next.delivery = body.delivery;
  }
  if (body.github_token !== undefined) {
    const value = body.github_token === null ? '' : singleLine(body.github_token, 'github_token', 512);
    if (value && !/^[\x21-\x7e]+$/.test(value)) throw new HttpError(422, 'github_token contains characters a token cannot have');
    next.github_token = value;
  }
  if (body.pr_ci_reject !== undefined) {
    if (typeof body.pr_ci_reject !== 'boolean') throw new HttpError(422, 'pr_ci_reject must be true or false');
    next.pr_ci_reject = body.pr_ci_reject;
  }
  if (body.dep_cache !== undefined) {
    if (typeof body.dep_cache !== 'boolean') throw new HttpError(422, 'dep_cache must be true or false');
    next.dep_cache = body.dep_cache;
  }
  if (body.history_chars !== undefined) {
    const ok = Number.isInteger(body.history_chars) && (body.history_chars === 0 || (body.history_chars >= MIN_PROMPT_CHARS && body.history_chars <= MAX_PROMPT_CHARS));
    if (!ok) throw new HttpError(422, `history_chars must be 0 (never summarise) or a whole number of characters from ${MIN_PROMPT_CHARS} to ${MAX_PROMPT_CHARS}`);
    next.history_chars = body.history_chars;
  }
  if (body.diff_chars !== undefined) {
    if (!Number.isInteger(body.diff_chars) || body.diff_chars < MIN_PROMPT_CHARS || body.diff_chars > MAX_PROMPT_CHARS) throw new HttpError(422, `diff_chars must be a whole number of characters from ${MIN_PROMPT_CHARS} to ${MAX_PROMPT_CHARS}`);
    next.diff_chars = body.diff_chars;
  }
  if (body.diff_parts !== undefined) {
    if (!Number.isInteger(body.diff_parts) || body.diff_parts < 0 || body.diff_parts > MAX_DIFF_PARTS) throw new HttpError(422, `diff_parts must be a whole number from 0 (cut a long diff off) to ${MAX_DIFF_PARTS}`);
    next.diff_parts = body.diff_parts;
  }
  if (body.require_ready !== undefined) {
    if (typeof body.require_ready !== 'boolean') throw new HttpError(422, 'require_ready must be true or false');
    next.require_ready = body.require_ready;
  }
  if (body.retry_limit !== undefined) {
    if (!Number.isInteger(body.retry_limit) || body.retry_limit < 0 || body.retry_limit > MAX_RETRY_LIMIT) throw new HttpError(422, `retry_limit must be a whole number from 0 (never try again by itself) to ${MAX_RETRY_LIMIT}`);
    next.retry_limit = body.retry_limit;
  }
  if (body.notify_url !== undefined) {
    const address = body.notify_url === null ? '' : singleLine(body.notify_url, 'notify_url', 2000);
    const parsed = address ? URL.parse(address) : null;
    if (address && (!parsed || !['http:', 'https:'].includes(parsed.protocol))) throw new HttpError(422, 'notify_url must be an http or https address (or empty, for no notifications)');
    next.notify_url = address;
  }
  if (body.notify_events !== undefined) {
    if (!Array.isArray(body.notify_events) || body.notify_events.some((event) => !NOTIFY_EVENTS.includes(event))) throw new HttpError(422, `notify_events must be a list of: ${NOTIFY_EVENTS.join(', ')}`);
    next.notify_events = NOTIFY_EVENTS.filter((event) => body.notify_events.includes(event));
  }
  for (const name of ['budget_ticket_usd', 'budget_day_usd']) {
    if (body[name] === undefined) continue;
    if (typeof body[name] !== 'number' || !Number.isFinite(body[name]) || body[name] < 0 || body[name] > MAX_BUDGET_USD) throw new HttpError(422, `${name} must be an amount in US dollars from 0 (no limit) to ${MAX_BUDGET_USD}`);
    next[name] = body[name];
  }
  for (const name of ['budget_ticket_tokens', 'budget_day_tokens']) {
    if (body[name] === undefined) continue;
    if (!Number.isInteger(body[name]) || body[name] < 0 || body[name] > MAX_TOKENS) throw new HttpError(422, `${name} must be a whole number of tokens, 0 for no limit`);
    next[name] = body[name];
  }
  if (body.merge_on_done !== undefined) {
    if (typeof body.merge_on_done !== 'boolean') throw new HttpError(422, 'merge_on_done must be true or false');
    next.merge_on_done = body.merge_on_done;
  }
  if (body.images !== undefined) {
    if (!['auto', 'on', 'off'].includes(body.images)) throw new HttpError(422, 'images must be "auto", "on" or "off"');
    next.images = body.images;
  }
  if (body.variables !== undefined) {
    if (!body.variables || typeof body.variables !== 'object' || Array.isArray(body.variables)) {
      throw new HttpError(422, 'variables must be an object of NAME: value (null removes a variable)');
    }
    for (const [name, value] of Object.entries(body.variables)) {
      if (!VARIABLE_NAME.test(name)) {
        throw new HttpError(422, `${name.slice(0, 80)} is not an allowed variable name. Allowed: AIDER_..., ANTHROPIC_..., CLAUDE_CODE_... and names ending in _API_KEY, _API_BASE or _API_VERSION`);
      }
      if (value === null) delete next.variables[name];
      else if (typeof value !== 'string' || value === '') throw new HttpError(422, `${name} needs a value (or null to remove it)`);
      else next.variables[name] = singleLine(value, name, 10_000);
    }
    if (Object.keys(next.variables).length > MAX_VARIABLES) throw new HttpError(422, `at most ${MAX_VARIABLES} variables`);
  }
  return next;
}

const usd = (amount) => `$${amount.toFixed(2)}`;
const tokenCount = (tokens) => `${tokens >= 1000 ? `${Math.round(tokens / 1000).toLocaleString('en')}k` : tokens} tokens`;

/**
 * Whether `spent` ({ tokens_sent, tokens_received, cost_usd }) has reached a
 * budget: "what was spent of what is allowed", in words, or null. A limit of
 * 0 is no limit. Money is checked first; tokens count what was sent and
 * received together.
 */
export function overBudget(spent, usdLimit, tokenLimit) {
  const tokens = spent.tokens_sent + spent.tokens_received;
  if (usdLimit > 0 && spent.cost_usd >= usdLimit) return `${usd(spent.cost_usd)} of ${usd(usdLimit)}`;
  if (tokenLimit > 0 && tokens >= tokenLimit) return `${tokenCount(tokens)} of ${tokenCount(tokenLimit)}`;
  return null;
}

/**
 * A small client for the GitHub REST API. `call(method, path, body)` answers
 * with the parsed JSON, or throws an Error that carries GitHub's own message
 * and the HTTP status.
 */
export function githubClient({ api = 'https://api.github.com', token }) {
  async function call(method, path, body) {
    const res = await fetch(api.replace(/\/+$/, '') + path, {
      method,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'BotTheBuilder', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = Array.isArray(data?.errors) && data.errors[0]?.message ? ` (${data.errors[0].message})` : '';
      throw Object.assign(new Error(`GitHub answered ${res.status}: ${data?.message ?? 'no message'}${detail}`), { status: res.status });
    }
    return data;
  }
  return { call };
}

/** The description of the pull request that publishes an item's work. */
function pullBody(item) {
  return [
    item.description.trim(),
    item.acceptance_criteria.trim() ? `**Acceptance criteria**\n\n${item.acceptance_criteria.trim()}` : '',
    item.github_issue ? `Closes #${item.github_issue}` : '',
    `_Opened by BotTheBuilder for ticket #${item.id}._`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Sends one notification: a JSON POST to the address the human gave. Throws if it is not accepted in time. */
export async function postNotification(url, payload) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** The environment the stored settings add to the harness container. */
export function harnessEnv(config) {
  return {
    ...config.variables,
    ...(config.model ? { AIDER_MODEL: config.model } : {}),
    ...(config.tool && config.tool !== 'aider' ? { HARNESS_TOOL: config.tool } : {}),
    ...(config.base_branch ? { HARNESS_BASE_BRANCH: config.base_branch } : {}),
    ...(config.read_files ? { HARNESS_READ: config.read_files } : {}),
    ...(config.aider_args ? { HARNESS_AIDER_ARGS: config.aider_args } : {}),
    HARNESS_TIMEOUT_MINUTES: String(config.timeout_minutes),
    HARNESS_HISTORY_CHARS: String(config.history_chars),
    HARNESS_DIFF_CHARS: String(config.diff_chars),
    HARNESS_DIFF_PARTS: String(config.diff_parts),
  };
}

/**
 * Supervises the Aider harness containers through the launcher. `tick()`
 * refreshes their state and, with auto-start on, starts one for every ticket
 * there is room for: the next pipeline step of a ticket that is under way, or
 * a ticket from To Do. A harness container does one pipeline step of one
 * ticket and exits, so working through To Do is this loop starting a fresh
 * container per step. By default one ticket is worked on at a time; the
 * setting `max_parallel` allows several, each in a container of its own (a
 * "slot" of the launcher). It also keeps the harness settings the human edits
 * in the board and hands them to the launcher at each start. Without a
 * launcher (`launcher` is undefined) the feature is off and the actions
 * answer 409.
 */
export function createHarnessControl({ db, token, launcher, now = Date.now, detect = detectLlm, localhostAlias = '', defaultLlmUrl = '', notifier = postNotification, githubApi = 'https://api.github.com' }) {
  let last = { state: 'unknown' }; // the launcher's answer; until the first tick has asked, nothing is known
  const lastStart = new Map(); // slot -> when a harness was last started in it
  let refusal = null; // why the launcher refused the last start; cleared by new settings or a manual start
  let llm = null; // the local LLM server as last detected, or null if none is configured
  let llmCheckedAt = -Infinity;

  // "localhost" in an address the human typed means this computer. Inside a
  // container that is a different name (host.docker.internal with Docker).
  const fromContainer = (url) => (localhostAlias ? url.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?=[:/]|$)/i, `$1${localhostAlias}`) : url);

  const launched = new Map(); // "ticket id:step" -> { key, slot }: what the last automatic start for it was meant to work on (see workKey)
  let stalled = null; // set when a harness run ended cleanly but nothing moved forward
  const acknowledged = new Map(); // slot -> the failed run in it that needs no attention any more: its ticket was set aside, or the human pressed Start
  let breakerSeen = 0; // the newest failed run the human has answered by pressing Start (see breaker)
  let notifyError = null; // why the last notification could not be sent
  let saidStopped = false; // whether the human has been told that the harness is held
  let primed = false; // whether the containers left over from before this process started have been looked at
  let folders = null; // the names of the project folders the launcher lists, as last heard; null while nothing is known

  // --- One thing at a time ----------------------------------------------------

  // A tick, a Start and a Stop all ask the launcher, record the runs that ended and start containers, and wait
  // for the launcher (and for GitHub) in between. Two of them under way at once would both see the same ended
  // run and both settle it (a retry counted twice, a comment posted twice), and would overwrite each other's
  // picture of the containers. So each waits until the one before it is through.
  let turn = Promise.resolve(); // settles when everything that was asked for so far is done
  let inFlight = 0; // how many pieces of work are under way or waiting for their turn
  function inTurn(work) {
    inFlight += 1;
    const done = turn.then(work).finally(() => {
      inFlight -= 1;
    });
    turn = done.catch(() => {}); // an error is for whoever asked; the next in line runs all the same
    return done;
  }

  // --- The harness containers ("slots") ---------------------------------------

  const reachable = () => !['unknown', 'unreachable'].includes(last.state);
  // Every slot the launcher has. A launcher that knows only one container reports no list: it is the one slot.
  const slots = () => (!reachable() ? [] : Array.isArray(last.slots) ? last.slots : [{ ...last, slot: 0 }]);
  const active = (slot) => slot.state === 'running' || slot.state === 'starting';
  const failed = (slot) => slot.state === 'exited' && slot.exit_code !== 0;
  const signature = (slot) => `${slot.started_at ?? ''}|${slot.finished_at ?? ''}|${slot.exit_code}`;
  // A harness that stopped with an error, or that the human stopped, keeps
  // everything stopped until the human presses Start. This keeps a failing
  // ticket from being retried (and paid for) in a loop.
  const holding = (slot) => failed(slot) && acknowledged.get(slot.slot) !== signature(slot);
  /**
   * A failure is normally one ticket's problem: the ticket is set aside and
   * the others go on. But when run after run fails, on whatever ticket,
   * something else is wrong (the model, a key, the setup), and going on would
   * only spend more on it. The last few runs having all failed for good holds
   * everything until the human presses Start. Failures that may pass are not
   * counted; they have their own way of waiting.
   */
  function breaker() {
    const recent = db.lastEndedRuns(BREAKER_RUNS);
    const tripped = recent.length === BREAKER_RUNS && recent[0].id > breakerSeen && recent.every((run) => run.outcome === 'failed' && run.exit_code !== TRANSIENT_EXIT);
    return tripped ? `The last ${BREAKER_RUNS} harness runs all failed, so nothing more is started. Look at the tickets that are on hold and at the settings (model, API key), then press Start.` : null;
  }
  const held = () => slots().some(holding) || breaker() !== null;
  // How many tickets may be worked on at the same time: the setting, within what the launcher can run.
  const maxParallel = () => Math.max(1, Math.min(loadConfig().max_parallel, last.max_slots ?? (slots().length || 1)));
  // The slot the outside world is told about when it asks for "the" harness:
  // one that is at work, else one that needs attention, else the one that finished last.
  function focus() {
    const all = slots();
    const ended = all.filter((slot) => slot.state === 'exited').sort((a, b) => String(b.finished_at ?? '').localeCompare(String(a.finished_at ?? '')));
    return all.find((slot) => slot.state === 'running') ?? all.find((slot) => slot.state === 'starting') ?? all.find(holding) ?? ended[0] ?? all[0];
  }

  // --- The work ---------------------------------------------------------------

  const autoStart = () => db.getSetting('harness_auto_start') !== '0';
  // A ticket that waits for another ticket to be Done is not taken. Nor, if the human wants it so, is one that
  // says too little to be done well.
  const thin = (item) => loadConfig().require_ready && readyProblems(item).length > 0;
  const ready = (item) => item.blockers_open.length === 0 && !thin(item);
  // How many To Do tickets could be taken now.
  const waiting = () => db.listItems({ status: 'To Do' }).filter((item) => ready(item) && runnable(item)).length;
  // The tickets the harness is in the middle of: In Progress and claimed by the
  // harness's agent name. Between two pipeline steps no container runs, and
  // this is what tells the supervisor that there is still work to continue.
  // A ticket that waits for the human's answer to a question is set aside until the answer is there.
  // The same goes for a ticket on hold, until the human resumes it.
  const workers = () => (last.agent ? db.listItems({ status: 'In Progress' }).filter((item) => item.claimed_by === last.agent && !item.question_at && !item.hold_reason) : []);
  // The tickets that are on hold, in all projects.
  const holds = () => db.listItems({ status: 'In Progress' }).filter((item) => item.hold_reason).map((item) => ({ id: item.id, title: item.title, project: item.project, kind: item.hold_kind, reason: item.hold_reason }));
  // The tickets on which an agent is waiting for the human's answer.
  const questions = () => db.listItems({ status: 'In Progress' }).filter((item) => item.question_at).map((item) => ({ id: item.id, title: item.title, project: item.project }));
  // A ticket is worked on in its own project's folder, so that folder has to be there: among the repositories
  // the launcher lists. A ticket without a project can be worked on if a repository is pinned on the host for such
  // tickets. A ticket that has no folder is left out, and the others go on; without this check its start would be
  // refused by the launcher, which stops everything, and the same ticket would be tried again after every Start.
  // Nothing is ruled out while the launcher has not been heard, nor when it lists no folder at all: then the
  // projects folder itself is missing, which is not one ticket's trouble, and the launcher's refusal says so.
  const runnable = (item) => (item.project === '' ? !reachable() || Boolean(last.default_repo) : !folders || folders.length === 0 || folders.includes(item.project));
  // Why such a ticket is not worked on, in a sentence for the human.
  const noFolder = (item) => (item.project === '' ? 'It belongs to no project, so there is no folder to work on it in.' : `Its project "${item.project}" has no folder in the projects folder (any more).`);
  // The To Do tickets that would be taken if they had a folder, in all projects.
  const stranded = () => db.listItems({ status: 'To Do' }).filter((item) => ready(item) && !runnable(item));
  const strandedView = () => stranded().map((item) => ({ id: item.id, title: item.title, project: item.project, reason: `${noFolder(item)} ${item.project === '' ? 'Open it and choose its project.' : 'Put the folder back, or open the ticket and choose another project.'}` }));
  // The tickets a harness container is at work on right now (or is being started for).
  const busy = () => new Set([...db.openRuns().map((run) => run.item_id), ...slots().filter(active).map((slot) => slot.ticket).filter(Boolean)]);
  /**
   * The work that could be started now, across all projects, in the order it
   * should be: first the tickets the harness is in the middle of (their next
   * step), then the most urgent To Do tickets that have a folder, as many as
   * there is room for. Tickets a container is working on are left out.
   */
  function queue() {
    const taken = busy();
    const runs = db.openRuns();
    const underWay = workers();
    const todo = db.listItems({ status: 'To Do', byPriority: true }).filter((item) => ready(item) && runnable(item));
    // A To Do ticket whose container is starting has not been claimed yet, but its place is taken.
    const room = maxParallel() - underWay.length - todo.filter((item) => taken.has(item.id)).length;
    // Of a ticket under way: every step of the stage it is on that has not reported and has no container yet.
    // Steps that run side by side are so many pieces of work, each for a container of its own.
    const steps = underWay.flatMap((item) => {
      const mine = runs.filter((run) => run.item_id === item.id);
      const stage = stageSteps(item);
      // A container that is up for the ticket without a recorded run, or a run of a stage the ticket has left
      // that is still ending: the ticket is left alone until that is over.
      if ((taken.has(item.id) && mine.length === 0) || mine.some((run) => !stage.includes(run.step))) return [];
      return stage.filter((step) => item.stage_done[step] === undefined && !mine.some((run) => run.step === step)).map((step) => ({ item, step }));
    });
    return [...steps, ...todo.filter((item) => !taken.has(item.id)).slice(0, Math.max(0, room)).map((item) => ({ item, step: null }))];
  }
  /** The steps of the stage a ticket under way is on. Past the last step only the hand-over is left, which counts as one. */
  function stageSteps(item) {
    const { steps } = loadPipeline(db, item.project);
    const current = item.pipeline_step ?? 0;
    return stagesOf(steps)[stageOf(steps, current)]?.steps ?? [current];
  }
  // What a piece of work is called in `launched`. `step` is null for a ticket that has not been taken yet.
  const unit = (item, step) => `${item.id}:${step ?? ''}`;
  // Identifies a piece of work. If a harness run ends cleanly and this has not
  // changed, that run achieved nothing and must not be repeated blindly.
  // The newest comment is part of it, so that a ticket whose question the human has answered counts as new work.
  const workKey = (item, step = null) => (item.status === 'In Progress' ? `${item.id}:${step ?? item.pipeline_step ?? 0}:${item.pipeline_returns}:${db.lastCommentId(item.id)}` : `todo:${item.id}:${item.updated_at}`);
  // The slots a new container can be started in: nothing is running there, and what ran there has been recorded.
  function freeSlots({ manual = false } = {}) {
    const recording = new Set([...db.openRuns().map((run) => run.slot), ...db.runningPlans().map((plan) => plan.slot)]);
    return slots().filter((slot) => !active(slot) && !recording.has(slot.slot) && (manual || now() - (lastStart.get(slot.slot) ?? -Infinity) >= AUTO_START_GAP_MS));
  }
  /**
   * Which piece of work to start in which slot: the work at the front of the queue,
   * for as many containers as may still be started, each in a slot that is
   * free. An automatic start leaves a slot alone for a few seconds after the
   * last start in it.
   */
  function assignments({ manual = false } = {}) {
    const free = freeSlots({ manual });
    const capacity = Math.max(0, maxParallel() - slots().filter(active).length);
    return queue()
      .slice(0, Math.min(capacity, free.length))
      .map((work, index) => ({ ...work, slot: free[index].slot }));
  }

  function loadConfig() {
    try {
      const stored = JSON.parse(db.getSetting('harness_config') ?? '{}');
      return { ...HARNESS_DEFAULTS, llm_url: defaultLlmUrl, ...stored, variables: { ...stored.variables } };
    } catch {
      return { ...HARNESS_DEFAULTS, llm_url: defaultLlmUrl, variables: {} };
    }
  }

  /** The settings that apply to tickets of `project`: the shared ones, with what the project sets differently on top. */
  function configFor(project) {
    const config = loadConfig();
    const own = loadProjectSettings(db, project);
    for (const name of PROJECT_FIELDS) if (own[name] !== null) config[name] = own[name];
    return config;
  }
  /** The shared values of the settings a project can override, for the settings dialog. */
  function sharedProjectSettings() {
    const config = loadConfig();
    return Object.fromEntries(PROJECT_FIELDS.map((name) => [name, config[name]]));
  }

  /**
   * Detects the local LLM server from the settings: is it up, what kind is it,
   * which model will be used. The result is reused for a few seconds unless
   * `force` is set. `llm.problem` says why it cannot be used, if so.
   */
  async function checkLlm({ force = false } = {}) {
    const { llm_url: url, llm_model: wanted } = loadConfig();
    if (!url) {
      llm = null;
      return;
    }
    if (!force && llm?.url === url && llm.wanted === wanted && now() - llmCheckedAt < LLM_CHECK_MS) return;
    const found = await detect(fromContainer(url));
    llmCheckedAt = now();
    let problem = null;
    if (!found.ok) problem = `The local LLM server at ${url} does not answer (${found.error}). Start it, or change the address in Settings.`;
    else if (found.models.length === 0) problem = `The local LLM server at ${url} is running but offers no model.`;
    else if (wanted && !found.models.includes(wanted)) problem = `The local LLM server at ${url} does not offer the model "${wanted}". Choose another one in Settings.`;
    const model = problem ? null : wanted || found.models[0];
    // vision: whether the server says the chosen model accepts images.
    llm = { url, wanted, ok: found.ok, kind: found.kind, models: found.models, model, vision: Boolean(model) && (found.vision ?? []).includes(model), problem };
  }

  // The project the board shows and new tickets go to: a repository name, or '' for none.
  const currentProject = () => loadConfig().repo;
  // Tickets are waiting, but none of them has a folder to be worked on in.
  function homeless() {
    const left = stranded();
    if (left.length === 0 || waiting() > 0 || workers().length > 0) return null;
    if (left.every((item) => item.project === '')) return 'The tickets in To Do do not belong to a project, so there is no folder to work on them in. Open each one and choose its project.';
    const names = left.map((item) => `#${item.id} (${item.project === '' ? 'no project' : `project "${item.project}"`})`).join(', ');
    return `The tickets in To Do cannot be worked on, because there is no folder for them in the projects folder (any more): ${names}. Put the folder back, or open each ticket and choose its project.`;
  }
  // What keeps a free harness from being started: a start the launcher refused,
  // a run that got nowhere, tickets without a project, or a local LLM server
  // that cannot be used right now.
  const missing = () => refusal ?? stalled ?? homeless() ?? llm?.problem ?? null;
  /**
   * The step of a ticket failed because the model provider had trouble, and
   * the time to try again has not come. Provider trouble is everybody's, so
   * nothing is started meanwhile, for any ticket.
   */
  function cooling() {
    const until = db.listItems({ status: 'In Progress' }).map((item) => item.retry_at).filter((at) => at && Date.parse(at) > now()).sort().at(-1);
    return until ? `The model provider had trouble, so the harness is waiting before it tries again, until ${until.slice(11, 16)} UTC. Press Start to try at once.` : null;
  }
  // What makes the harness wait although nothing is wrong with the setup. Both pass by themselves.
  const pause = () => dayBudget() ?? cooling();

  /** Why nothing more may be started today, if the budget for 24 hours is used up; else null. */
  function dayBudget() {
    const config = loadConfig();
    if (!(config.budget_day_usd > 0) && !(config.budget_day_tokens > 0)) return null;
    const over = overBudget(db.spendSince(new Date(now() - DAY_MS).toISOString()), config.budget_day_usd, config.budget_day_tokens);
    return over ? `The budget for 24 hours is used up: the harness runs of the last 24 hours used ${over}. Work goes on by itself as those runs get older than 24 hours; to go on now, raise the budget in Settings.` : null;
  }

  /**
   * After a run of an item has ended: if the item has used up its budget, it
   * is put on hold. The budget is for the work since the item was taken, and
   * every Resume by the human allows the same amount once more.
   */
  function checkTicketBudget(itemId) {
    const item = db.getItem(itemId);
    if (!item || item.status !== 'In Progress' || item.hold_reason) return;
    const config = loadConfig();
    const times = 1 + item.budget_grants;
    const over = overBudget(db.itemSpend(itemId).round, config.budget_ticket_usd * times, config.budget_ticket_tokens * times);
    if (!over) return;
    const held = db.holdItem(itemId, 'budget', `Its budget is used up: ${over}.`, {
      comment: `**On hold: the budget of this ticket is used up** (${over} since it was taken).\n\nThe harness has set the ticket aside and goes on with other tickets. Press **Resume** in the ticket to let it have the same budget once more, or move the ticket yourself. The budget per ticket is set in the harness settings.`,
    });
    if (held) notify('hold', item, `Ticket #${item.id} is on hold. Its budget is used up: ${over}.`);
  }

  /**
   * Tells the human, through the address in the settings, that something
   * needs them. `event` is one of NOTIFY_EVENTS. Never throws and is not
   * waited for: a notification that cannot be sent must not hold up work.
   */
  function notify(event, item, message) {
    const config = loadConfig();
    if (!config.notify_url || !config.notify_events.includes(event)) return Promise.resolve(false);
    const ticket = item ? { id: item.id, title: item.title, project: item.project } : null;
    // `text` is what chat services read from such a message; the other fields are for anything that wants to tell events apart.
    const payload = { event, title: 'BotTheBuilder', message, text: `BotTheBuilder: ${message}`, ticket };
    return Promise.resolve()
      .then(() => notifier(config.notify_url, payload))
      .then(() => {
        notifyError = null;
        return true;
      })
      .catch((err) => {
        notifyError = `The last notification could not be sent: ${err.cause?.code ?? err.message}`;
        return false;
      });
  }

  /** Sends a notification now, whatever events are switched on, and says whether it arrived. */
  async function testNotification() {
    const config = loadConfig();
    if (!config.notify_url) throw new HttpError(409, 'No notification address is set. Enter one in the settings and save first.');
    try {
      await notifier(config.notify_url, { event: 'test', title: 'BotTheBuilder', message: 'This is a test. Notifications from your board arrive here.', text: 'BotTheBuilder: This is a test. Notifications from your board arrive here.', ticket: null });
      notifyError = null;
    } catch (err) {
      throw new HttpError(502, `The notification could not be sent: ${err.cause?.code ?? err.message}`);
    }
    return { sent: true };
  }

  /**
   * After a run has ended and been recorded: decides what its failure means.
   * A failure that may pass (the model provider had trouble) is tried again
   * after a pause, a limited number of times. Any other failure of a ticket
   * the harness holds, and a run that ended cleanly without moving its ticket
   * on, sets that ticket aside (on hold) so that the others can go on. What
   * cannot be pinned on a ticket (a configuration problem, a stop by the
   * human, a container that did not come up) holds everything, as `held`.
   */
  function settle(run, slot, outcome) {
    const item = db.getItem(run.item_id);
    const mine = item && item.status === 'In Progress' && item.claimed_by === last.agent && !item.hold_reason;
    // A harness that could not reach the board gives up, after minutes of trying, in the way that says "this may
    // pass". If it had not taken its ticket yet, there is nothing to retry or to put on hold: the ticket is still
    // in To Do and is started like any other, and the container that gave up needs nobody's attention. (Its own
    // minutes of waiting are the pause between two tries.)
    if (!mine && item?.status === 'To Do' && slot?.state === 'exited' && slot.exit_code === TRANSIENT_EXIT) {
      acknowledged.set(slot.slot, signature(slot));
      // Starting it once more is not "the same work again without progress": the first try never reached the board.
      forget(item.id);
      return;
    }
    if (!mine || slot?.state !== 'exited' || slot.exit_code === CONFIG_EXIT) return;
    const { steps } = loadPipeline(db, item.project);
    const step = `step ${run.step + 1}${steps[run.step] ? ` (${steps[run.step].name})` : ''}`;
    let done = false;
    if (outcome === 'failed' && slot.exit_code === TRANSIENT_EXIT && item.retries < loadConfig().retry_limit) {
      done = db.scheduleRetry(item.id, new Date(now() + RETRY_DELAYS_MS[Math.min(item.retries, RETRY_DELAYS_MS.length - 1)]).toISOString());
    } else if (outcome === 'failed' || outcome === 'no_progress') {
      let reason = `Its ${step} failed. The last comment on the ticket says why.`;
      if (outcome === 'no_progress') reason = `The harness run for its ${step} ended without making progress. The log of that run may say why.`;
      else if (slot.exit_code === TRANSIENT_EXIT) reason = `Its ${step} was tried ${item.retries + 1} times and kept failing for a reason that usually passes: the model provider had trouble, or the board did not answer. The log of the last run says which.`;
      done = db.holdItem(item.id, outcome === 'failed' ? 'failed' : 'stalled', reason);
      if (done) notify('hold', item, `Ticket #${item.id} is on hold. ${reason}`);
    }
    // The run is dealt with: its container needs nobody's attention, and its slot can be used again.
    if (done && failed(slot)) acknowledged.set(slot.slot, signature(slot));
  }

  /** The budgets and what has been used of the daily one, for display. */
  function budgetView() {
    const config = loadConfig();
    const { runs, ...spent } = db.spendSince(new Date(now() - DAY_MS).toISOString());
    return { ticket_usd: config.budget_ticket_usd, ticket_tokens: config.budget_ticket_tokens, day_usd: config.budget_day_usd, day_tokens: config.budget_day_tokens, day_spent: spent };
  }

  /** A ticket the harness is in the middle of, with its pipeline step, for display. */
  function workerView(item) {
    const { steps } = loadPipeline(db, item.project);
    const step = item.pipeline_step ?? 0;
    const run = db.openRuns().find((entry) => entry.item_id === item.id);
    // slot: the harness container that is at work on it right now, or null between two steps.
    // beside: the steps that run side by side with it, when the ticket is on several at once; reported: those of them that are done.
    const stage = stageSteps(item);
    return { id: item.id, title: item.title, project: item.project, step, steps: steps.length, step_name: steps[step]?.name ?? null, returns: item.pipeline_returns, slot: run ? run.slot : null, ...(stage.length > 1 ? { beside: stage, reported: stage.filter((index) => item.stage_done[index] !== undefined) } : {}) };
  }
  // The steps of the project the board shows, which is whose cards carry the step badge.
  const pipelineView = () => loadPipeline(db, currentProject()).steps.map((step) => ({ name: step.name, kind: step.kind, ...(step.parallel ? { parallel: true } : {}) }));
  // The local LLM as the outside world may see it.
  const llmView = () => (llm ? { url: llm.url, ok: llm.ok, kind: llm.kind, model: llm.model, models: llm.models, vision: llm.vision, error: llm.problem } : null);

  function view() {
    if (!launcher) return { configured: false, state: 'not_configured', auto_start: autoStart(), held: false, todo: waiting(), pipeline: pipelineView(), questions: questions(), holds: holds(), no_folder: [] };
    // What is said about "the" harness is said about one of its containers; the launcher's list is not passed on.
    const { slots: all, max_slots: maxSlots, ...shared } = last;
    const { slot: shown, ticket, ...state } = focus() ?? {};
    const idle = reachable() && !slots().some(active) && !held();
    const blocked = idle ? missing() : null;
    // Waiting for something that passes by itself: the daily budget, or the pause before a retry.
    const paused = idle && !blocked ? pause() : null;
    const working = workers().map(workerView);
    return {
      configured: true,
      auto_start: autoStart(),
      held: held(),
      todo: waiting(),
      ...shared,
      ...state,
      ...(blocked ? { state: 'needs_config', detail: blocked } : {}),
      ...(paused ? { state: 'waiting', detail: paused } : {}),
      // Why everything is held, when it is not one container's failure: run after run has failed.
      held_reason: breaker(),
      project: currentProject(),
      llm: llmView(),
      max_parallel: loadConfig().max_parallel,
      // The ticket the harness is on. With several at a time: the one a container is running for, and all of them under `workers`.
      working: working.find((entry) => entry.slot !== null) ?? working[0] ?? null,
      workers: working,
      pipeline: pipelineView(),
      questions: questions(),
      holds: holds(),
      // The To Do tickets the harness leaves alone because they say too little (only with the setting require_ready).
      unready: db
        .listItems({ status: 'To Do' })
        .filter(thin)
        .map((item) => ({ id: item.id, title: item.title, project: item.project })),
      // The To Do tickets the harness leaves alone because there is no folder to work on them in, each with the reason.
      no_folder: strandedView(),
      // The goals that are waiting to be, or are being, broken down into tickets.
      planning: db
        .listPlans()
        .filter((plan) => ['pending', 'running'].includes(plan.status))
        .map((plan) => ({ id: plan.id, project: plan.project, status: plan.status })),
      // The tickets that wait for the human's review, in all projects.
      reviews: db.listItems({ status: 'Review' }).map((item) => ({ id: item.id, title: item.title, project: item.project })),
      // The tickets whose step failed in a passing way and is tried again by itself, with when.
      retrying: db
        .listItems({ status: 'In Progress' })
        .filter((item) => item.retry_at && Date.parse(item.retry_at) > now() && !item.hold_reason)
        .map((item) => ({ id: item.id, title: item.title, project: item.project, retry_at: item.retry_at, retries: item.retries })),
      budget: budgetView(),
      notify_error: notifyError,
    };
  }

  function assertConfigured() {
    if (!launcher) throw new HttpError(409, 'The harness is not available: this server runs without a launcher (LAUNCHER_URL is not set). Start BotTheBuilder with docker compose to use it.');
  }

  async function refresh() {
    try {
      last = await launcher.status();
    } catch (err) {
      last = { state: 'unreachable', detail: `The harness launcher did not answer: ${err.message}` };
    }
    // A slot that no longer shows a failed run has nothing left to acknowledge.
    for (const slot of slots()) if (!failed(slot)) acknowledged.delete(slot.slot);
    if (reachable() && !primed) {
      primed = true;
      settled();
    }
  }

  /** Asks the launcher which project folders there are. If it cannot say, what was heard before stands. */
  async function checkFolders() {
    if (!reachable()) return;
    try {
      const { repos } = await launcher.repos();
      if (Array.isArray(repos)) folders = repos;
    } catch {
      // The next tick asks again.
    }
  }

  /**
   * A ticket the harness is in the middle of whose folder is gone cannot go
   * on, and would keep its place among the tickets under way for ever. It is
   * put on hold, with the reason, so that the others go on; the human
   * resumes it when the folder is back.
   */
  function holdStranded() {
    const atWork = busy();
    for (const item of workers()) {
      if (runnable(item) || atWork.has(item.id)) continue;
      const reason = `${noFolder(item)} ${item.project === '' ? 'Choose a project for it' : 'Put the folder back'}, then press Resume.`;
      if (db.holdItem(item.id, 'folder', reason)) notify('hold', item, `Ticket #${item.id} is on hold. ${reason}`);
    }
  }

  /**
   * Once, after this process has started: a harness container that failed
   * before the restart is no reason to hold everything if its failure was
   * dealt with back then, which the records show: the run it did is recorded
   * as failed with the same exit code, and its ticket is not waiting to be
   * continued (it is on hold, has a retry scheduled, or has left the harness).
   * Anything else is held as usual: a container without such a record, one
   * that was stopped or killed, and a configuration problem.
   */
  function settled() {
    for (const slot of slots()) {
      if (!failed(slot) || slot.stopped || ![1, TRANSIENT_EXIT].includes(slot.exit_code)) continue;
      const run = db.lastRunInSlot(slot.slot);
      if (!run || run.ended_at === null || run.outcome !== 'failed' || run.exit_code !== slot.exit_code) continue;
      const item = db.getItem(run.item_id);
      const waiting = item && item.status === 'In Progress' && item.claimed_by === last.agent && !item.hold_reason && item.retries === 0;
      if (!waiting) acknowledged.set(slot.slot, signature(slot));
    }
  }

  /** Notes that a harness container was started for `item` in `slot`, for step `at` (null: the step the ticket is on, or starts at): one row per run, completed by recordRuns. */
  function openRun(item, slot, at = null) {
    const { steps } = loadPipeline(db, item.project);
    const underWay = item.status === 'In Progress';
    const step = at ?? (underWay ? (item.pipeline_step ?? 0) : startStep(steps, item.resume_step));
    if (db.openRuns().some((run) => run.item_id === item.id && run.step === step)) return; // a container that is running already has its row
    db.startRun({
      item_id: item.id,
      project: item.project,
      step,
      step_name: steps[step]?.name ?? '',
      step_kind: steps[step]?.kind ?? '',
      returns: underWay ? item.pipeline_returns : 0,
      // Who does this run: the harness's agent name, with which coding tool, and the model it is given.
      // The item may name its own tool and model (a replay does), else the step may; a test step uses neither.
      agent: last.agent ?? '',
      tool: CHECK_KINDS.includes(steps[step]?.kind) ? '' : item.run_tool || steps[step]?.tool || configFor(item.project).tool,
      model: CHECK_KINDS.includes(steps[step]?.kind) ? '' : item.run_model || steps[step]?.model || (llm?.model ?? configFor(item.project).model),
      slot,
      started_at: new Date(now()).toISOString(),
    });
  }

  /**
   * How the run that just ended in `slot` turned out. A stop or an error says
   * so itself. Otherwise it is what the agent reported during the run (noted
   * by the step, question and review routes); only if it reported nothing is
   * the run judged by where its ticket stands now.
   */
  function runOutcome(run, item, slot) {
    if (slot?.state !== 'exited') return 'failed'; // the container never came up
    if (slot.stopped) return 'stopped';
    if (slot.exit_code !== 0) return 'failed';
    if (run.outcome) return run.outcome;
    if (!item || item.status !== 'In Progress') return item?.status === 'Review' ? 'done' : 'gone';
    if (item.question_at) return 'question';
    // One of several steps side by side: it has reported, and the ticket waits for the others.
    if (item.stage_done[run.step] !== undefined) return item.stage_done[run.step] === 'send_back' ? 'sent_back' : 'done';
    if (item.pipeline_returns > run.returns) return 'sent_back';
    if ((item.pipeline_step ?? 0) > run.step) return 'done';
    return 'no_progress';
  }

  /**
   * For every run whose container has ended: stores how it ended and what it
   * printed. This has to happen before the next container is started in that
   * slot, because starting one removes the previous container and its output.
   */
  async function recordRuns() {
    if (!reachable()) return;
    for (const run of db.openRuns()) {
      const slot = slots().find((entry) => entry.slot === run.slot);
      if (slot && !['exited', 'idle'].includes(slot.state)) continue; // still at work
      let log = slot?.detail ? `The harness could not be started: ${slot.detail}` : null;
      if (slot?.state === 'exited') {
        try {
          log = (await launcher.logs(RUN_LOG_LINES, slot.slot)).slice(-RUN_LOG_CHARS);
        } catch {
          // The run is recorded without its output.
        }
      }
      const finished = Date.parse(slot?.finished_at ?? '');
      const ended = Number.isNaN(finished) || finished < Date.parse(run.started_at) ? now() : finished;
      const outcome = runOutcome(run, db.getItem(run.item_id), slot);
      db.finishRun(run.id, {
        ended_at: new Date(ended).toISOString(),
        exit_code: slot?.state === 'exited' ? slot.exit_code : null,
        outcome,
        log,
      });
      settle(run, slot, outcome);
      checkTicketBudget(run.item_id);
    }
  }

  /**
   * The time limit of a step is kept by harness.py, inside the container. If
   * that script itself hangs (or the container does before the script gets
   * anywhere), nothing in there ends it: the slot would stay "running" and
   * the ticket In Progress for ever, with no word to the human. So a
   * container that has been up far longer than a step can take (see
   * WATCHDOG_LIMITS) is dealt with from outside: its ticket is put on hold
   * with the reason, and the container is stopped.
   *
   * The launcher can only stop all containers at once. So the stop waits
   * until every container that is up is one that hangs; until then the hung
   * one keeps its slot, and its ticket is on hold already.
   */
  async function watchdog() {
    if (!reachable()) return;
    const minutes = loadConfig().timeout_minutes;
    const allowed = minutes * 60_000 * WATCHDOG_LIMITS + WATCHDOG_GRACE_MS;
    const waited = Math.round(allowed / 60_000);
    const hangs = (work) => {
      const slot = slots().find((entry) => entry.slot === work.slot);
      return Boolean(slot) && active(slot) && now() - Date.parse(work.started_at) > allowed;
    };
    const runs = db.openRuns().filter(hangs);
    const plans = db.runningPlans().filter(hangs);
    if (runs.length + plans.length === 0) return;
    const hung = new Set([...runs, ...plans].map((work) => work.slot));
    for (const run of runs) {
      const item = db.getItem(run.item_id);
      const step = `step ${run.step + 1}${run.step_name ? ` (${run.step_name})` : ''}`;
      const reason = `The harness container for its ${step} was still running after ${waited} minutes, although a step has ${minutes}: it hung.`;
      const comment =
        `**On hold: the harness container for ${step} did not come to an end**\n\n` +
        `It was still running after ${waited} minutes. The time limit of a step is ${minutes} minutes (in the harness settings), and no working step takes ${WATCHDOG_LIMITS} times that. ` +
        'The container was stopped. ' +
        'The log of the run, under Runs, may show where it hung. Press **Resume** in the ticket to have the step run again.';
      // Only a ticket that is In Progress can be put on hold; one whose container never took it stays in To Do (see below).
      if (item && db.holdItem(item.id, 'timeout', reason, { comment })) notify('hold', item, `Ticket #${item.id} is on hold. ${reason}`);
    }
    // Only the containers that hang are stopped: what the others are working on goes on.
    try {
      for (const slot of hung) last = await launcher.stop(slot);
    } catch {
      return; // the next tick tries again
    }
    for (const plan of plans) db.finishPlan(plan.id, { error: `The planning run was still going after ${waited} minutes, although the time limit is ${minutes} minutes: it hung, and was stopped. Press "Try Again" to have the tickets written again.` });
    await recordRuns(); // as stopped, with what the containers printed
    // These containers were stopped by the harness itself, for a reason that has been dealt with: they hold up nothing.
    for (const slot of slots()) if (hung.has(slot.slot) && failed(slot)) acknowledged.set(slot.slot, signature(slot));
    // A container that hung before it had taken its ticket leaves that ticket in To Do. Starting another one for
    // it would most likely hang in the same place, so that is for the human to decide.
    const untaken = runs.map((run) => db.getItem(run.item_id)).find((item) => item?.status === 'To Do');
    if (untaken) stalled = `The harness container for ticket #${untaken.id} was still running after ${waited} minutes without having taken the ticket, and was stopped. Check the Log, then press Start to try again.`;
  }

  /**
   * Starts a harness container for one ticket, in that ticket's project folder, in the slot given. `step` names the
   * step it is to do where the ticket is on several at once (HARNESS_STEP); otherwise the harness finds it itself.
   */
  async function launch(item, slot, step = null) {
    const config = configFor(item.project);
    lastStart.set(slot, now());
    acknowledged.delete(slot);
    try {
      const beside = step !== null && stageSteps(item).length > 1;
      const env = { ...harnessEnv(config), ...llmEnv(llm, fromContainer(config.llm_url), config.variables), ...imageEnv(config.images, llm), HARNESS_TICKET: String(item.id), ...(beside ? { HARNESS_STEP: String(step) } : {}) };
      // With the setting on, the container gets its project's download cache, so that tests need not fetch every package again.
      last = await launcher.start({ agentToken: token, repo: item.project || undefined, env, slot, ...(config.dep_cache ? { cache: true } : {}) });
      refusal = null;
      openRun(item, slot, step);
    } catch (err) {
      if (!err.refused) {
        last = { state: 'unreachable', detail: `The harness launcher did not answer: ${err.message}` };
        return;
      }
      // If the ticket's folder went away between the look at the folders and this start, that is why: the ticket
      // is left out from now on, and nothing is held up for the others.
      await checkFolders();
      if (runnable(item)) refusal = err.message;
      else launched.delete(unit(item, step)); // nothing was started for it: when its folder is back, taking it is not "the same work again"
    }
  }

  /**
   * Starts a harness container that writes the tickets for a plan: it reads
   * the plan's project and hands in a proposal (see HARNESS_PLAN in
   * harness.py). A start the launcher refuses fails the plan, with the reason.
   */
  async function launchPlan(plan, slot) {
    const config = configFor(plan.project);
    lastStart.set(slot, now());
    acknowledged.delete(slot);
    try {
      const env = { ...harnessEnv(config), ...llmEnv(llm, fromContainer(config.llm_url), config.variables), HARNESS_PLAN: String(plan.id) };
      last = await launcher.start({ agentToken: token, repo: plan.project || undefined, env, slot });
      db.startPlan(plan.id, slot, new Date(now()).toISOString());
    } catch (err) {
      if (!err.refused) {
        last = { state: 'unreachable', detail: `The harness launcher did not answer: ${err.message}` };
        return;
      }
      db.startPlan(plan.id, slot, new Date(now()).toISOString());
      db.finishPlan(plan.id, { error: `The planning run could not be started: ${err.message}` });
    }
  }

  /**
   * A plan whose container has ended without handing in a proposal has
   * failed. (A container that hands one in ends the plan itself, through the
   * agent API.) A planning run is never a reason to hold the harness, unless
   * it ended on a configuration problem.
   */
  async function recordPlans() {
    if (!reachable()) return;
    for (const plan of db.runningPlans()) {
      const slot = slots().find((entry) => entry.slot === plan.slot);
      if (slot && active(slot)) continue;
      let why = `The planning run could not be started${slot?.detail ? `: ${slot.detail}` : '.'}`;
      if (slot?.state === 'exited') {
        why = `The planning run ended without a result (exit code ${slot.exit_code}).`;
        try {
          const tail = (await launcher.logs(40, slot.slot)).trim().split('\n').slice(-10).join('\n');
          if (tail) why += `\n\nThe last it printed:\n${tail}`;
        } catch {
          // The reason has to do without the output.
        }
      }
      db.finishPlan(plan.id, { error: why.slice(0, 6000) });
      if (slot && failed(slot) && slot.exit_code !== CONFIG_EXIT) acknowledged.set(slot.slot, signature(slot));
    }
  }

  /** Starts the harness for each of `planned` ({ item, step, slot }), until the launcher refuses or cannot be reached. */
  async function launchAll(planned, { remember }) {
    for (const { item, step, slot } of planned) {
      if (remember) launched.set(unit(item, step), { key: workKey(item, step), slot });
      await launch(item, slot, step);
      if (refusal || !reachable()) break;
    }
  }

  /**
   * The regular look at the harness. If the last one is still under way (the launcher or GitHub is slow), or a
   * Start or Stop is, this one is left out instead of queueing up behind it: the next is due in a moment anyway.
   */
  async function tick() {
    if (!launcher || inFlight > 0) return view();
    return inTurn(tickNow);
  }

  async function tickNow() {
    await refresh();
    await checkFolders();
    await recordRuns();
    holdStranded();
    await watchdog();
    await recordPlans();
    await syncPulls();
    await checkLlm();
    // A goal the human wants broken down into tickets comes first: they asked for it and are waiting. It takes a
    // container like a ticket does, and is started whether or not auto-start is on.
    const plan = db.nextPlan();
    if (plan && reachable() && !held() && !dayBudget() && maxParallel() > slots().filter(active).length && freeSlots()[0]) {
      await checkLlm({ force: true });
      if (!llm?.problem) await launchPlan(plan, freeSlots()[0].slot);
    }
    // Work to do: tickets in To Do (of any project), or the next pipeline step of a ticket the harness is on.
    // The human is told once when the harness holds everything for a reason other than their own Stop.
    const stuck = held() && !slots().some((slot) => holding(slot) && slot.stopped);
    if (stuck && !saidStopped) {
      const culprit = slots().find(holding);
      notify('stopped', null, breaker() ?? `The harness stopped with an error (exit code ${culprit?.exit_code}) and will not start again by itself. Check the board, then press Start.`);
    }
    saidStopped = stuck;
    const planned = reachable() && !held() && !missing() && !pause() && autoStart() ? assignments() : [];
    if (planned.length === 0) return view();
    for (const { item, step } of planned) {
      const before = launched.get(unit(item, step));
      const then = before?.key === workKey(item, step) ? slots().find((slot) => slot.slot === before.slot) : null;
      if (then && (then.state === 'exited' || then.detail)) {
        // The previous start was for exactly this work and nothing advanced:
        // either the run ended without an error but did nothing, or the
        // container could not be started at all. Repeating it would loop.
        stalled =
          then.state === 'exited'
            ? 'The last harness run ended without making progress on its ticket. Check the Log, then press Start to try again.'
            : `The harness could not be started: ${then.detail} Fix the cause, then press Start.`;
        return view();
      }
    }
    // About to spend a model run on it: make sure the local LLM is really there right now.
    await checkLlm({ force: true });
    if (!missing()) await launchAll(assignments(), { remember: true });
    return view();
  }

  async function start() {
    assertConfigured();
    return inTurn(startNow);
  }

  async function startNow() {
    refusal = null;
    stalled = null;
    launched.clear();
    await refresh();
    await checkFolders();
    await recordRuns();
    holdStranded();
    if (reachable()) {
      await checkLlm({ force: true });
      if (llm?.problem) throw new HttpError(409, llm.problem);
      const atWork = slots().some(active);
      if (!atWork && !held() && missing()) throw new HttpError(409, missing());
      // The budget for 24 hours is a limit the human set; Start does not go past it.
      const spent = dayBudget();
      if (spent) throw new HttpError(409, spent);
      if (!atWork && queue().length === 0) {
        const set = holds().length;
        const aside = set ? ` ${set === 1 ? 'One ticket is' : `${set} tickets are`} on hold: open ${set === 1 ? 'it' : 'each'} and press Resume to have the harness go on with it.` : '';
        throw new HttpError(409, `There is no ticket to work on: nothing is in To Do, and no ticket is part-way through the pipeline.${aside}`);
      }
      // Pressing Start is the human's answer to every harness that stopped: they are no reason to hold back any more.
      // The same goes for a row of failed runs, and for the pause before a retry.
      for (const slot of slots()) if (failed(slot)) acknowledged.set(slot.slot, signature(slot));
      breakerSeen = db.lastEndedRuns(1)[0]?.id ?? 0;
      db.clearRetryTimes();
      // Harness containers that are running are left alone; this starts what there is room for beside them.
      await launchAll(assignments({ manual: true }), { remember: false });
    }
    if (last.state === 'unreachable') throw new HttpError(502, last.detail);
    if (refusal) throw new HttpError(409, refusal);
    return view();
  }

  async function stop() {
    assertConfigured();
    return inTurn(async () => {
      try {
        last = await launcher.stop();
      } catch (err) {
        throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
      }
      await recordRuns();
      return view();
    });
  }

  /** What a harness container printed: the one in `slot`, or the one the status line is about. */
  async function logs(tail, slot = focus()?.slot ?? 0) {
    assertConfigured();
    try {
      return await launcher.logs(tail, slot);
    } catch (err) {
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  function setAutoStart(enabled) {
    if (typeof enabled !== 'boolean') throw new HttpError(422, 'enabled is required and must be true or false');
    db.setSetting('harness_auto_start', enabled ? '1' : '0');
    return view();
  }

  async function available() {
    try {
      return await launcher.repos();
    } catch (err) {
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  /** The settings as shown to the human. Secret values are never included, only that they are set. */
  async function getConfig() {
    assertConfigured();
    const config = loadConfig();
    const { repos, projects_dir, default_repo } = await available();
    if (!reachable()) await refresh(); // the launcher says how many harness containers it can run
    await checkLlm({ force: true });
    return {
      repo: config.repo,
      llm_url: config.llm_url,
      llm_model: config.llm_model,
      llm: llmView(),
      model: config.model,
      tool: config.tool,
      base_branch: config.base_branch,
      read_files: config.read_files,
      aider_args: config.aider_args,
      timeout_minutes: config.timeout_minutes,
      max_parallel: config.max_parallel,
      max_parallel_limit: last.max_slots ?? 1, // how many harness containers the launcher runs at most
      budget_ticket_usd: config.budget_ticket_usd,
      budget_ticket_tokens: config.budget_ticket_tokens,
      budget_day_usd: config.budget_day_usd,
      budget_day_tokens: config.budget_day_tokens,
      delivery: config.delivery,
      // The token is a credential: only whether one is stored is told.
      github_token_set: Boolean(config.github_token),
      pr_ci_reject: config.pr_ci_reject,
      dep_cache: config.dep_cache,
      history_chars: config.history_chars,
      diff_chars: config.diff_chars,
      diff_parts: config.diff_parts,
      require_ready: config.require_ready,
      retry_limit: config.retry_limit,
      // The address itself is a credential (whoever has it can post there): only whether one is set is told.
      notify_url_set: Boolean(config.notify_url),
      notify_events: config.notify_events,
      merge_on_done: config.merge_on_done,
      images: config.images,
      variables: Object.keys(config.variables)
        .sort()
        .map((name) => (SECRET_NAME.test(name) ? { name, secret: true, value: null } : { name, secret: false, value: config.variables[name] })),
      repos,
      projects_dir,
      default_repo,
      env_names: last.env_names ?? [], // names the host's .env already provides
    };
  }

  /** Every project there is: the repository folders, plus names that tickets still carry although the folder is gone. */
  async function projects() {
    let folders = [];
    let dir = null;
    if (launcher) {
      try {
        ({ repos: folders, projects_dir: dir } = await launcher.repos());
      } catch {
        // Without the launcher the projects known from tickets are still listed.
      }
    }
    const counts = db.projectCounts();
    const suggested = db.suggestionCounts();
    const proposed = db.lessonCounts();
    const names = [...new Set([...folders, ...Object.keys(counts)])].filter((name) => name !== '' || counts['']).sort((a, b) => a.localeCompare(b, 'en'));
    return {
      current: currentProject(),
      projects_dir: dir,
      projects: names.map((name) => ({ name, exists: folders.includes(name), tickets: counts[name]?.total ?? 0, open: counts[name]?.open ?? 0, suggestions: suggested[name] ?? 0, lessons: proposed[name] ?? 0 })),
    };
  }

  /** Throws a 422 unless `name` is '' or a project that exists. */
  async function assertProject(name) {
    if (name === '' || (await projects()).projects.some((project) => project.name === name)) return;
    throw new HttpError(422, `"${name}" is not a project. Projects are the git repositories in the projects folder.`);
  }

  async function setConfig(body) {
    assertConfigured();
    await available(); // 502 if the launcher cannot be reached
    const known = (await projects()).projects.map((project) => project.name);
    if (body.max_parallel !== undefined && !reachable()) await refresh(); // the launcher says how many it can run
    db.setSetting('harness_config', JSON.stringify(mergeHarnessConfig(loadConfig(), body, { repos: known, slots: last.max_slots ?? 1 })));
    refusal = null;
    return getConfig();
  }

  /**
   * Has the launcher create a new git repository in the projects folder and
   * makes it the current project, since that is why the human created it.
   * Returns the settings.
   */
  async function createRepo(body) {
    assertConfigured();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      throw new HttpError(422, 'name is required: 1 to 64 letters, digits, dots, hyphens or underscores, starting with a letter or digit');
    }
    try {
      const made = await launcher.createRepo(name);
      if (Array.isArray(made?.repos)) folders = made.repos; // the new folder is known at once, not at the next tick
    } catch (err) {
      if (err.refused) throw new HttpError(409, err.message);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    db.setSetting('harness_config', JSON.stringify({ ...loadConfig(), repo: name }));
    refusal = null;
    return getConfig();
  }

  // --- GitHub: pull requests, their checks and reviews, and issues --------------

  let pullsCheckedAt = -Infinity;
  // How the work of a project's tickets is delivered: 'merge' or 'pr'.
  const deliveryFor = (project) => configFor(project).delivery;

  function hub() {
    const stored = loadConfig().github_token;
    if (!stored) throw new HttpError(409, 'No GitHub token is stored. Add one in the harness settings (it needs to be allowed to push and to open pull requests).');
    return githubClient({ api: githubApi, token: stored });
  }
  // Something GitHub refused or could not do is passed on in its own words.
  const fromGitHub = (err, what) => (err instanceof HttpError ? err : new HttpError(502, `${what}: ${err.message}`));

  /**
   * Publishes an item's work: has the launcher push the item's branch to the
   * repository's remote on GitHub and opens a pull request for it, or finds
   * the one that is open for that branch already (after a rejection the same
   * pull request simply gets the new commits). Returns the item.
   */
  async function publish(item) {
    assertConfigured();
    const api = hub();
    let pushed;
    try {
      pushed = await launcher.pushTicket({ repo: item.project || undefined, ticket: item.id, base: configFor(item.project).base_branch, token: loadConfig().github_token });
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The branch of ticket #${item.id} could not be pushed to GitHub: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    if (!pushed.pushed) throw new HttpError(409, `Ticket #${item.id} has no branch in the repository, so there is nothing to open a pull request for.`);
    try {
      const head = `${pushed.remote.split('/')[0]}:${pushed.branch}`;
      const open = await api.call('GET', `/repos/${pushed.remote}/pulls?state=open&head=${encodeURIComponent(head)}`);
      const pull = open[0] ?? (await api.call('POST', `/repos/${pushed.remote}/pulls`, { title: item.title, head: pushed.branch, base: pushed.base, body: pullBody(item) }));
      const comment = open[0] ? `Pushed the new commits to pull request #${pull.number}: ${pull.html_url}` : `Opened pull request #${pull.number}: ${pull.html_url}`;
      return db.setPull(item.id, { number: pull.number, url: pull.html_url, repo: pushed.remote, state: 'open', ci: null, note: null, commit: pushed.commit }, { comment });
    } catch (err) {
      throw fromGitHub(err, 'The pull request could not be opened');
    }
  }

  /**
   * After an item was submitted for review: if its project delivers by pull
   * request, publishes it. Not waited for by the caller; a failure is said
   * on the item, where the human finds a button to try again.
   */
  function publishLater(item) {
    if (!launcher || deliveryFor(item.project) !== 'pr') return Promise.resolve(null);
    return publish(item).catch((err) => db.setPull(item.id, { note: err.message }, { comment: `No pull request was opened for this ticket: ${err.message}\n\nPut the cause right and press "Open pull request" in the ticket.` }));
  }

  /** Merges an item's open pull request on GitHub. Throws a 409 with GitHub's reason if it cannot be merged. */
  async function mergePull(item) {
    try {
      await hub().call('PUT', `/repos/${item.pull.repo}/pulls/${item.pull.number}/merge`, { merge_method: 'merge' });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, `Pull request #${item.pull.number} could not be merged on GitHub: ${err.message}`);
    }
    return db.setPull(item.id, { state: 'merged' });
  }

  /**
   * Sends an item in Review back to the agent because of what happened on
   * GitHub; the next round starts at the first code step. The item was in
   * Review when GitHub was asked, which took a while: if the human has moved
   * it since, their move stands. What GitHub said is then added as a comment
   * for whoever works on the item next, unless the item is Done.
   */
  function sendBack(item, text, noted) {
    const { steps } = loadPipeline(db, item.project);
    const code = steps.findIndex((step) => step.kind === 'code');
    // Seen is seen, moved or not: the same review or commit does not send the item back at a later time.
    db.setPull(item.id, noted);
    const moved = db.moveItem(item.id, 'To Do', { actor: 'github', comment: text, resumeStep: code > 0 ? code : null, from: 'Review' });
    if (moved === false && db.getItem(item.id).status !== 'Done') db.addComment(item.id, 'github', text);
  }

  /** Brings one item up to date with its pull request: merged or closed, how the checks stand, and whether changes were requested. */
  async function syncPull(item) {
    const api = hub();
    const { repo, number } = item.pull;
    const pull = await api.call('GET', `/repos/${repo}/pulls/${number}`);
    if (pull.merged) {
      db.setPull(item.id, { state: 'merged', note: null });
      // Only an item that is still in Review is done by this. One the human has moved since GitHub was asked stays
      // where they put it (if that is Done, their own move has said so already).
      if (db.moveItem(item.id, 'Done', { actor: 'BotTheBuilder', from: 'Review' })) {
        db.markMerged(item.id, 'BotTheBuilder', `Pull request #${number} was merged on GitHub, so this ticket is done. Pull \`${pull.base?.ref ?? 'the base branch'}\` to have the work in your folder.`);
      }
      return;
    }
    if (pull.state === 'closed') {
      db.setPull(item.id, { state: 'closed', note: 'The pull request was closed on GitHub without being merged.' }, { comment: `Pull request #${number} was closed on GitHub without being merged. Reject the ticket to have it reworked (a new pull request is opened then), or archive it.` });
      return;
    }
    const commit = pull.head?.sha ?? '';
    const runs = (await api.call('GET', `/repos/${repo}/commits/${commit}/check-runs?per_page=100`)).check_runs ?? [];
    const failing = runs.filter((run) => run.status === 'completed' && ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(run.conclusion));
    let ci = 'passing';
    if (runs.length === 0) ci = 'none';
    else if (failing.length > 0) ci = 'failing';
    else if (runs.some((run) => run.status !== 'completed')) ci = 'pending';
    db.setPull(item.id, { ci, commit, note: failing.length > 0 ? `Failing checks: ${failing.map((run) => run.name).join(', ')}` : null });
    // A reviewer who requests changes on GitHub rejects the ticket: their words become the rejection.
    const reviews = await api.call('GET', `/repos/${repo}/pulls/${number}/reviews?per_page=100`);
    const asked = reviews.filter((review) => review.state === 'CHANGES_REQUESTED' && review.id > (item.pull.review ?? 0)).at(-1);
    if (asked) {
      const lines = (await api.call('GET', `/repos/${repo}/pulls/${number}/comments?per_page=100`)).filter((entry) => entry.pull_request_review_id === asked.id);
      const inline = lines.map((entry) => `- \`${entry.path}${entry.line ? `:${entry.line}` : ''}\`: ${entry.body}`).join('\n');
      const text = [`Changes were requested on GitHub by ${asked.user?.login ?? 'a reviewer'} in pull request #${number} (${item.pull.url}):`, asked.body?.trim() ?? '', inline].filter(Boolean).join('\n\n');
      sendBack(item, text, { review: asked.id });
      return;
    }
    // Failing checks send the ticket back too, if the human wants that, once for each commit.
    if (ci === 'failing' && loadConfig().pr_ci_reject && item.pull.rejected !== commit) {
      const list = failing.map((run) => `- ${run.name}${run.html_url ? ` (${run.html_url})` : ''}${run.output?.summary ? `: ${String(run.output.summary).slice(0, 500)}` : ''}`).join('\n');
      sendBack(item, `The checks of pull request #${number} (${item.pull.url}) failed on GitHub:\n\n${list}\n\nFix the code so that they pass.`, { rejected: commit });
    }
  }

  /** Every minute or so: asks GitHub about the open pull requests of the items in Review. Trouble with one is noted on it and does not stop the others. */
  async function syncPulls({ force = false } = {}) {
    if (!loadConfig().github_token || (!force && now() - pullsCheckedAt < GITHUB_POLL_MS)) return;
    pullsCheckedAt = now();
    for (const item of db.itemsWithOpenPulls().slice(0, 20)) {
      try {
        await syncPull(item);
      } catch (err) {
        db.setPull(item.id, { note: `GitHub could not be asked about the pull request: ${err.message}` });
      }
    }
  }

  /**
   * Creates a Backlog item for every open issue of the project's repository
   * on GitHub that has none yet. Returns { remote, items, skipped }.
   */
  async function importIssues(project) {
    assertConfigured();
    const api = hub();
    let remote;
    try {
      ({ remote } = await launcher.pushTicket({ repo: project }));
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The issues of "${project}" cannot be imported: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
    let issues;
    try {
      issues = (await api.call('GET', `/repos/${remote}/issues?state=open&per_page=100`)).filter((issue) => !issue.pull_request);
    } catch (err) {
      throw fromGitHub(err, 'The issues could not be read');
    }
    const known = db.issueNumbers(project);
    const fresh = issues.filter((issue) => !known.has(issue.number));
    const items = db.createItems(
      fresh.map((issue) => ({ title: String(issue.title).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) || `Issue #${issue.number}`, description: `${String(issue.body ?? '').slice(0, MAX_TEXT - 300).trim()}\n\n(GitHub issue #${issue.number}: ${issue.html_url})`.trim(), project, github_issue: issue.number })),
    );
    return { remote, items, skipped: issues.length - fresh.length };
  }

  /** Whether moving a ticket to Done should merge its branch (needs a launcher, and the setting on). */
  const mergesOnDone = () => Boolean(launcher) && loadConfig().merge_on_done;

  /**
   * Delivers a ticket's work: has the launcher merge the ticket's branch into
   * the base branch of the repository it was worked on in. Returns
   * { merged, branch, base, repo }. If it cannot be merged, throws a 409 that
   * says why; nothing in the repository has changed then.
   */
  async function deliver(item) {
    assertConfigured();
    const config = configFor(item.project);
    const repo = item.project; // a ticket's branch is in its own project's repository
    try {
      const result = await launcher.mergeTicket({ repo: repo || undefined, ticket: item.id, base: config.base_branch });
      return { ...result, repo: repo || last.default_repo || '' };
    } catch (err) {
      if (err.refused) throw Object.assign(new HttpError(409, `The branch of ticket #${item.id} could not be merged: ${err.message}`), { conflict: err.conflict === true });
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  /**
   * What a ticket's branch changes compared with the base branch of its
   * project's repository: { found, branch, base, files, patch, truncated,
   * repo }. Nothing is changed by asking.
   */
  async function changes(item) {
    assertConfigured();
    const repo = item.project;
    try {
      const result = await launcher.diffTicket({ repo: repo || undefined, ticket: item.id, base: configFor(repo).base_branch });
      return { ...result, repo: repo || last.default_repo || '' };
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The changes of ticket #${item.id} could not be read: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  // The human has resumed an item: whatever its last run did, the next one is wanted and is not "the same work again".
  const forget = (itemId) => [...launched.keys()].filter((key) => key.startsWith(`${itemId}:`)).forEach((key) => launched.delete(key));

  // Asked for from outside (after a pull request was opened), the look at GitHub takes its turn like a tick: both
  // act on what they find.
  const syncPullsInTurn = (options) => inTurn(() => syncPulls(options));

  return { publish, publishLater, mergePull, syncPulls: syncPullsInTurn, importIssues, deliveryFor, notify, testNotification, forget, view, tick, start, stop, logs, setAutoStart, getConfig, setConfig, createRepo, currentProject, projects, assertProject, sharedProjectSettings, mergesOnDone, deliver, changes };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function createApp({ db, token, harness = createHarnessControl({ db, token }), boardKey = null }) {
  const app = express();
  const expectedToken = sha256(token);
  const expectedKey = boardKey ? sha256(boardKey) : null;
  // Compared as hashes, so that the comparison takes the same time whatever was presented.
  const matches = (value, expected) => typeof value === 'string' && value !== '' && expected !== null && timingSafeEqual(sha256(value), expected);
  const isKey = (value) => matches(value, expectedKey);
  const unlocked = boardKey ? createHmac('sha256', boardKey).update(COOKIE_LABEL).digest('hex') : null;
  const expectedCookie = unlocked ? sha256(unlocked) : null;
  const isCookie = (value) => matches(value, expectedCookie);
  // A year: the human unlocks a browser once.
  const keyCookie = () => `${BOARD_COOKIE}=${unlocked}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`;
  const forAgent = (req) => req.path.startsWith('/agent/') || req.path === '/agent'; // paths as seen under /api
  app.disable('x-powered-by');

  /** Merges a ticket's branch and records it on the ticket. `consequence` completes the error message if it fails. */
  async function mergeWork(item, consequence) {
    let result;
    try {
      result = await harness.deliver(item);
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) throw Object.assign(new HttpError(409, `${err.message.replace(/\s*$/, '')} (${consequence}).`), { conflict: err.conflict });
      throw err;
    }
    if (result.merged) {
      const where = result.repo ? ` in the repository "${result.repo}"` : '';
      db.markMerged(item.id, 'BotTheBuilder', `Merged the branch \`${result.branch}\` into \`${result.base}\`${where}. The work is now on \`${result.base}\`.`);
    }
    return result;
  }

  function existingItem(req) {
    if (!/^[1-9]\d{0,14}$/.test(req.params.id)) throw new HttpError(400, 'Item id must be a positive integer');
    const item = db.getItem(Number(req.params.id));
    if (!item) throw new HttpError(404, `Item #${req.params.id} not found`);
    return item;
  }

  app.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use(express.json({ limit: MAX_JSON_BYTES }));

  // --- System -------------------------------------------------------------

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/openapi.json', (req, res) => {
    res.sendFile('openapi.json', { root: ROOT });
  });

  app.get('/docs', (req, res) => {
    res.set('Content-Security-Policy', DOCS_CSP).sendFile('public/docs.html', { root: ROOT });
  });

  // --- The lock on the human's side ---------------------------------------------

  // Only the board's own page may change anything through the human's side of the API. The cookie alone does not
  // say that: it is SameSite, and a "site" ignores the port, so a page served from another port of this computer
  // (an app an agent built, opened in the same browser) would send its requests with the cookie. And with the
  // lock off there is no cookie to begin with. So a request that changes something is refused when the browser
  // says that another page sent it. A request that carries neither header is no browser's (curl, a script): it
  // is let through here and has to show the key like any other.
  app.use('/api', (req, res, next) => {
    if (SAFE_METHODS.includes(req.method) || forAgent(req)) return next();
    // Sec-Fetch-Site is the browser's own word on it ("none": the human typed the address or used a bookmark).
    // Origin names the page; it has to be this server as the browser addressed it, port included.
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    const host = String(req.get('host') ?? '').toLowerCase();
    const otherSite = site !== undefined && !['same-origin', 'none'].includes(site.toLowerCase());
    const otherOrigin = origin !== undefined && URL.parse(origin)?.host.toLowerCase() !== host;
    if (!otherSite && !otherOrigin) return next();
    const from = origin && origin !== 'null' ? `a page of ${origin.slice(0, 200)}` : 'another page';
    throw new HttpError(403, `This request was sent by ${from}, not by the board's own page, so it was refused. Only the board itself (${req.protocol}://${req.get('host') ?? 'this server'}) may change anything through this API from a browser.`);
  });

  // The link from the server's log unlocks the browser it is opened in: the key becomes a cookie and leaves the address.
  app.get('/', (req, res, next) => {
    if (!isKey(req.query.key)) return next();
    return res.set('Set-Cookie', keyCookie()).redirect(302, '/');
  });

  // Typed into the board instead: the same cookie, if the key is right.
  app.post('/api/unlock', (req, res) => {
    if (expectedKey === null) return res.json({ locked: false });
    if (!isKey(bodyOf(req).key)) throw Object.assign(new HttpError(401, 'That is not the board key. It is printed when the server starts: see "docker compose logs botthebuilder".'), { locked: true });
    return res.set('Set-Cookie', keyCookie()).json({ locked: false });
  });

  // Everything under /api that is not the agent's needs the key: as the cookie the board has, or in a header for scripts.
  app.use('/api', (req, res, next) => {
    if (expectedKey === null || forAgent(req)) return next();
    const cookie = cookieValue(req.get('cookie'), BOARD_COOKIE);
    // Earlier versions put the key itself into the cookie. A browser that was unlocked then stays unlocked, and is given the new cookie.
    if (!isCookie(cookie) && isKey(cookie)) res.set('Set-Cookie', keyCookie());
    if (isCookie(cookie) || isKey(cookie) || isKey(req.get('x-board-key')) || isKey(bearerOf(req))) return next();
    throw Object.assign(new HttpError(401, 'This board is locked. Open the link that the server printed when it started (see "docker compose logs botthebuilder"), or send the board key in the header X-Board-Key.'), { locked: true });
  });

  // --- Human / UI endpoints (the board key, if the lock is on) -----------------

  app.get('/api/projects', async (req, res) => {
    res.json(await harness.projects());
  });

  /** The project a /api/projects/:name/... request is about; 404 unless it exists. */
  async function existingProject(req) {
    const name = req.params.name;
    if (!(await harness.projects()).projects.some((project) => project.name === name && name !== '')) throw new HttpError(404, `"${name.slice(0, 100)}" is not a project`);
    return name;
  }
  const projectSettingsView = (name, own) => ({ project: name, ...own, shared: { ...harness.sharedProjectSettings(), pipeline: loadPipeline(db) } });

  app.get('/api/projects/:name/settings', async (req, res) => {
    const name = await existingProject(req);
    res.json(projectSettingsView(name, loadProjectSettings(db, name)));
  });

  app.patch('/api/projects/:name/settings', async (req, res) => {
    const name = await existingProject(req);
    res.json(projectSettingsView(name, saveProjectSettings(db, name, bodyOf(req))));
  });

  // Creates a Backlog item for every open GitHub issue of the project's repository that has none yet.
  app.post('/api/projects/:name/github/import', async (req, res) => {
    const name = await existingProject(req);
    const { remote, items, skipped } = await harness.importIssues(name);
    res.status(201).json({ remote, imported: items.length, skipped, items });
  });

  app.get('/api/items', (req, res) => {
    const project = typeof req.query.project === 'string' ? req.query.project : undefined;
    res.json(db.listItems({ status: statusFilter(req.query.status), archived: archivedFilter(req.query.archived), project }));
  });

  /**
   * Checks the items an item is to wait for: each must exist, none may be the
   * item itself, and none may in turn be waiting for it (directly or through
   * others), or neither would ever be taken.
   */
  function assertBlockers(ids, itemId) {
    for (const id of ids ?? []) {
      if (id === itemId) throw new HttpError(422, `Item #${id} cannot be blocked by itself`);
      if (!db.getItem(id)) throw new HttpError(422, `blocked_by: item #${id} does not exist`);
      const seen = new Set();
      const reaches = (from) => {
        if (from === itemId) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return (db.getItem(from)?.blocked_by ?? []).some(reaches);
      };
      if (itemId !== undefined && reaches(id)) {
        throw new HttpError(422, `blocked_by: #${id} is itself waiting for #${itemId} (directly or through other items), so neither could ever start`);
      }
    }
  }

  // A new ticket belongs to the project named in the request, else to the current project.
  async function projectFor(body) {
    const { project } = itemFields({ project: body.project }, { partial: true });
    if (project === undefined) return harness.currentProject();
    await harness.assertProject(project);
    return project;
  }

  app.post('/api/items', async (req, res) => {
    const body = bodyOf(req);
    const fields = itemFields(body, { partial: false });
    assertBlockers(fields.blocked_by);
    res.status(201).json(db.createItem({ ...fields, project: await projectFor(body) }));
  });

  app.post('/api/items/import', async (req, res) => {
    const body = bodyOf(req);
    const rows = importRows(body.csv);
    const project = await projectFor(body);
    res.status(201).json(db.createItems(rows.map((row) => ({ ...row, project }))));
  });

  app.get('/api/items/:id', (req, res) => {
    res.json(db.getItemDetail(existingItem(req).id, { activity: true }));
  });

  app.patch('/api/items/:id', async (req, res) => {
    const item = existingItem(req);
    const fields = itemFields(bodyOf(req), { partial: true });
    if (fields.project !== undefined && fields.project !== item.project) {
      // The work of a ticket in progress is on a branch in its project's repository.
      if (item.status === 'In Progress') throw new HttpError(409, `Item #${item.id} is In Progress in the project "${item.project}". Move it out of In Progress before changing its project.`);
      await harness.assertProject(fields.project);
    }
    assertBlockers(fields.blocked_by, item.id);
    res.json(db.updateItem(item.id, fields));
  });

  app.delete('/api/items/:id', (req, res) => {
    db.deleteItem(existingItem(req).id);
    res.status(204).end();
  });

  app.post('/api/items/:id/move', async (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    if (!STATUSES.includes(body.status)) throw new HttpError(422, `status must be one of: ${STATUSES.join(', ')}`);
    const index = optionalIndex(body.position);
    const said = optionalText(body.comment, 'comment')?.trim() || undefined;
    // The notes the human made on lines of the changes are part of a rejection: with them, no other comment is needed.
    const rejecting = item.status === 'Review' && body.status === 'To Do';
    const notes = rejecting ? db.listNotes(item.id) : [];
    const comment = [said, notesText(notes)].filter(Boolean).join('\n\n') || undefined;
    // restart_step: where in the pipeline a ticket that goes (back) to To Do starts when it is taken next.
    let resumeStep = null;
    if (body.restart_step !== undefined && body.restart_step !== null) {
      const { steps } = loadPipeline(db, item.project);
      if (body.status !== 'To Do') throw new HttpError(422, 'restart_step can only be given when moving an item to "To Do"');
      if (!Number.isInteger(body.restart_step) || body.restart_step < 0 || body.restart_step >= steps.length) {
        throw new HttpError(422, `restart_step must be the index of a pipeline step: 0 (the first step) to ${steps.length - 1}`);
      }
      resumeStep = startStep(steps, body.restart_step) || null; // the first step is where a ticket starts anyway; steps side by side start together
    }
    // lesson: with a rejection, the rule behind it, to be kept for every later ticket of the project.
    const lesson = body.lesson === undefined || body.lesson === null || body.lesson === '' ? null : requiredText(body.lesson, 'lesson', MAX_LESSON).replace(/\s+/g, ' ');
    if (lesson && !(item.status === 'Review' && body.status === 'To Do')) throw new HttpError(422, 'lesson can only be given with a rejection ("Review" -> "To Do")');
    // Checked before anything is moved: a rejection whose lesson cannot be kept is not made half.
    if (lesson) assertRoomForLesson(item.project);
    assertNotArchived(item, HUMAN_ARCHIVED_HINT);
    assertTransition('human', item.status, body.status, { comment });
    // Done means delivered: the work the harness did on the ticket's branch is
    // merged into the base branch first. If that fails the ticket stays where
    // it is, and the error says why.
    if (body.status === 'Done' && item.status !== 'Done' && item.work_repo !== null && !item.merged_at) {
      if (item.pull?.state === 'open') {
        // The work is a pull request on GitHub: Done merges that. If GitHub refuses, the ticket stays where it is.
        await harness.mergePull(item);
        db.markMerged(item.id, 'BotTheBuilder', `Merged pull request #${item.pull.number} on GitHub (${item.pull.url}). Pull the base branch to have the work in your folder.`);
      } else if (harness.deliveryFor(item.project) === 'pr' && !item.pull?.number) {
        throw new HttpError(409, `Ticket #${item.id} has no pull request yet, and this project delivers by pull request. Press "Open pull request" in the ticket first (so the ticket was not moved to Done).`);
      } else if (!item.pull?.number && harness.mergesOnDone()) {
        await mergeWork(item, 'so the ticket was not moved to Done');
      }
    }
    // The merge above took a while. If the item was moved meanwhile (GitHub sent it back, an agent took it), this
    // move would undo that on the strength of what was true before: it is not made. Unless the item is where it
    // was to go anyway, which is what happens when the look at GitHub saw the merge first.
    let moved = db.moveItem(item.id, body.status, { index, comment, resumeStep, from: item.status });
    if (moved === false) {
      const current = db.getItem(item.id);
      if (current.status !== body.status) {
        throw new HttpError(409, `Item #${item.id} was moved to "${current.status}" while this request was being worked on, so it was not moved to "${body.status}".${current.merged_at ? ' Its branch has been merged, though.' : ''} Look at the ticket again, and move it if that is still right.`);
      }
      moved = current;
      if (comment) db.addComment(item.id, 'human', comment); // what the human said with the move is kept all the same
    }
    // The review of this round is over, whichever way: its notes were sent, or are no longer needed.
    if (item.status === 'Review' && body.status !== 'Review') db.clearNotes(item.id);
    if (lesson) db.addLesson({ project: item.project, text: lesson, source: 'human', item_id: item.id });
    res.json(moved);
  });

  app.post('/api/items/:id/merge', async (req, res) => {
    const item = existingItem(req);
    if (!['Review', 'Done'].includes(item.status)) throw new HttpError(409, `Item #${item.id} is in "${item.status}". Its branch can be merged once it is in "Review" or "Done".`);
    const result = await mergeWork(item, 'nothing was changed');
    if (!result.merged) throw new HttpError(409, `No branch of ticket #${item.id} was found in the repository${result.repo ? ` "${result.repo}"` : ''}. There is nothing to merge.`);
    res.json(db.getItemDetail(item.id, { activity: true }));
  });

  // Publishes the item's work as a pull request on GitHub (again): pushes its branch and opens the pull request, or updates the open one.
  app.post('/api/items/:id/pr', async (req, res) => {
    const item = existingItem(req);
    if (!['Review', 'Done'].includes(item.status)) throw new HttpError(409, `Item #${item.id} is in "${item.status}". A pull request can be opened once it is in "Review".`);
    await harness.publish(item);
    await harness.syncPulls({ force: true });
    res.json(db.getItemDetail(item.id, { activity: true }));
  });

  // A note on one line of the item's changes, made while reviewing. It is sent to the agent when the item is rejected.
  app.post('/api/items/:id/notes', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const path = singleLine(requiredText(body.path, 'path', 500), 'path', 500);
    if (!Number.isInteger(body.line) || body.line < 1 || body.line > 10_000_000) throw new HttpError(422, 'line is required: the number of the line in the file');
    const side = body.side ?? 'new';
    if (!['new', 'old'].includes(side)) throw new HttpError(422, 'side must be "new" (a line of the file as it is now) or "old" (a line that was removed)');
    const quote = optionalText(body.quote, 'quote', 2000)?.replace(/[\r\n]+/g, ' ').slice(0, 300) ?? '';
    const text = requiredText(body.body, 'body', MAX_NOTE);
    if (item.status !== 'Review') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Notes on its changes can be made while it is in "Review".`);
    if (db.listNotes(item.id).length >= MAX_NOTES) throw new HttpError(409, `Item #${item.id} already has ${MAX_NOTES} notes. Reject it with those first.`);
    res.status(201).json(db.addNote(item.id, { path, line: body.line, side, quote, body: text }));
  });

  app.delete('/api/items/:id/notes/:note', (req, res) => {
    const item = existingItem(req);
    const removed = /^[1-9]\d{0,14}$/.test(req.params.note) && db.deleteNote(item.id, Number(req.params.note));
    if (!removed) throw new HttpError(404, `Item #${item.id} has no note ${req.params.note.slice(0, 20)}`);
    res.status(204).end();
  });

  app.get('/api/items/:id/changes', async (req, res) => {
    res.json(await harness.changes(existingItem(req)));
  });

  app.get('/api/items/:id/runs/:run/log', (req, res) => {
    const item = existingItem(req);
    const log = /^[1-9]\d{0,14}$/.test(req.params.run) ? db.getRunLog(item.id, Number(req.params.run)) : undefined;
    if (log === undefined) throw new HttpError(404, `Item #${item.id} has no harness run ${req.params.run.slice(0, 20)} with a stored log`);
    res.type('text/plain').send(log);
  });

  app.post('/api/items/:id/reorder', (req, res) => {
    const item = existingItem(req);
    const index = optionalIndex(bodyOf(req).position);
    if (index === undefined) throw new HttpError(422, 'position is required (0 = top of the column)');
    assertNotArchived(item, HUMAN_ARCHIVED_HINT);
    res.json(db.moveItem(item.id, item.status, { index }));
  });

  // Takes an item off hold. An item held because its budget was used up gets the same budget once more.
  app.post('/api/items/:id/resume', (req, res) => {
    const item = existingItem(req);
    const resumed = db.resumeItem(item.id);
    if (!resumed) throw new HttpError(409, `Item #${item.id} is not on hold.`);
    harness.forget(item.id);
    res.json(resumed);
  });

  // The summary that stands in for the older comments when the item is given to a model. Writing it takes a model,
  // so the human can only ask for one (the harness writes it at the item's next step) or discard the one there is.
  app.post('/api/items/:id/digest', (req, res) => {
    const item = existingItem(req);
    assertNotArchived(item, HUMAN_ARCHIVED_HINT);
    if (item.status === 'Done') throw new HttpError(409, `Item #${item.id} is Done: no step will be run on it, so nothing would write the summary.`);
    if (db.getItemDetail(item.id).comments.length < 2) throw new HttpError(409, `Item #${item.id} has fewer than two comments: there is nothing to summarise yet.`);
    res.json(db.getItemDetail(db.requestDigest(item.id).id, { activity: true }));
  });

  app.delete('/api/items/:id/digest', (req, res) => {
    const item = existingItem(req);
    const cleared = db.clearDigest(item.id);
    if (!cleared) throw new HttpError(409, `Item #${item.id} has no summary of its conversation, and none was asked for.`);
    res.json(db.getItemDetail(cleared.id, { activity: true }));
  });

  app.post('/api/items/:id/archive', (req, res) => {
    res.json(db.archiveItem(existingItem(req).id));
  });

  app.post('/api/items/:id/unarchive', (req, res) => {
    res.json(db.unarchiveItem(existingItem(req).id));
  });

  // The file is the request body itself: no form, no multipart. Anything may be sent; what it is, is decided by its content.
  app.post('/api/items/:id/attachments', express.raw({ type: () => true, limit: MAX_VIDEO_BYTES }), (req, res) => {
    const item = existingItem(req);
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) throw new HttpError(422, 'The request body must be the file itself: an image (PNG, JPEG, GIF or WebP) or a video (MP4, MOV or WebM).');
    const kind = sniffMedia(data);
    if (!kind) throw new HttpError(422, 'This is not a PNG, JPEG, GIF or WebP image, nor an MP4, MOV or WebM video. Only those can be attached.');
    if (!kind.video && data.length > MAX_IMAGE_BYTES) throw new HttpError(413, `The image is too large: at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
    if (db.countAttachments(item.id) >= MAX_ATTACHMENTS) throw new HttpError(409, `Item #${item.id} already has ${MAX_ATTACHMENTS} attachments. Remove one first.`);
    const name = attachmentName(typeof req.query.name === 'string' ? req.query.name : '', kind.ext, kind.video ? 'video' : 'image');
    res.status(201).json(db.addAttachment(item.id, { name, mime: kind.mime, data }));
  });

  /** Sends an attachment, whole or the byte range asked for (browsers need ranges to play and seek in a video). */
  function sendAttachment(req, res) {
    const item = existingItem(req);
    const file = /^[1-9]\d{0,14}$/.test(req.params.attachment) ? db.getAttachment(item.id, Number(req.params.attachment)) : undefined;
    if (!file) throw new HttpError(404, `Item #${item.id} has no attachment ${req.params.attachment.slice(0, 20)}`);
    res.set({
      'Content-Type': file.mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Content-Security-Policy': ATTACHMENT_CSP,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400', // an attachment never changes; it can only be removed
    });
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') ?? '');
    if (range && (range[1] || range[2])) {
      const last = file.size - 1;
      const start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), last) : last;
      if (start > end || start > last) return res.status(416).set('Content-Range', `bytes */${file.size}`).end();
      return res.status(206).set('Content-Range', `bytes ${start}-${end}/${file.size}`).end(file.data.subarray(start, end + 1));
    }
    return res.end(file.data);
  }

  app.get('/api/items/:id/attachments/:attachment', sendAttachment);

  app.delete('/api/items/:id/attachments/:attachment', (req, res) => {
    const item = existingItem(req);
    const removed = /^[1-9]\d{0,14}$/.test(req.params.attachment) && db.deleteAttachment(item.id, Number(req.params.attachment));
    if (!removed) throw new HttpError(404, `Item #${item.id} has no attachment ${req.params.attachment.slice(0, 20)}`);
    res.status(204).end();
  });

  app.post('/api/items/:id/comments', (req, res) => {
    const item = existingItem(req);
    // A comment by the human on a ticket whose agent is waiting for an answer is that answer.
    res.status(201).json(db.addComment(item.id, 'human', requiredText(bodyOf(req).body, 'body'), { answers: Boolean(item.question_at) }));
  });

  // --- Backup -------------------------------------------------------------------

  // The whole database as one file to keep somewhere else: tickets, comments, attachments, runs and settings. It is
  // a copy made at this moment (not the live file, which may be in the middle of a write), sent and then removed.
  // The settings hold the stored credentials in plain text, which is why this is the human's and behind the key.
  app.get('/api/backup', (req, res) => {
    let file;
    try {
      file = db.snapshot();
    } catch (err) {
      throw new HttpError(500, `The copy of the database could not be written: ${err.message}`);
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    res.set({
      'Content-Type': 'application/vnd.sqlite3',
      'Content-Disposition': `attachment; filename="botthebuilder-${stamp}.db"`,
      'Content-Length': String(statSync(file).size),
      'Cache-Control': 'no-store',
    });
    // Sent or broken off, the copy has served its purpose.
    pipeline(createReadStream(file), res, () => rmSync(file, { force: true }));
  });

  // --- Suggestions for follow-up tickets (human: the board key) -----------------

  function pendingSuggestion(req) {
    const suggestion = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getSuggestion(Number(req.params.id)) : undefined;
    if (!suggestion || suggestion.status !== 'pending') throw new HttpError(404, `There is no open suggestion ${req.params.id.slice(0, 20)}`);
    return suggestion;
  }

  app.get('/api/suggestions', (req, res) => {
    res.json(db.listSuggestions({ project: typeof req.query.project === 'string' ? req.query.project : undefined }));
  });

  app.post('/api/suggestions/:id/accept', (req, res) => {
    const item = db.decideSuggestion(pendingSuggestion(req).id, 'accepted');
    if (!item) throw new HttpError(404, `There is no open suggestion ${req.params.id}`);
    res.status(201).json(item);
  });

  app.delete('/api/suggestions/:id', (req, res) => {
    db.decideSuggestion(pendingSuggestion(req).id, 'discarded');
    res.status(204).end();
  });

  // --- Lessons: what a project has learned from rejected work (human: the board key) ----

  const lessonText = (value) => requiredText(value, 'text', MAX_LESSON).replace(/\s+/g, ' ');
  function existingLesson(req) {
    const lesson = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getLesson(Number(req.params.id)) : undefined;
    if (!lesson || lesson.status === 'discarded') throw new HttpError(404, `There is no lesson ${String(req.params.id).slice(0, 20)}`);
    return lesson;
  }
  function assertRoomForLesson(project) {
    if (db.activeLessons(project).length >= MAX_LESSONS) throw new HttpError(409, `This project has ${MAX_LESSONS} lessons in force, and every one of them is read by the model at every step. Remove or merge some first.`);
  }

  app.get('/api/lessons', (req, res) => {
    res.json(db.listLessons({ project: typeof req.query.project === 'string' ? req.query.project : undefined }));
  });

  app.post('/api/lessons', async (req, res) => {
    const body = bodyOf(req);
    const text = lessonText(body.text);
    const project = await projectFor(body);
    assertRoomForLesson(project);
    const lesson = db.addLesson({ project, text, source: 'human' });
    if (!lesson) throw new HttpError(409, 'This project has that lesson already (or had it, and it was discarded).');
    res.status(201).json(lesson);
  });

  // Changes the words of a lesson, or its status: "active" keeps a proposed one, "discarded" drops one.
  app.patch('/api/lessons/:id', (req, res) => {
    const lesson = existingLesson(req);
    const body = bodyOf(req);
    if (body.status !== undefined && !['active', 'discarded'].includes(body.status)) throw new HttpError(422, 'status must be "active" (keep it) or "discarded" (drop it)');
    if (body.status === 'active' && lesson.status !== 'active') assertRoomForLesson(lesson.project);
    res.json(db.updateLesson(lesson.id, { text: body.text === undefined ? undefined : lessonText(body.text), status: body.status }));
  });

  // --- Replays: the same ticket done again another way (human: the board key) ----

  app.post('/api/items/:id/replay', (req, res) => {
    const item = existingItem(req);
    const { run_model = '', run_tool = '' } = itemFields({ run_model: bodyOf(req).model ?? '', run_tool: bodyOf(req).tool ?? '' }, { partial: true });
    res.status(201).json(db.replayItem(item.id, { run_model, run_tool }));
  });

  // An item beside its replays: what each one took, so that models, tools and pipelines can be told apart by their results.
  app.get('/api/items/:id/compare', (req, res) => {
    const item = existingItem(req);
    res.json(
      db.replayFamily(item.id).map((entry) => {
        const runs = db.listRuns(entry.id);
        const models = [...new Set(runs.map((run) => [run.tool && run.tool !== 'aider' ? run.tool : '', run.model].filter(Boolean).join(' ')).filter(Boolean))];
        return {
          id: entry.id,
          title: entry.title,
          status: entry.status,
          replay_of: entry.replay_of,
          run_model: entry.run_model,
          run_tool: entry.run_tool,
          models,
          runs: runs.length,
          seconds: runs.reduce((sum, run) => sum + (run.seconds ?? 0), 0),
          sent_back: runs.filter((run) => run.outcome === 'sent_back').length,
          failed: runs.filter((run) => run.outcome === 'failed').length,
          unresolved: entry.pipeline_unresolved,
          ...db.itemSpend(entry.id).total,
        };
      }),
    );
  });

  // --- Plans: a goal broken down into tickets (human: the board key) ------------

  function existingPlan(req) {
    const plan = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getPlan(Number(req.params.id)) : undefined;
    if (!plan) throw new HttpError(404, `There is no plan ${String(req.params.id).slice(0, 20)}`);
    return plan;
  }

  app.get('/api/plans', (req, res) => {
    res.json(db.listPlans({ project: typeof req.query.project === 'string' ? req.query.project : undefined }));
  });

  app.post('/api/plans', async (req, res) => {
    const body = bodyOf(req);
    const goal = requiredText(body.goal, 'goal', MAX_GOAL);
    const project = await projectFor(body);
    // The agent that writes the tickets has to read the project, so there must be one.
    if (project === '') throw new HttpError(422, 'A plan needs a project: choose the project the tickets are for.');
    res.status(201).json(db.createPlan({ project, goal }));
  });

  app.get('/api/plans/:id', (req, res) => {
    res.json(existingPlan(req));
  });

  // Turns the proposal into Backlog items. `skip` lists the positions (from 1) of proposed tickets to leave out.
  app.post('/api/plans/:id/accept', (req, res) => {
    const plan = existingPlan(req);
    const skip = bodyOf(req).skip ?? [];
    if (!Array.isArray(skip) || skip.some((position) => !Number.isInteger(position) || position < 1 || position > plan.tickets.length)) {
      throw new HttpError(422, `skip must list positions of proposed tickets (1 to ${plan.tickets.length})`);
    }
    if (plan.status !== 'ready') throw new HttpError(409, `Plan ${plan.id} is ${plan.status}. Tickets can only be created from a plan that is ready.`);
    const wanted = withoutTickets(plan.tickets, skip);
    if (wanted.length === 0) throw new HttpError(422, 'Every proposed ticket is left out, so there is nothing to create. Discard the plan instead.');
    const items = db.acceptPlan(plan.id, wanted);
    if (!items) throw new HttpError(409, `Plan ${plan.id} is no longer ready.`);
    res.status(201).json(items);
  });

  app.post('/api/plans/:id/retry', (req, res) => {
    const plan = existingPlan(req);
    if (!db.retryPlan(plan.id)) throw new HttpError(409, `Plan ${plan.id} is ${plan.status}. Only a plan that failed can be written again.`);
    res.json(db.getPlan(plan.id));
  });

  app.delete('/api/plans/:id', (req, res) => {
    const plan = existingPlan(req);
    if (!db.discardPlan(plan.id)) throw new HttpError(409, `Plan ${plan.id} is ${plan.status} already.`);
    res.status(204).end();
  });

  // --- Harness control (human: the board key) ---------------------------------

  app.get('/api/harness', (req, res) => {
    res.json(harness.view());
  });

  app.post('/api/harness/start', async (req, res) => {
    res.json(await harness.start());
  });

  app.post('/api/harness/stop', async (req, res) => {
    res.json(await harness.stop());
  });

  app.post('/api/harness/auto-start', (req, res) => {
    res.json(harness.setAutoStart(bodyOf(req).enabled));
  });

  app.get('/api/harness/config', async (req, res) => {
    res.json(await harness.getConfig());
  });

  app.patch('/api/harness/config', async (req, res) => {
    res.json(await harness.setConfig(bodyOf(req)));
  });

  app.post('/api/harness/repos', async (req, res) => {
    res.status(201).json(await harness.createRepo(bodyOf(req)));
  });

  app.post('/api/harness/notify-test', async (req, res) => {
    res.json(await harness.testNotification());
  });

  app.get('/api/harness/pipeline', (req, res) => {
    res.json(loadPipeline(db));
  });

  app.put('/api/harness/pipeline', (req, res) => {
    const { steps, max_returns, questions, general_prompt } = bodyOf(req);
    // steps: null puts the built-in default pipeline (and its send-back limit) back.
    const stored = steps === null ? '' : JSON.stringify({ steps: validatePipeline(steps), max_returns: validateMaxReturns(max_returns), questions: validateQuestions(questions), general_prompt: validateGeneralPrompt(general_prompt) });
    db.setSetting('harness_pipeline', stored);
    res.json(loadPipeline(db));
  });

  app.get('/api/harness/stats', (req, res) => {
    const project = typeof req.query.project === 'string' ? req.query.project : undefined;
    res.json({ project: project ?? null, ...runStats(db.listEndedRuns({ project }), loadPipeline(db, project ?? '').steps) });
  });

  app.get('/api/harness/logs', async (req, res) => {
    const tail = req.query.tail === undefined ? 200 : Number(req.query.tail);
    if (!Number.isInteger(tail) || tail < 1 || tail > 5000) throw new HttpError(422, 'tail must be an integer between 1 and 5000');
    // slot: which of the harness containers, when several run side by side (see `workers` in GET /api/harness).
    const slot = req.query.slot === undefined ? undefined : Number(req.query.slot);
    if (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot > 63)) throw new HttpError(422, 'slot must be the number of a harness container (0 = the first)');
    res.type('text/plain').send(await harness.logs(tail, slot));
  });

  // --- Agent endpoints (bearer token) -----------------------------------------

  app.use('/api/agent', (req, res, next) => {
    const presented = bearerOf(req);
    if (!presented || !timingSafeEqual(sha256(presented), expectedToken)) {
      res.set('WWW-Authenticate', 'Bearer');
      throw new HttpError(401, 'Missing or invalid agent token. Send "Authorization: Bearer <AGENT_TOKEN>".');
    }
    next();
  });

  app.get('/api/agent/instructions', (req, res) => {
    res.type('text/plain').send(readFileSync(join(ROOT, 'AGENT_API.md'), 'utf8'));
  });

  app.get('/api/agent/next', (req, res) => {
    const item = db.nextItem();
    if (!item) return res.status(204).end();
    res.json(item);
  });

  app.get('/api/agent/items', (req, res) => {
    res.json(db.listItems({ status: statusFilter(req.query.status), byPriority: true }));
  });

  app.get('/api/agent/items/:id', (req, res) => {
    res.json(db.getItemDetail(existingItem(req).id));
  });

  // The agent can look at what the human attached; adding and removing attachments is the human's.
  app.get('/api/agent/items/:id/attachments/:attachment', sendAttachment);

  // A picture the harness took of the running app in a screenshot step. The agent can add these, and only these:
  // images, while it works on the item, a limited number, and a repeated step replaces its earlier pictures.
  app.post('/api/agent/items/:id/screenshots', express.raw({ type: () => true, limit: MAX_SCREENSHOT_BYTES }), (req, res) => {
    const item = existingItem(req);
    const data = req.body;
    const step = Number(req.query.step);
    if (!Number.isInteger(step) || step < 0 || step > 99) throw new HttpError(422, 'step is required: the index of the pipeline step that took the picture');
    if (!Buffer.isBuffer(data) || data.length === 0) throw new HttpError(422, 'The request body must be the picture itself: a PNG or JPEG image.');
    const kind = sniffMedia(data);
    if (!kind || !['image/png', 'image/jpeg'].includes(kind.mime)) throw new HttpError(422, 'A screenshot must be a PNG or JPEG image.');
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Screenshots can only be added while it is "In Progress".`);
    if (req.query.fresh === '1') db.clearScreenshots(item.id, step);
    if (db.countAttachments(item.id, 'agent') >= MAX_SCREENSHOTS) throw new HttpError(409, `Item #${item.id} already has ${MAX_SCREENSHOTS} screenshots.`);
    const name = attachmentName(typeof req.query.name === 'string' ? req.query.name : '', kind.ext, 'screenshot');
    res.status(201).json(db.addAttachment(item.id, { name, mime: kind.mime, data, source: 'agent', step }, item.claimed_by ?? 'agent'));
  });

  app.post('/api/agent/items/:id/claim', (req, res) => {
    const item = existingItem(req);
    const agent = agentName(bodyOf(req).agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status === 'To Do' && item.blockers_open.length > 0) {
      throw new HttpError(409, `Item #${item.id} cannot be claimed yet: it is blocked by ${item.blockers_open.map((id) => `#${id}`).join(', ')}, which must be Done first. Poll for the next item.`);
    }
    // A rejected ticket may start at a later step than the first; the pipeline may have become shorter since.
    const step = startStep(loadPipeline(db, item.project).steps, item.resume_step);
    if (checkTransition('agent', item.status, 'In Progress') || !db.claimItem(item.id, agent, { step })) {
      const holder = item.claimed_by ? ` and claimed by "${item.claimed_by}"` : '';
      throw new HttpError(409, `Item #${item.id} cannot be claimed: it is in "${item.status}"${holder}. Agents can only claim unclaimed items in "To Do".`);
    }
    res.json(db.getItemDetail(item.id));
  });

  app.post('/api/agent/items/:id/comment', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const text = requiredText(body.body, 'body');
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status === 'Backlog' || item.status === 'Done') {
      throw new HttpError(409, `Agents may not comment on items in "${item.status}".`);
    }
    res.status(201).json(db.addComment(item.id, author, text));
  });

  app.post('/api/agent/items/:id/suggestions', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const title = singleLine(requiredText(body.title, 'title', MAX_TITLE), 'title', MAX_TITLE);
    const description = optionalText(body.description, 'description', MAX_SUGGESTION_TEXT)?.trim() ?? '';
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Follow-up work can only be suggested while working on an item that is "In Progress".`);
    if (db.pendingSuggestionsOf(item.id) >= MAX_SUGGESTIONS_PER_ITEM) {
      throw new HttpError(409, `Item #${item.id} already has ${MAX_SUGGESTIONS_PER_ITEM} suggestions waiting for the human. Suggest no more for now.`);
    }
    const suggestion = db.addSuggestion(item, { title, description, author });
    // A title the project already has, as a ticket or as an earlier suggestion, is not stored again.
    if (!suggestion) return res.json({ stored: false, reason: `The project already has a ticket or a suggestion titled "${title}".` });
    res.status(201).json({ stored: true, suggestion });
  });

  // The agent proposes a lesson: a rule it had to learn on this item that will hold for later ones. The human decides.
  app.post('/api/agent/items/:id/lessons', (req, res) => {
    const item = existingItem(req);
    const text = requiredText(bodyOf(req).text, 'text', MAX_LESSON).replace(/\s+/g, ' ');
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". A lesson can only be proposed while working on an item that is "In Progress".`);
    if (db.pendingLessonsOf(item.id) >= MAX_PENDING_LESSONS_PER_ITEM) throw new HttpError(409, `Item #${item.id} already has ${MAX_PENDING_LESSONS_PER_ITEM} lessons waiting for the human. Propose no more for now.`);
    const lesson = db.addLesson({ project: item.project, text, source: 'agent', item_id: item.id, status: 'pending' });
    if (!lesson) return res.json({ stored: false, reason: 'The project has that lesson already, or the human turned it down before.' });
    return res.status(201).json({ stored: true, lesson });
  });

  app.post('/api/agent/items/:id/question', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const question = requiredText(body.question, 'question');
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". A question can only be asked about an item that is "In Progress".`);
    assertNotWaiting(item);
    const { steps } = loadPipeline(db, item.project);
    // step: which step asks, where the ticket is on several at once. Otherwise it is the one the ticket is on.
    const beside = stagesOf(steps)[stageOf(steps, item.pipeline_step ?? 0)]?.steps ?? [];
    const step = Number.isInteger(body.step) && beside.includes(body.step) ? body.step : (item.pipeline_step ?? 0);
    const where = item.pipeline_step !== null && step < steps.length ? `Step ${step + 1}/${steps.length} · ${steps[step].name} · ` : '';
    if (!db.askQuestion(item.id, author, `**${where}QUESTION for the human**\n\n${question}`)) {
      throw new HttpError(409, `Item #${item.id} is no longer "In Progress".`);
    }
    db.noteRunOutcome(item.id, 'question', beside.length > 1 ? step : null);
    harness.notify('question', item, `Ticket #${item.id} "${item.title}" needs your answer: ${question.slice(0, 300)}`);
    res.json(db.getItemDetail(item.id));
  });

  // What the coding tool used in the harness run that is under way for the item. Reported once per run, whatever its outcome.
  app.post('/api/agent/items/:id/usage', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const whole = (name) => {
      if (!Number.isInteger(body[name]) || body[name] < 0 || body[name] > MAX_TOKENS) throw new HttpError(422, `${name} is required: a whole number of tokens, 0 or more`);
      return body[name];
    };
    const usage = { tokens_sent: whole('tokens_sent'), tokens_received: whole('tokens_received'), cost_usd: null };
    if (body.cost_usd !== undefined && body.cost_usd !== null) {
      if (typeof body.cost_usd !== 'number' || !Number.isFinite(body.cost_usd) || body.cost_usd < 0 || body.cost_usd > MAX_BUDGET_USD) throw new HttpError(422, 'cost_usd must be an amount in US dollars, 0 or more (or left out if the price is not known)');
      usage.cost_usd = body.cost_usd;
    }
    // recorded: false if no harness run is under way for the item (an agent that was not started by BotTheBuilder).
    // step: which of the item's runs this is about, where several are under way (steps side by side).
    res.json({ recorded: db.noteRunUsage(item.id, usage, Number.isInteger(body.step) && body.step >= 0 ? body.step : null) });
  });

  // The agent hands in the summary it wrote of the older comments; from then on it is given to the model in their place.
  app.post('/api/agent/items/:id/digest', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    const summary = requiredText(body.summary, 'summary', MAX_DIGEST);
    if (!Number.isInteger(body.upto) || body.upto < 1) throw new HttpError(422, 'upto is required: the id of the last comment the summary covers');
    const actor = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') throw new HttpError(409, `Item #${item.id} is in "${item.status}". Its conversation can only be summarised while working on it ("In Progress").`);
    const stored = db.setDigest(item.id, { summary, upto: body.upto }, actor);
    if (!stored) throw new HttpError(422, `upto must be the id of a comment of item #${item.id}, and not lie before what the summary there is covers`);
    res.json({ stored: true, digest: stored.digest });
  });

  // A plan as the agent that writes its tickets needs it: the goal, and the tickets the project already has.
  app.get('/api/agent/plans/:id', (req, res) => {
    const plan = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getPlan(Number(req.params.id)) : undefined;
    if (!plan) throw new HttpError(404, `There is no plan ${req.params.id.slice(0, 20)}`);
    const existing = db
      .listItems({ project: plan.project })
      .filter((item) => item.status !== 'Done')
      .slice(0, 100)
      .map((item) => ({ id: item.id, title: item.title, status: item.status }));
    res.json({ id: plan.id, project: plan.project, goal: plan.goal, status: plan.status, existing });
  });

  // The agent hands in its proposal, or says why there is none. Either way the plan stops being written.
  app.post('/api/agent/plans/:id/result', (req, res) => {
    const plan = /^[1-9]\d{0,14}$/.test(req.params.id) ? db.getPlan(Number(req.params.id)) : undefined;
    if (!plan) throw new HttpError(404, `There is no plan ${req.params.id.slice(0, 20)}`);
    const body = bodyOf(req);
    const usage = body.usage && typeof body.usage === 'object' ? body.usage : {};
    const whole = (value) => (Number.isInteger(value) && value >= 0 && value <= MAX_TOKENS ? value : null);
    const used = { tokens_sent: whole(usage.tokens_sent), tokens_received: whole(usage.tokens_received), cost_usd: typeof usage.cost_usd === 'number' && usage.cost_usd >= 0 && usage.cost_usd <= MAX_BUDGET_USD ? usage.cost_usd : null };
    let outcome;
    if (body.error !== undefined) outcome = { error: requiredText(body.error, 'error', 20_000) };
    else {
      try {
        outcome = { tickets: planTickets(body.tickets) };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        // A proposal that cannot be used is the plan's failure, said in the plan, not an error for the agent to deal with.
        outcome = { error: `The agent's proposal could not be used: ${err.message}.` };
      }
    }
    if (!db.finishPlan(plan.id, { ...outcome, usage: used })) throw new HttpError(409, `Plan ${plan.id} is ${plan.status}: it is not being written, so no result is taken for it.`);
    res.json(db.getPlan(plan.id));
  });

  app.get('/api/agent/pipeline', (req, res) => {
    // ?project= gives the pipeline for tickets of that project, which may have its own.
    const project = typeof req.query.project === 'string' ? req.query.project : '';
    const { steps, max_returns, questions, general_prompt } = loadPipeline(db, project);
    // lessons: what the project has learned from rejected work. They hold in every step, like the general instructions.
    res.json({ steps, max_returns, questions, general_prompt, lessons: db.activeLessons(project) });
  });

  app.post('/api/agent/items/:id/step', (req, res) => {
    const item = existingItem(req);
    const body = bodyOf(req);
    if (!Number.isInteger(body.step) || body.step < 0) throw new HttpError(422, 'step is required: the index (0 = first) of the pipeline step that was run');
    const result = body.result ?? 'done';
    if (!['done', 'send_back'].includes(result)) throw new HttpError(422, 'result must be "done" or "send_back"');
    const output = requiredText(body.output, 'output');
    const author = body.agent === undefined ? (item.claimed_by ?? 'agent') : agentName(body.agent);
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status !== 'In Progress') {
      throw new HttpError(409, `Item #${item.id} is in "${item.status}". Pipeline steps can only be reported while it is "In Progress".`);
    }
    const { steps, max_returns } = loadPipeline(db, item.project);
    const current = item.pipeline_step ?? 0;
    const step = body.step;
    const stages = stagesOf(steps);
    const number = stageOf(steps, current);
    const stage = stages[number];
    if (!stage || !stage.steps.includes(step)) {
      throw new HttpError(409, `Item #${item.id} is at pipeline step ${current + 1} of ${steps.length}; step ${step + 1} cannot be reported now.`);
    }
    const alone = stage.steps.length === 1;
    // A ticket that waits for an answer takes no report from the step that asked. Steps beside it may still hand in theirs.
    if (alone) assertNotWaiting(item);
    if (item.stage_done[step] !== undefined) {
      throw new HttpError(409, `Step ${step + 1} of item #${item.id} has been reported already. The ticket waits for the steps that run side by side with it.`);
    }
    const exits = stageExits(steps)[number];
    if (result === 'send_back' && exits.back < 0) {
      throw new HttpError(409, `Step ${step + 1} of the pipeline has no step before it that the ticket could be sent back to.`);
    }
    const called = (target) => `step ${stages[target].first + 1} (${steps[stages[target].first].name})`;
    const title = `Step ${step + 1}/${steps.length} · ${steps[step].name}`;

    // The ticket leaves the stage when all its steps have reported. If one of them is not satisfied it goes where
    // "not satisfied" leads: back to an earlier step as long as the limit of send-backs allows, or on to a later
    // one, which is not a send-back. Past the limit the ticket moves on as if satisfied, marked unresolved, so that
    // it reaches the human instead of looping forever.
    const outcome = db.reportStep(item.id, { first: stage.first, steps: stage.steps, step, result, author }, (results, complete) => {
      if (!complete) return { body: `**${title}${result === 'send_back' ? ' · NOT SATISFIED' : ''}**\n\n${output}` };
      const failed = stage.steps.filter((index) => results[index] === 'send_back');
      const backward = failed.length > 0 && exits.back < number;
      const sentBack = backward && item.pipeline_returns < max_returns;
      const onward = failed.length > 0 && !backward; // "not satisfied" leads to a later step
      const limitReached = backward && !sentBack;
      const to = sentBack || onward ? exits.back : exits.done;
      const next = to === 'end' ? steps.length : stages[to].first;
      const skipped = !sentBack && !onward && exits.doneChosen;
      let said = '';
      if (sentBack) said = ` · sent back to ${called(to)}, send-back ${item.pipeline_returns + 1} of ${max_returns}`;
      else if (onward) said = ` · not satisfied: on to ${called(to)}`;
      else if (limitReached) said = ` · NOT SATISFIED, but the limit of ${max_returns} send-backs is used up: moving on`;
      else if (skipped) said = to === 'end' ? ' · satisfied: the remaining steps are skipped' : ` · satisfied: on to ${called(to)}`;
      const move = { next, returned: sentBack, unresolved: limitReached, onward, to };
      if (alone) return { body: `**${title}${said}**\n\n${output}`, ...move };
      // Several steps side by side: each has said its own; what follows from all of them together is said once.
      const names = (list) => list.map((index) => `"${steps[index].name}"`).join(', ');
      const range = `Steps ${stage.steps[0] + 1} to ${stage.steps.at(-1) + 1} ran side by side`;
      let note = null;
      if (failed.length > 0) {
        note = `**${range}${said}**\n\nNot satisfied: ${names(failed)}.${sentBack || onward ? ' Their comments above say what has to be put right: address every point of each of them.' : ''}`;
      } else if (skipped) {
        note = `**${range}${said}**`;
      }
      return { body: `**${title}${result === 'send_back' ? ' · NOT SATISFIED' : ''}**\n\n${output}`, note, ...move };
    });
    if (!outcome) throw new HttpError(409, `Item #${item.id} is no longer at pipeline step ${step + 1}.`);
    // What the run of this step is recorded as: it sent the ticket back if it was not satisfied and that counts.
    const wouldReturn = result === 'send_back' && (exits.back > number || item.pipeline_returns < max_returns);
    db.noteRunOutcome(item.id, wouldReturn ? 'sent_back' : 'done', alone ? null : step);
    res.json({
      ...db.getItemDetail(item.id),
      // stage_waiting: the step is taken, and the ticket waits for the steps beside it before it moves.
      stage_waiting: !outcome.complete,
      pipeline_done: outcome.complete && outcome.next >= steps.length,
      sent_back: outcome.complete && outcome.returned,
      moved_on: outcome.complete && Boolean(outcome.onward),
      limit_reached: outcome.complete && outcome.unresolved,
    });
  });

  app.post('/api/agent/items/:id/review', (req, res) => {
    const item = existingItem(req);
    const review = reviewPayload(bodyOf(req));
    assertNotArchived(item, AGENT_ARCHIVED_HINT);
    if (item.status === 'In Progress') assertNotWaiting(item);
    if (checkTransition('agent', item.status, 'Review') || !db.submitReview(item.id, review)) {
      throw new HttpError(409, `Item #${item.id} cannot be submitted for review: it is in "${item.status}". Agents can only submit items that are "In Progress".`);
    }
    // Note that an agent's work is waiting on this ticket's branch, in its project's repository.
    db.recordWork(item.id, item.project);
    db.noteRunOutcome(item.id, 'done');
    harness.notify('review', item, `Ticket #${item.id} "${item.title}" is ready for your review.`);
    // A project that delivers by pull request has the branch pushed and the pull request opened now; nobody waits for it.
    harness.publishLater(db.getItem(item.id));
    res.json(db.getItemDetail(item.id));
  });

  // --- Static UI, 404 and errors ----------------------------------------------

  app.use(express.static(join(ROOT, 'public')));

  app.use((req, res) => {
    res.status(404).json({ error: `Not found: ${req.method} ${req.path}` });
  });

  // Express recognises error handlers by their four parameters.
  app.use((err, req, res, next) => {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    // Errors raised on purpose carry a message meant for the caller. Anything
    // else that ends up as a 5xx is a bug: log it and say nothing specific.
    const unexpected = status >= 500 && !(err instanceof HttpError);
    if (unexpected) console.error(err);
    let message = err.message;
    if (unexpected) message = 'Internal server error';
    else if (err.type === 'entity.parse.failed') message = 'Request body is not valid JSON';
    else if (err.type === 'entity.too.large') {
      // Three parsers have a limit, and the error says whose it was: an attachment, a screenshot, or a JSON body.
      if (err.limit === MAX_VIDEO_BYTES) message = `The file is too large: at most ${MAX_VIDEO_BYTES / 1024 / 1024} MB for a video and ${MAX_IMAGE_BYTES / 1024 / 1024} MB for an image.`;
      else if (err.limit === MAX_SCREENSHOT_BYTES) message = `The screenshot is too large: at most ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB.`;
      else message = `The request body is too large: at most ${MAX_JSON_BYTES / 1024 / 1024} MB of JSON.`;
    }
    // conflict: true marks a merge refused because of conflicts, which the board offers to hand back to the agent.
    // locked: true marks an answer that only the board key changes, so that the board can ask for it.
    res.status(status).json({ error: message, ...(err.conflict === true ? { conflict: true } : {}), ...(err.locked === true ? { locked: true } : {}) });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Startup (only when run directly: `node server.js` / `npm start`)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8000);
  const dbPath = process.env.DB_PATH || './data.db';
  const db = openDb(dbPath);
  const { token, source } = resolveToken(db, process.env.AGENT_TOKEN);
  const board = resolveBoardKey(db, process.env.BOARD_KEY);
  const launcherUrl = process.env.LAUNCHER_URL;
  const harness = createHarnessControl({
    db,
    token,
    launcher: launcherUrl ? launcherClient(launcherUrl) : undefined,
    localhostAlias: process.env.LOCALHOST_ALIAS || '',
    defaultLlmUrl: process.env.LLM_URL || '',
    // Where the GitHub API is, for those whose GitHub is not github.com.
    githubApi: process.env.GITHUB_API_URL || undefined,
  });
  if (launcherUrl) {
    setInterval(() => harness.tick().catch((err) => console.error(err)), HARNESS_TICK_MS).unref();
  }

  const server = createApp({ db, token, harness, boardKey: board.key }).listen(port, host, (err) => {
    if (err) throw err;
    console.log(`BotTheBuilder listening on http://${host}:${port} (database: ${dbPath})`);
    if (source === 'env') console.log('Agent token: using AGENT_TOKEN from the environment');
    else console.log(`Agent token (${source === 'generated' ? 'newly generated and ' : ''}stored in the database): ${token}`);
    console.log(launcherUrl ? `Harness launcher: ${launcherUrl}` : 'Harness launcher: not configured (LAUNCHER_URL is not set)');
    if (board.key === null) console.log('Board key: off (BOARD_KEY=off). Anything that can reach this server can act as the human.');
    else {
      // Printed on every start, like the agent token: the log is where the human finds it again.
      console.log(`Board key (${board.source === 'env' ? 'from BOARD_KEY' : 'stored in the database'}): ${board.key}`);
      console.log(`Open the board with this link once per browser: ${unlockLink(port, board.key)}`);
    }
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      server.closeAllConnections();
    });
  }
}
