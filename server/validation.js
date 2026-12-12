// What a request may send: the error that becomes an HTTP answer, the checks of single fields, and the checks of
// what is made of them (an item's fields, an agent's name, a review, an attachment, the tickets of a plan).
import { FORMER_AUTHOR, STATUSES } from '../db.js';
import { MAX_AGENT_NAME, MAX_ATTACHMENT_NAME, MAX_BLOCKERS, MAX_TEXT, MAX_TITLE, MODEL_NAME, TOOLS } from './constants.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Request helpers and validation
// ---------------------------------------------------------------------------

export function bodyOf(req) {
  const body = req.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

export function requiredText(value, name, max = MAX_TEXT) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(422, `${name} is required and must be a non-empty string`);
  if (value.length > max) throw new HttpError(422, `${name} must be at most ${max} characters`);
  return value.trim();
}

export function optionalText(value, name, max = MAX_TEXT) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(422, `${name} must be a string`);
  if (value.length > max) throw new HttpError(422, `${name} must be at most ${max} characters`);
  return value;
}

export function optionalIndex(value) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new HttpError(422, 'position must be a non-negative integer (0 = top of the column)');
  return value;
}

export function singleLine(value, name, max, pattern) {
  if (typeof value !== 'string' || value.length > max || /[\0\r\n]/.test(value)) throw new HttpError(422, `${name} must be a single line of at most ${max} characters`);
  const text = value.trim();
  if (pattern && !pattern.test(text)) throw new HttpError(422, `${name} contains characters that are not allowed`);
  return text;
}

export function itemFields(body, { partial }) {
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
export function agentName(value) {
  const name = requiredText(value, 'agent', MAX_AGENT_NAME);
  if (!AGENT_NAME.test(name)) throw new HttpError(422, 'agent must consist of letters (A-Z, a-z), digits, dots, underscores and hyphens only, for example "claude-1"');
  if (RESERVED_NAMES.includes(name.toLowerCase())) throw new HttpError(422, `agent must not be "${name}": that name is reserved for the human and for the board itself`);
  return name;
}

// ?archived= on the human item list: false (default) hides archived items,
// true returns only archived items, all returns both.
export function archivedFilter(value) {
  const modes = { false: 'active', true: 'only', all: 'all' };
  if (value === undefined) return 'active';
  if (!Object.hasOwn(modes, value)) throw new HttpError(422, 'archived must be one of: false, true, all');
  return modes[value];
}

export function statusFilter(value) {
  if (value === undefined) return undefined;
  if (!STATUSES.includes(value)) throw new HttpError(422, `status must be one of: ${STATUSES.join(', ')}`);
  return value;
}

/** Validates the review payload, including the mandatory docs checklist. */
/** The full id of a git commit, as git prints it: SHA-1 or SHA-256, lower case. */
export const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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
  // head: the commit the item's branch stands at, so that the human can later be shown what changed since.
  let head = null;
  if (body.head !== undefined && body.head !== null) {
    if (typeof body.head !== 'string' || !COMMIT_ID.test(body.head)) throw new HttpError(422, 'head must be the full id of a commit: 40 (or 64) hexadecimal digits');
    head = body.head;
  }
  return { summary, docs_updated: body.docs_updated, docs_files, docs_skipped_reason, head };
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
export function attachmentName(raw, ext, fallback) {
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
// Plans: a goal broken down into tickets
// ---------------------------------------------------------------------------

export const MAX_GOAL = 20_000;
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
