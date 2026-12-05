// Storage layer: schema, queries and the atomic state-changing operations.
// Uses Node's built-in node:sqlite (synchronous), so every function here runs
// to completion without yielding to another request.
import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const STATUSES = ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'];
// The author the product wrote its own comments under before it was renamed (1.21). `migrate` turns it into
// "BotTheBuilder" at every start, which is why server.js lets no agent use it as its name.
export const FORMER_AUTHOR = 'pm-tool';

const ACTIVITY_TABLE = `
CREATE TABLE IF NOT EXISTS activity (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  actor       TEXT    NOT NULL,
  action      TEXT    NOT NULL
              CHECK (action IN ('created', 'edited', 'status', 'comment', 'archived', 'unarchived')),
  from_status TEXT,
  to_status   TEXT,
  detail      TEXT,
  created_at  TEXT    NOT NULL
)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  title               TEXT    NOT NULL CHECK (length(title) > 0),
  description         TEXT    NOT NULL DEFAULT '',
  acceptance_criteria TEXT    NOT NULL DEFAULT '',
  status              TEXT    NOT NULL DEFAULT 'Backlog'
                      CHECK (status IN ('Backlog', 'To Do', 'In Progress', 'Review', 'Done')),
  priority            INTEGER NOT NULL DEFAULT 3,
  position            INTEGER NOT NULL DEFAULT 0,
  claimed_by          TEXT    CHECK (claimed_by IS NULL OR status = 'In Progress'),
  docs_updated        INTEGER CHECK (docs_updated IN (0, 1)),
  docs_files          TEXT    NOT NULL DEFAULT '[]',
  docs_skipped_reason TEXT,
  created_at          TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL,
  archived_at         TEXT,
  pipeline_step       INTEGER,
  pipeline_returns    INTEGER NOT NULL DEFAULT 0,
  pipeline_unresolved INTEGER NOT NULL DEFAULT 0,
  work_repo           TEXT,
  merged_at           TEXT,
  project             TEXT    NOT NULL DEFAULT '',
  blocked_by          TEXT    NOT NULL DEFAULT '[]',
  question_at         TEXT,
  resume_step         INTEGER,
  assignee            TEXT,
  hold_kind           TEXT,
  hold_reason         TEXT,
  round_run           INTEGER NOT NULL DEFAULT 0,
  budget_grants       INTEGER NOT NULL DEFAULT 0,
  retries             INTEGER NOT NULL DEFAULT 0,
  retry_at            TEXT,
  pull                TEXT,
  github_issue        INTEGER,
  replay_of           INTEGER,
  run_model           TEXT    NOT NULL DEFAULT '',
  run_tool            TEXT    NOT NULL DEFAULT '',
  digest              TEXT,
  digest_upto         INTEGER,
  digest_at           TEXT,
  digest_wanted       INTEGER NOT NULL DEFAULT 0,
  stage_done          TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS items_by_column ON items (status, position);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  author     TEXT    NOT NULL,
  body       TEXT    NOT NULL,
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_by_item ON comments (item_id, id);

${ACTIVITY_TABLE};
CREATE INDEX IF NOT EXISTS activity_by_item ON activity (item_id, id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One row per harness container that was started for an item: which pipeline
-- step it was started for, how long it ran, how it ended, and what it printed.
CREATE TABLE IF NOT EXISTS runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  project    TEXT    NOT NULL DEFAULT '',
  step       INTEGER NOT NULL,
  step_name  TEXT    NOT NULL DEFAULT '',
  step_kind  TEXT    NOT NULL DEFAULT '',
  returns    INTEGER NOT NULL DEFAULT 0,
  agent      TEXT    NOT NULL DEFAULT '',
  model      TEXT    NOT NULL DEFAULT '',
  tool       TEXT    NOT NULL DEFAULT '',
  slot       INTEGER NOT NULL DEFAULT 0,
  started_at TEXT    NOT NULL,
  ended_at   TEXT,
  exit_code  INTEGER,
  outcome    TEXT,
  log        TEXT,
  tokens_sent     INTEGER,
  tokens_received INTEGER,
  cost_usd        REAL
);
CREATE INDEX IF NOT EXISTS runs_by_item ON runs (item_id, id);

-- Images and videos the human attached to an item. The file itself is kept
-- in the row, so that the database stays the only thing to back up.
CREATE TABLE IF NOT EXISTS attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  mime       TEXT    NOT NULL,
  size       INTEGER NOT NULL,
  data       BLOB    NOT NULL,
  created_at TEXT    NOT NULL,
  source     TEXT    NOT NULL DEFAULT 'human',
  step       INTEGER
);
CREATE INDEX IF NOT EXISTS attachments_by_item ON attachments (item_id, id);

-- A goal the human wants broken down into tickets. An agent reads the
-- project and proposes the tickets; the human turns the proposal into
-- Backlog items or discards it. tickets is the proposal as a JSON list.
CREATE TABLE IF NOT EXISTS plans (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  project         TEXT    NOT NULL DEFAULT '',
  goal            TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'running', 'ready', 'failed', 'accepted', 'discarded')),
  tickets         TEXT    NOT NULL DEFAULT '[]',
  error           TEXT,
  slot            INTEGER,
  created_at      TEXT    NOT NULL,
  started_at      TEXT,
  ended_at        TEXT,
  tokens_sent     INTEGER,
  tokens_received INTEGER,
  cost_usd        REAL
);

-- What the human noted on single lines of an item's changes while reviewing.
-- The notes wait here until the item is rejected; then they become part of
-- the rejection comment and are removed.
CREATE TABLE IF NOT EXISTS review_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  path       TEXT    NOT NULL,
  line       INTEGER NOT NULL,
  side       TEXT    NOT NULL DEFAULT 'new' CHECK (side IN ('new', 'old')),
  quote      TEXT    NOT NULL DEFAULT '',
  body       TEXT    NOT NULL,
  created_at TEXT    NOT NULL
);

-- What a project has learned from tickets that were rejected or sent back:
-- short rules that every model step of that project is given from then on.
-- The human writes them (active at once); an agent can propose one (pending).
CREATE TABLE IF NOT EXISTS lessons (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project    TEXT    NOT NULL DEFAULT '',
  text       TEXT    NOT NULL,
  source     TEXT    NOT NULL DEFAULT 'human',
  item_id    INTEGER REFERENCES items (id) ON DELETE SET NULL,
  status     TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'discarded')),
  created_at TEXT    NOT NULL
);

-- Follow-up work an agent proposed while working on an item. The human turns
-- a suggestion into a ticket or discards it; either way the row stays, so
-- that the same thing is not suggested again.
CREATE TABLE IF NOT EXISTS suggestions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER REFERENCES items (id) ON DELETE SET NULL,
  project     TEXT    NOT NULL DEFAULT '',
  title       TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  author      TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'discarded')),
  created_at  TEXT    NOT NULL
);
`;

// The output of this many of the newest runs is kept; older runs keep their times and outcome only.
const RUN_LOGS_KEPT = 300;

const EDITABLE = ['title', 'description', 'acceptance_criteria', 'priority', 'project', 'blocked_by', 'run_model', 'run_tool'];

// The number of the schema this code works with, kept in the database file as PRAGMA user_version, so that a file
// says which version of the schema it was last brought to. Raise it by one with every upgrade step that is added
// below. The steps do not rely on it: each looks at the actual schema.
export const SCHEMA_VERSION = 1;

// How many of the copies made before an upgrade are kept beside the database. Older ones are deleted.
const BACKUPS_KEPT = 3;
const BACKUP_MARK = '.before-upgrade-';
const DOWNLOAD_MARK = '.download-';

// The columns that were added to a table after it first existed, in the order they were added, with the version
// that added them: [table, column, definition]. A database from before gets each one it lacks.
const ADDED_COLUMNS = [
  ['items', 'archived_at', 'TEXT'], // 1.2
  ['items', 'pipeline_step', 'INTEGER'], // 1.6
  // 1.7: how often the pipeline sent an item back a step, and whether a step was left unsatisfied
  ['items', 'pipeline_returns', 'INTEGER NOT NULL DEFAULT 0'],
  ['items', 'pipeline_unresolved', 'INTEGER NOT NULL DEFAULT 0'],
  // 1.9: where an item's work was done, and when its branch was merged
  ['items', 'work_repo', 'TEXT'],
  ['items', 'merged_at', 'TEXT'],
  ['items', 'project', "TEXT NOT NULL DEFAULT ''"], // 1.10: every item belongs to a project (see FILLS)
  ['items', 'blocked_by', "TEXT NOT NULL DEFAULT '[]'"], // 1.14: the items an item waits for (a JSON list of ids)
  ['items', 'question_at', 'TEXT'], // 1.15: when the agent asked the human a question that is not answered yet
  ['items', 'resume_step', 'INTEGER'], // 1.17: the pipeline step a ticket in To Do starts at when it is claimed
  ['items', 'assignee', 'TEXT'], // 1.24: the agent whose work an item is (see FILLS)
  // 1.24: which agent, with which model, a harness run was done by
  ['runs', 'agent', "TEXT NOT NULL DEFAULT ''"],
  ['runs', 'model', "TEXT NOT NULL DEFAULT ''"],
  ['runs', 'slot', 'INTEGER NOT NULL DEFAULT 0'], // 1.25: which of the harness containers that run side by side
  ['runs', 'tool', "TEXT NOT NULL DEFAULT ''"], // 1.26: the coding tool (aider, claude, custom)
  // 1.27: what a harness run used (tokens, and money where the model has a price), and items that are on
  // hold: set aside by the tool itself (a used-up budget) until the human resumes them. round_run is the last
  // harness run of the item that had ended when it was last claimed: its budget counts the runs after that
  // one. budget_grants is how often the human has given it the budget again since.
  ['runs', 'tokens_sent', 'INTEGER'],
  ['runs', 'tokens_received', 'INTEGER'],
  ['runs', 'cost_usd', 'REAL'],
  ['items', 'hold_kind', 'TEXT'],
  ['items', 'hold_reason', 'TEXT'],
  ['items', 'round_run', 'INTEGER NOT NULL DEFAULT 0'],
  ['items', 'budget_grants', 'INTEGER NOT NULL DEFAULT 0'],
  // 1.28: how often the step an item is on has been tried again after a passing failure, and when the next try is due
  ['items', 'retries', 'INTEGER NOT NULL DEFAULT 0'],
  ['items', 'retry_at', 'TEXT'],
  // 1.30: the pull request an item's work was published as (a JSON object), and the GitHub issue an item was imported from
  ['items', 'pull', 'TEXT'],
  ['items', 'github_issue', 'INTEGER'],
  // 1.31: who attached a file (the human, or the harness: a screenshot of the running app) and, for a
  // screenshot, which pipeline step took it
  ['attachments', 'source', "TEXT NOT NULL DEFAULT 'human'"],
  ['attachments', 'step', 'INTEGER'],
  // 1.32: an item can be a replay of another one, and can name the model and coding tool it is to be done with
  ['items', 'replay_of', 'INTEGER'],
  ['items', 'run_model', "TEXT NOT NULL DEFAULT ''"],
  ['items', 'run_tool', "TEXT NOT NULL DEFAULT ''"],
  // 1.37: steps of a pipeline can run side by side. stage_done says which steps of the stage the item is on have
  // reported, and how: a JSON object of step index -> "done" or "send_back". Empty again once the item moves on.
  ['items', 'stage_done', "TEXT NOT NULL DEFAULT '{}'"],
  // 1.36: the older part of a long conversation can be replaced, for the model, by a summary kept with the item:
  // digest is its text, digest_upto the id of the last comment it covers. digest_wanted: the human asked for one.
  ['items', 'digest', 'TEXT'],
  ['items', 'digest_upto', 'INTEGER'],
  ['items', 'digest_at', 'TEXT'],
  ['items', 'digest_wanted', 'INTEGER NOT NULL DEFAULT 0'],
];

// What the rows that exist already get in a column that has just been added, where the default is not it.
const FILLS = {
  // Items that exist already go to the repository their work was done in, else to the repository that was
  // selected when the upgrade happened.
  'items.project': (db) => {
    let selected = '';
    try {
      selected = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'harness_config'").get()?.value ?? '{}').repo ?? '';
    } catch {
      // No readable settings: existing items stay without a project.
    }
    db.prepare("UPDATE items SET project = COALESCE(NULLIF(work_repo, ''), ?)").run(String(selected));
  },
  // Items that exist already get the agent that holds them or, in Review and Done, the agent that last claimed
  // them, as the activity log tells.
  'items.assignee': (db) => {
    db.exec(`
      UPDATE items SET assignee = COALESCE(claimed_by, (
        SELECT actor FROM activity
         WHERE item_id = items.id AND action = 'status' AND to_status = 'In Progress' AND detail LIKE 'claimed by %'
         ORDER BY id DESC LIMIT 1))
       WHERE status IN ('In Progress', 'Review', 'Done')`);
  },
};

/**
 * What has to be done to a database created by an earlier version: one
 * function per step, in the order they are to be run. Every step is found by
 * looking at the actual schema, column by column, so a current database gives
 * an empty list, and a database that an earlier version left half upgraded
 * (it added the columns of a step one statement at a time) gets the rest.
 */
function upgradeSteps(db) {
  const steps = [];
  const tables = new Map(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all().map((row) => [row.name, row.sql]));
  const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
  for (const [table, column, definition] of ADDED_COLUMNS) {
    // A table that is not there at all is created whole, from SCHEMA.
    if (!tables.has(table) || columnsOf(table).includes(column)) continue;
    steps.push(() => {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      FILLS[`${table}.${column}`]?.(db);
    });
  }

  // 1.21: the product, formerly "PM Tool", is called BotTheBuilder. The
  // comments it wrote itself (on a merge) carried its old name as author.
  const former = tables.has('comments') && tables.has('activity') && db.prepare('SELECT 1 FROM comments WHERE author = ? UNION ALL SELECT 1 FROM activity WHERE actor = ? LIMIT 1').get(FORMER_AUTHOR, FORMER_AUTHOR);
  if (former) {
    steps.push(() => {
      db.prepare("UPDATE comments SET author = 'BotTheBuilder' WHERE author = ?").run(FORMER_AUTHOR);
      db.prepare("UPDATE activity SET actor = 'BotTheBuilder' WHERE actor = ?").run(FORMER_AUTHOR);
    });
  }

  // 1.2: the 'archived' and 'unarchived' activity actions. SQLite cannot
  // change a CHECK constraint in place, so the table is rebuilt with its rows.
  if (tables.has('activity') && !tables.get('activity').includes("'archived'")) {
    steps.push(() => {
      db.exec(`
        ALTER TABLE activity RENAME TO activity_old;
        ${ACTIVITY_TABLE};
        INSERT INTO activity (id, item_id, actor, action, from_status, to_status, detail, created_at)
          SELECT id, item_id, actor, action, from_status, to_status, detail, created_at FROM activity_old;
        DROP TABLE activity_old;
        CREATE INDEX activity_by_item ON activity (item_id, id);
      `);
    });
  }
  return steps;
}

/** Whether `path` names a file on disk (and not a database in memory, which is gone when it is closed). */
const onDisk = (path) => path !== '' && path !== ':memory:' && !path.startsWith('file:');

/**
 * Writes a copy of the database as it is now beside it, named after the
 * moment, and deletes all such copies but the newest few. Called before an
 * upgrade changes anything, so that a faulty upgrade step can be undone by
 * putting the copy back. Throws, with nothing changed, if it cannot be written.
 */
function backupBeforeUpgrade(db, path) {
  const target = `${path}${BACKUP_MARK}${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    rmSync(target, { force: true }); // VACUUM INTO refuses a file that exists
    db.prepare('VACUUM INTO ?').run(target);
  } catch (err) {
    throw new Error(
      `The database ${path} was written by an earlier version and has to be upgraded, but the copy that is made of it first could not be written (${target}): ${err.message}. Nothing was changed. Make room in that folder, or make it writable, and start again.`,
      { cause: err },
    );
  }
  const copies = readdirSync(dirname(path))
    .filter((name) => name.startsWith(`${basename(path)}${BACKUP_MARK}`))
    .sort(); // the names carry the time, so this is oldest first
  for (const name of copies.slice(0, -BACKUPS_KEPT)) rmSync(join(dirname(path), name), { force: true });
}

/**
 * Creates the tables of a new database and upgrades one created by an
 * earlier version, all in one transaction: either the file ends up with the
 * current schema, or (after an error, or if the process is killed half-way)
 * it is exactly as it was and the next start tries again. An existing file
 * that the upgrade will change is copied first (see backupBeforeUpgrade).
 */
function migrate(db, path) {
  const have = new Set(db.prepare('SELECT name FROM sqlite_master').all().map((row) => row.name));
  const steps = upgradeSteps(db);
  // What SCHEMA would add: tables and indexes that came with later versions and need no step of their own.
  const lacking = [...SCHEMA.matchAll(/CREATE (?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].some(([, name]) => !have.has(name));
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (!lacking && steps.length === 0 && version >= SCHEMA_VERSION) return;
  // A file that has tables is somebody's data. Only stamping the version on it changes nothing worth a copy.
  if (have.has('items') && (lacking || steps.length > 0) && onDisk(path)) backupBeforeUpgrade(db, path);
  // Everything used here can be rolled back in SQLite: CREATE, ALTER TABLE, DROP TABLE and PRAGMA user_version.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA);
    for (const step of steps) step();
    // A file from a newer version keeps its higher number.
    if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Opens (and if needed creates) the database and returns the store API. */
export function openDb(path = './data.db') {
  const db = new DatabaseSync(path);
  // The journal mode cannot be changed inside a transaction, so it is set before the upgrade.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db, path);
  // A copy for a download that was never fetched to its end (the server was stopped meanwhile) is of no use.
  if (onDisk(path)) {
    for (const name of readdirSync(dirname(path))) if (name.startsWith(`${basename(path)}${DOWNLOAD_MARK}`)) rmSync(join(dirname(path), name), { force: true });
  }

  const statements = new Map();
  function q(sql) {
    let statement = statements.get(sql);
    if (!statement) statements.set(sql, (statement = db.prepare(sql)));
    return statement;
  }

  function now() {
    return new Date().toISOString();
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function toItem(row) {
    if (!row) return undefined;
    const blocked_by = JSON.parse(row.blocked_by);
    const { digest_upto, digest_at, ...rest } = row;
    return {
      ...rest,
      // The summary that stands in for the older comments when the item is given to a model, or null. Its text
      // (`body`) is part of the item's detail only. upto: the id of the last comment it covers.
      digest: row.digest === null ? null : { upto: digest_upto, created_at: digest_at, chars: row.digest.length },
      digest_wanted: row.digest_wanted === 1,
      // Which steps of the stage the item is on have reported so far (step index -> "done" or "send_back").
      stage_done: JSON.parse(row.stage_done),
      docs_updated: row.docs_updated === null ? null : row.docs_updated === 1,
      docs_files: JSON.parse(row.docs_files),
      pipeline_unresolved: row.pipeline_unresolved === 1,
      // The pull request the item's work was published as, or null: { number, url, repo, state, ci, note, ... }.
      pull: row.pull ? JSON.parse(row.pull) : null,
      attachment_count: q('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ?').get(row.id).n,
      blocked_by,
      // Those of them that are not Done yet. While there is one, the item is blocked: no agent may take it.
      blockers_open: blocked_by.filter((id) => {
        const status = q('SELECT status FROM items WHERE id = ?').get(id)?.status;
        return status !== undefined && status !== 'Done';
      }),
    };
  }

  function logActivity(itemId, actor, action, { from = null, to = null, detail = null } = {}) {
    q(`INSERT INTO activity (item_id, actor, action, from_status, to_status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`).run(itemId, actor, action, from, to, detail, now());
  }

  function insertComment(itemId, author, body) {
    const created_at = now();
    const { lastInsertRowid } = q(
      'INSERT INTO comments (item_id, author, body, created_at) VALUES (?, ?, ?, ?)',
    ).run(itemId, author, body, created_at);
    q('UPDATE items SET updated_at = ? WHERE id = ?').run(created_at, itemId);
    const excerpt = body.length > 120 ? `${body.slice(0, 117)}...` : body;
    logActivity(itemId, author, 'comment', { detail: excerpt });
    return { id: Number(lastInsertRowid), item_id: itemId, author, body, created_at };
  }

  // Puts the item at `index` among the active (not archived) items of its
  // column in its project (end of the column when index is not an integer)
  // and renumbers them 0..n-1. Archived items keep whatever position they had.
  function place(id, status, index) {
    const ids = q(
      `SELECT id FROM items
        WHERE status = ? AND id != ? AND archived_at IS NULL AND project = (SELECT project FROM items WHERE id = ?)
        ORDER BY position, id`,
    )
      .all(status, id, id)
      .map((row) => row.id);
    const at = Number.isInteger(index) ? Math.max(0, Math.min(index, ids.length)) : ids.length;
    ids.splice(at, 0, id);
    ids.forEach((itemId, position) => {
      q('UPDATE items SET position = ? WHERE id = ?').run(position, itemId);
    });
  }

  function getItem(id) {
    return toItem(q('SELECT * FROM items WHERE id = ?').get(id));
  }

  /** The id of an item's newest comment, or 0 if it has none. */
  function lastCommentId(id) {
    return q('SELECT COALESCE(MAX(id), 0) AS id FROM comments WHERE item_id = ?').get(id).id;
  }

  function getComments(id) {
    return q('SELECT * FROM comments WHERE item_id = ? ORDER BY id').all(id).map((row) => ({ ...row }));
  }

  /** Item plus its comment history; `activity: true` also adds the activity log. */
  function getItemDetail(id, { activity = false } = {}) {
    const item = getItem(id);
    if (!item) return undefined;
    item.comments = getComments(id);
    if (item.digest) {
      item.digest.body = q('SELECT digest FROM items WHERE id = ?').get(id).digest;
      item.digest.comments = item.comments.filter((comment) => comment.id <= item.digest.upto).length;
    }
    item.attachments = listAttachments(id);
    if (activity) {
      item.activity = q('SELECT * FROM activity WHERE item_id = ? ORDER BY id')
        .all(id)
        .map((row) => ({ ...row }));
      item.runs = listRuns(id);
      item.spend = itemSpend(id);
      item.notes = listNotes(id); // the human's own, until they are sent with a rejection
    }
    // Every agent that has taken the item, in order: who worked on it, and when each started.
    item.assignments = q(
      "SELECT actor AS agent, created_at AS at FROM activity WHERE item_id = ? AND action = 'status' AND to_status = 'In Progress' AND detail LIKE 'claimed by %' ORDER BY id",
    )
      .all(id)
      .map((row) => ({ ...row }));
    return item;
  }

  /**
   * Board order (position) by default; `byPriority` gives the agent's pick
   * order. `archived` is 'active' (default: archived items are left out),
   * 'only' or 'all'.
   */
  function listItems({ status, byPriority = false, archived = 'active', project } = {}) {
    const where = [];
    const params = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (project !== undefined) {
      where.push('project = ?');
      params.push(project);
    }
    if (archived === 'active') where.push('archived_at IS NULL');
    if (archived === 'only') where.push('archived_at IS NOT NULL');
    const order = byPriority ? 'priority, position, id' : 'position, id';
    return q(`SELECT * FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}`)
      .all(...params)
      .map(toItem);
  }

  /**
   * The To Do item the agent should take next: lowest priority number, then
   * top of the column. Items that wait for another item to be Done are passed
   * over.
   */
  function nextItem() {
    const item = listItems({ status: 'To Do', byPriority: true }).find((candidate) => candidate.blockers_open.length === 0);
    return item ? getItemDetail(item.id) : undefined;
  }

  // New items always go to the bottom of Backlog of their project. Call inside a transaction.
  function insertItem({ title, description = '', acceptance_criteria = '', priority = 3, project = '', blocked_by = [], github_issue = null, replay_of = null, run_model = '', run_tool = '' }, actor) {
    const t = now();
    const { lastInsertRowid } = q(
      `INSERT INTO items (title, description, acceptance_criteria, status, priority, project, blocked_by, github_issue, replay_of, run_model, run_tool, position, created_at, updated_at)
       VALUES (?, ?, ?, 'Backlog', ?, ?, ?, ?, ?, ?, ?,
               (SELECT COALESCE(MAX(position), -1) + 1 FROM items WHERE status = 'Backlog' AND project = ?), ?, ?)`,
    ).run(title, description, acceptance_criteria, priority, project, JSON.stringify(blocked_by), github_issue, replay_of, run_model, run_tool, project, t, t);
    const id = Number(lastInsertRowid);
    logActivity(id, actor, 'created', { to: 'Backlog' });
    return getItem(id);
  }

  function createItem(fields, actor = 'human') {
    return tx(() => insertItem(fields, actor));
  }

  /** Bulk create in one transaction: either every item is created or none. */
  function createItems(list, actor = 'human') {
    return tx(() => list.map((fields) => insertItem(fields, actor)));
  }

  /** Updates the editable fields that actually differ. Returns the item, or undefined if missing. */
  function updateItem(id, fields, actor = 'human') {
    return tx(() => {
      const item = getItem(id);
      if (!item) return undefined;
      // Lists are stored, and compared, as JSON text.
      const stored = (value) => (Array.isArray(value) ? JSON.stringify(value) : value);
      const changed = EDITABLE.filter((key) => fields[key] !== undefined && stored(fields[key]) !== stored(item[key]));
      if (changed.length === 0) return item;
      q(`UPDATE items SET ${changed.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...changed.map((key) => stored(fields[key])),
        now(),
        id,
      );
      // In another project the item joins the bottom of its column there.
      if (changed.includes('project')) place(id, item.status);
      logActivity(id, actor, 'edited', { detail: changed.join(', ') });
      return getItem(id);
    });
  }

  /** Deletes an item. Items that were waiting for it no longer are. */
  function deleteItem(id) {
    return tx(() => {
      for (const row of q("SELECT id, blocked_by FROM items WHERE blocked_by != '[]'").all()) {
        const rest = JSON.parse(row.blocked_by).filter((other) => other !== id);
        if (rest.length !== JSON.parse(row.blocked_by).length) q('UPDATE items SET blocked_by = ? WHERE id = ?').run(JSON.stringify(rest), row.id);
      }
      return q('DELETE FROM items WHERE id = ?').run(id).changes > 0;
    });
  }

  /**
   * Admin (human) move and/or reorder. No workflow rules are checked here;
   * server.js decides whether the move is allowed. Any status change clears
   * claimed_by: only the agent's claim sets it, so it can only be non-null
   * while the item is In Progress. The assignee stays with the item unless it
   * goes back to Backlog or To Do, where it is nobody's until it is claimed.
   *
   * `from`, if given, is the status the caller saw the item in before it
   * went off to wait for something (a merge, an answer from GitHub). The move
   * then happens only if the item is still there, as one conditional UPDATE:
   * if it was moved meanwhile, nothing is changed (no comment either) and the
   * result is false. Returns the item, or undefined if there is none.
   */
  function moveItem(id, to, { actor = 'human', index, comment, resumeStep = null, from } = {}) {
    return tx(() => {
      const item = getItem(id);
      if (!item) return undefined;
      if (from !== undefined && item.status !== from) return false;
      if (item.status !== to) {
        // resumeStep: the pipeline step the item starts at when it is claimed next (only for a move to To Do).
        const { changes } = q(
          `UPDATE items SET status = ?, claimed_by = NULL, pipeline_step = NULL, stage_done = '{}', question_at = NULL, resume_step = ?, updated_at = ?,
                  hold_kind = NULL, hold_reason = NULL, retries = 0, retry_at = NULL,
                  assignee = CASE WHEN ? IN ('Backlog', 'To Do') THEN NULL ELSE assignee END
            WHERE id = ? AND status = ?`,
        ).run(to, resumeStep, now(), to, id, from ?? item.status);
        if (changes === 0) return false;
        const detail = resumeStep ? `to start again at pipeline step ${resumeStep + 1}` : null;
        logActivity(id, actor, 'status', { from: item.status, to, detail });
        place(id, to, index);
      } else if (Number.isInteger(index)) {
        place(id, to, index);
      }
      if (comment) insertComment(id, actor, comment);
      return getItem(id);
    });
  }

  /**
   * Atomic claim (To Do -> In Progress). The single conditional UPDATE is the
   * whole check: whoever changes the row wins, everyone else gets false.
   * `step` is the pipeline step the item starts at (0 unless the human chose
   * another one when sending it back).
   */
  function claimItem(id, agent, { step = 0 } = {}) {
    return tx(() => {
      const { changes } = q(
        `UPDATE items
            SET status = 'In Progress', claimed_by = ?, assignee = ?, updated_at = ?,
                round_run = (SELECT COALESCE(MAX(id), 0) FROM runs WHERE item_id = items.id AND ended_at IS NOT NULL),
                hold_kind = NULL, hold_reason = NULL, budget_grants = 0, retries = 0, retry_at = NULL,
                pipeline_step = ?, stage_done = '{}', pipeline_returns = 0, pipeline_unresolved = 0, question_at = NULL, resume_step = NULL,
                position = (SELECT COALESCE(MAX(position), -1) + 1 FROM items WHERE status = 'In Progress')
          WHERE id = ? AND status = 'To Do' AND claimed_by IS NULL AND archived_at IS NULL`,
      ).run(agent, agent, now(), step, id);
      if (changes === 0) return false;
      logActivity(id, agent, 'status', { from: 'To Do', to: 'In Progress', detail: `claimed by ${agent}` });
      return true;
    });
  }

  /**
   * In Progress -> Review, again as one conditional UPDATE. Stores the docs
   * checklist on the item and the summary as a comment by the claiming agent.
   */
  function submitReview(id, { summary, docs_updated, docs_files, docs_skipped_reason }) {
    return tx(() => {
      const before = getItem(id);
      const { changes } = q(
        `UPDATE items
            SET status = 'Review', claimed_by = NULL, pipeline_step = NULL, stage_done = '{}', question_at = NULL, updated_at = ?, hold_kind = NULL, hold_reason = NULL,
                retries = 0, retry_at = NULL,
                docs_updated = ?, docs_files = ?, docs_skipped_reason = ?,
                position = (SELECT COALESCE(MAX(position), -1) + 1 FROM items WHERE status = 'Review')
          WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL`,
      ).run(now(), docs_updated ? 1 : 0, JSON.stringify(docs_files), docs_skipped_reason, id);
      if (changes === 0) return false;
      const author = before.claimed_by ?? 'agent';
      const detail = docs_updated
        ? `docs updated: ${docs_files.join(', ')}`
        : `docs NOT updated: ${docs_skipped_reason}`;
      logActivity(id, author, 'status', { from: 'In Progress', to: 'Review', detail });
      insertComment(id, author, summary);
      return true;
    });
  }

  /**
   * A step of the stage the item is on reports its result. `first` is the
   * first step of that stage (where the item's pipeline_step stands), `steps`
   * the indexes of all its steps, `step` the one reporting and `result`
   * "done" or "send_back". The stage is left only when all its steps have
   * reported. `decide(results, complete)` words the outcome: it is given the
   * results so far (step index -> result) and whether they are complete, and
   * returns { body } (the step's comment) and, when complete, { next,
   * returned, unresolved, note }: the step the item goes to, whether that
   * counts as a send-back, whether it moved on unsatisfied, and a comment of
   * the board's own to add (or none).
   *
   * One transaction: returns false, changing nothing, if the item is not at
   * that stage any more, the step has reported already, or the item waits
   * for an answer and this report would move it. Otherwise { complete, ...what decide returned }.
   */
  function reportStep(id, { first, steps, step, result, author }, decide) {
    return tx(() => {
      const item = getItem(id);
      const here = item && item.status === 'In Progress' && !item.archived_at && (item.pipeline_step ?? 0) === first;
      if (!here || !steps.includes(step) || item.stage_done[step] !== undefined) return false;
      const results = { ...item.stage_done, [step]: result };
      const complete = steps.every((index) => results[index] !== undefined);
      // While the item waits for the human's answer it does not move: only a step beside the one that asked may still report.
      if (item.question_at && complete) return false;
      const outcome = decide(results, complete);
      insertComment(id, author, outcome.body);
      if (!complete) {
        q('UPDATE items SET stage_done = ?, retries = 0, retry_at = NULL, updated_at = ? WHERE id = ?').run(JSON.stringify(results), now(), id);
        return { complete, ...outcome };
      }
      q(
        `UPDATE items
            SET pipeline_step = ?, stage_done = '{}', pipeline_returns = pipeline_returns + ?, retries = 0, retry_at = NULL,
                pipeline_unresolved = MAX(pipeline_unresolved, ?), updated_at = ?
          WHERE id = ?`,
      ).run(outcome.next, outcome.returned ? 1 : 0, outcome.unresolved ? 1 : 0, now(), id);
      if (outcome.note) insertComment(id, 'BotTheBuilder', outcome.note);
      return { complete, ...outcome };
    });
  }

  /**
   * Notes in which repository an item's work was done ('' = the repository
   * pinned on the host), when it is submitted for review. New work is not
   * merged yet.
   */
  function recordWork(id, repo) {
    q('UPDATE items SET work_repo = ?, merged_at = NULL WHERE id = ?').run(repo, id);
  }

  /** Marks an item's branch as merged into the base branch and says so on the item. */
  function markMerged(id, author, body) {
    return tx(() => {
      q('UPDATE items SET merged_at = ? WHERE id = ?').run(now(), id);
      insertComment(id, author, body);
      return getItem(id);
    });
  }

  /**
   * Archiving hides an item from the board and from the agent without
   * deleting anything: status, claim, comments and activity stay as they are.
   * Already archived: returns the item unchanged.
   */
  function archiveItem(id, actor = 'human') {
    return tx(() => {
      const t = now();
      const { changes } = q('UPDATE items SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL').run(t, t, id);
      if (changes > 0) logActivity(id, actor, 'archived');
      return getItem(id);
    });
  }

  /** Brings an archived item back, at the bottom of the column it was in. */
  function unarchiveItem(id, actor = 'human') {
    return tx(() => {
      const { changes } = q('UPDATE items SET archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL').run(now(), id);
      if (changes > 0) {
        place(id, getItem(id).status);
        logActivity(id, actor, 'unarchived');
      }
      return getItem(id);
    });
  }

  /** Adds a comment. With `answers`, it also ends the item's wait for an answer from the human. */
  function addComment(id, author, body, { answers = false } = {}) {
    return tx(() => {
      const comment = insertComment(id, author, body);
      if (answers) q('UPDATE items SET question_at = NULL WHERE id = ?').run(id);
      return comment;
    });
  }

  /**
   * The agent asks the human a question about an In Progress item: the
   * question becomes a comment, and the item is marked as waiting for the
   * answer. One conditional UPDATE; false if the item is not In Progress, is
   * archived, or is waiting already.
   */
  function askQuestion(id, author, body) {
    return tx(() => {
      const t = now();
      const { changes } = q(
        "UPDATE items SET question_at = ?, updated_at = ? WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL AND question_at IS NULL",
      ).run(t, t, id);
      if (changes === 0) return false;
      insertComment(id, author, body);
      return true;
    });
  }

  // --- Notes on the lines of an item's changes --------------------------------

  /** The notes the human has made on an item's changes and not yet sent, in the order of the files and lines they are on. */
  function listNotes(itemId) {
    return q('SELECT * FROM review_notes WHERE item_id = ? ORDER BY path, line, id').all(itemId).map((row) => ({ ...row }));
  }

  /** Adds a note to a line of an item's changes. Returns the note. */
  function addNote(itemId, { path, line, side, quote, body }) {
    const created_at = now();
    const { lastInsertRowid } = q('INSERT INTO review_notes (item_id, path, line, side, quote, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(itemId, path, line, side, quote, body, created_at);
    return { id: Number(lastInsertRowid), item_id: itemId, path, line, side, quote, body, created_at };
  }

  /** Removes one note of an item. Returns false if the item has no such note. */
  function deleteNote(itemId, id) {
    return q('DELETE FROM review_notes WHERE id = ? AND item_id = ?').run(id, itemId).changes > 0;
  }

  /** Removes all notes of an item: they were sent with a rejection, or the review is over. */
  function clearNotes(itemId) {
    q('DELETE FROM review_notes WHERE item_id = ?').run(itemId);
  }

  // --- Replays ---------------------------------------------------------------

  /**
   * Creates a copy of an item in Backlog, to have the same ticket done again
   * in another way and compare: same text, priority, project and attached
   * files of the human, a title that says it is a replay, and the model and
   * coding tool given (which may be empty, for "as the pipeline says").
   * Returns the new item, or undefined if there is no such item.
   */
  function replayItem(id, { run_model = '', run_tool = '' } = {}) {
    return tx(() => {
      const item = getItem(id);
      if (!item) return undefined;
      const origin = item.replay_of ?? item.id; // a replay of a replay belongs to the same original
      const how = [run_tool, run_model].filter(Boolean).join(', ');
      const copy = insertItem(
        { title: `${item.title} (replay${how ? `: ${how}` : ''})`.slice(0, 200), description: item.description, acceptance_criteria: item.acceptance_criteria, priority: item.priority, project: item.project, replay_of: origin, run_model, run_tool },
        'human',
      );
      q("INSERT INTO attachments (item_id, name, mime, size, data, created_at, source) SELECT ?, name, mime, size, data, ?, 'human' FROM attachments WHERE item_id = ? AND source = 'human' ORDER BY id").run(copy.id, now(), id);
      return getItem(copy.id);
    });
  }

  /** An item together with its replays (or, for a replay, the original and its other replays), oldest first. */
  function replayFamily(id) {
    const item = getItem(id);
    if (!item) return [];
    const origin = item.replay_of ?? item.id;
    return q('SELECT * FROM items WHERE id = ? OR replay_of = ? ORDER BY id').all(origin, origin).map(toItem);
  }

  // --- Lessons ---------------------------------------------------------------

  const toLesson = (row) => (row ? { ...row } : undefined);

  /** The lessons of a project that are in force or waiting for the human's decision, oldest first. */
  function listLessons({ project } = {}) {
    const rows =
      project === undefined
        ? q("SELECT * FROM lessons WHERE status != 'discarded' ORDER BY id").all()
        : q("SELECT * FROM lessons WHERE status != 'discarded' AND project = ? ORDER BY id").all(project);
    return rows.map(toLesson);
  }

  function getLesson(id) {
    return toLesson(q('SELECT * FROM lessons WHERE id = ?').get(id));
  }

  /**
   * Stores a lesson for a project. Returns it, or undefined if the project
   * has the same words already (in force, waiting, or discarded by the human
   * before: what was turned down is not proposed again).
   */
  function addLesson({ project, text, source = 'human', item_id = null, status = 'active' }) {
    return tx(() => {
      if (q('SELECT 1 FROM lessons WHERE project = ? AND lower(text) = lower(?) LIMIT 1').get(project, text)) return undefined;
      const { lastInsertRowid } = q('INSERT INTO lessons (project, text, source, item_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(project, text, source, item_id, status, now());
      return getLesson(Number(lastInsertRowid));
    });
  }

  /** Changes the words or the status of a lesson. Returns it, or undefined if there is none. */
  function updateLesson(id, { text, status }) {
    const lesson = getLesson(id);
    if (!lesson) return undefined;
    q('UPDATE lessons SET text = ?, status = ? WHERE id = ?').run(text ?? lesson.text, status ?? lesson.status, id);
    return getLesson(id);
  }

  /** The words of the lessons that are in force for a project, oldest first: what every model step of it is told. */
  function activeLessons(project) {
    return q("SELECT text FROM lessons WHERE project = ? AND status = 'active' ORDER BY id").all(project).map((row) => row.text);
  }

  /** How many lessons an agent proposed while working on an item are still waiting for the human. */
  function pendingLessonsOf(itemId) {
    return q("SELECT COUNT(*) AS n FROM lessons WHERE item_id = ? AND status = 'pending'").get(itemId).n;
  }

  /** How many proposed lessons wait for the human's decision in each project: { name: n }. */
  function lessonCounts() {
    return Object.fromEntries(q("SELECT project, COUNT(*) AS n FROM lessons WHERE status = 'pending' GROUP BY project").all().map((row) => [row.project, row.n]));
  }

  // --- Pull requests ---------------------------------------------------------

  /**
   * Notes what is known about the pull request of an item: `changes` is
   * merged into what is stored ({ number, url, repo, state, ci, note, review,
   * rejected }). With `comment`, that is posted on the item by `author`.
   * Returns the item.
   */
  function setPull(id, changes, { author = 'BotTheBuilder', comment } = {}) {
    return tx(() => {
      const current = getItem(id);
      if (!current) return undefined;
      q('UPDATE items SET pull = ? WHERE id = ?').run(JSON.stringify({ ...current.pull, ...changes }), id);
      if (comment) insertComment(id, author, comment);
      return getItem(id);
    });
  }

  /** The items in Review whose pull request is open: the ones whose checks and reviews are worth asking GitHub about. */
  function itemsWithOpenPulls() {
    return listItems({ status: 'Review' }).filter((item) => item.pull?.state === 'open');
  }

  /** The numbers of the GitHub issues that items of a project were imported from. */
  function issueNumbers(project) {
    return new Set(q('SELECT github_issue FROM items WHERE project = ? AND github_issue IS NOT NULL').all(project).map((row) => row.github_issue));
  }

  // --- Holds -----------------------------------------------------------------

  /**
   * Puts an In Progress item on hold: the harness sets it aside and works on
   * other items until the human resumes it. `kind` says what kind of reason
   * it is ('budget', 'failed', 'stalled', 'folder' or 'timeout'), `reason` is the sentence shown to the human, and
   * `comment`, if given, is posted on the item by `author`. One conditional
   * UPDATE; false if the item is not In Progress or is on hold already.
   */
  function holdItem(id, kind, reason, { author = 'BotTheBuilder', comment } = {}) {
    return tx(() => {
      const { changes } = q(
        "UPDATE items SET hold_kind = ?, hold_reason = ?, updated_at = ? WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL AND hold_reason IS NULL",
      ).run(kind, reason, now(), id);
      if (changes === 0) return false;
      if (comment) insertComment(id, author, comment);
      return true;
    });
  }

  /**
   * Keeps a summary of the item's conversation up to and including comment `upto`. Undefined if that is not a
   * comment of the item, or lies before what an earlier summary covers.
   */
  function setDigest(id, { summary, upto }, actor) {
    return tx(() => {
      const item = getItem(id);
      const comments = getComments(id);
      const covered = comments.filter((comment) => comment.id <= upto).length;
      if (!item || !comments.some((comment) => comment.id === upto) || upto < (item.digest?.upto ?? 0)) return undefined;
      q('UPDATE items SET digest = ?, digest_upto = ?, digest_at = ?, digest_wanted = 0 WHERE id = ?').run(summary, upto, now(), id);
      logActivity(id, actor, 'edited', { detail: `summarised the first ${covered} of ${comments.length} comments for the model (${summary.length} characters)` });
      return getItem(id);
    });
  }

  /** The human asks for a summary: the harness writes one at the item's next step, however short the conversation. */
  function requestDigest(id) {
    return tx(() => {
      q('UPDATE items SET digest_wanted = 1, updated_at = ? WHERE id = ?').run(now(), id);
      logActivity(id, 'human', 'edited', { detail: 'asked for the conversation to be summarised for the model' });
      return getItem(id);
    });
  }

  /** The human discards the summary (and a request for one): the model is given the whole conversation again. */
  function clearDigest(id) {
    return tx(() => {
      const item = getItem(id);
      if (!item?.digest && !item?.digest_wanted) return undefined;
      q('UPDATE items SET digest = NULL, digest_upto = NULL, digest_at = NULL, digest_wanted = 0, updated_at = ? WHERE id = ?').run(now(), id);
      logActivity(id, 'human', 'edited', { detail: item.digest ? 'discarded the summary of the conversation' : 'withdrew the request for a summary' });
      return getItem(id);
    });
  }

  /**
   * The human takes an item off hold. An item that was held because its
   * budget was used up is given that budget once more. Returns the item, or
   * undefined if it was not on hold.
   */
  function resumeItem(id, actor = 'human') {
    return tx(() => {
      const item = getItem(id);
      if (!item?.hold_reason) return undefined;
      q('UPDATE items SET hold_kind = NULL, hold_reason = NULL, retries = 0, retry_at = NULL, budget_grants = budget_grants + ?, updated_at = ? WHERE id = ?').run(
        item.hold_kind === 'budget' ? 1 : 0,
        now(),
        id,
      );
      logActivity(id, actor, 'edited', { detail: `taken off hold (${item.hold_kind})` });
      return getItem(id);
    });
  }

  /**
   * Notes that the step an In Progress item is on failed in a way that may
   * pass (the model provider had trouble) and is to be tried again at `at`.
   * Returns false if the item is not In Progress or is on hold.
   */
  function scheduleRetry(id, at) {
    return q("UPDATE items SET retries = retries + 1, retry_at = ? WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL AND hold_reason IS NULL").run(at, id).changes > 0;
  }

  /** Forgets every pause before a retry: the human wants work to go on now. */
  function clearRetryTimes() {
    q('UPDATE items SET retry_at = NULL WHERE retry_at IS NOT NULL').run();
  }

  // --- Attachments ----------------------------------------------------------

  /** The files attached to an item, oldest first, without their content. */
  function listAttachments(itemId) {
    return q('SELECT id, item_id, name, mime, size, created_at, source, step FROM attachments WHERE item_id = ? ORDER BY id').all(itemId).map((row) => ({ ...row }));
  }

  /** How many files an item has attached by `source`: 'human', or 'agent' for the harness's screenshots. */
  function countAttachments(itemId, source = 'human') {
    return q('SELECT COUNT(*) AS n FROM attachments WHERE item_id = ? AND source = ?').get(itemId, source).n;
  }

  /**
   * Stores a file with an item and notes it in the activity log. `data` is a
   * Buffer. `source` is 'human', or 'agent' for a screenshot the harness took
   * in pipeline step `step`. Returns the attachment without its content.
   */
  function addAttachment(itemId, { name, mime, data, source = 'human', step = null }, actor = 'human') {
    return tx(() => {
      const t = now();
      const { lastInsertRowid } = q('INSERT INTO attachments (item_id, name, mime, size, data, created_at, source, step) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(itemId, name, mime, data.length, data, t, source, step);
      q('UPDATE items SET updated_at = ? WHERE id = ?').run(t, itemId);
      logActivity(itemId, actor, 'edited', { detail: `attachments (added ${name})` });
      return { id: Number(lastInsertRowid), item_id: itemId, name, mime, size: data.length, created_at: t, source, step };
    });
  }

  /** Removes the screenshots the harness took of an item in one pipeline step, so that a repeated step replaces them. */
  function clearScreenshots(itemId, step) {
    q("DELETE FROM attachments WHERE item_id = ? AND source = 'agent' AND step = ?").run(itemId, step);
  }

  /** One attachment of an item with its content (`data`, a Buffer), or undefined. */
  function getAttachment(itemId, id) {
    const row = q('SELECT * FROM attachments WHERE id = ? AND item_id = ?').get(id, itemId);
    return row ? { ...row, data: Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength) } : undefined;
  }

  /** Removes an attachment. Returns false if the item has no such attachment. */
  function deleteAttachment(itemId, id, actor = 'human') {
    return tx(() => {
      const row = q('SELECT name FROM attachments WHERE id = ? AND item_id = ?').get(id, itemId);
      if (!row) return false;
      q('DELETE FROM attachments WHERE id = ?').run(id);
      q('UPDATE items SET updated_at = ? WHERE id = ?').run(now(), itemId);
      logActivity(itemId, actor, 'edited', { detail: `attachments (removed ${row.name})` });
      return true;
    });
  }

  // --- Harness runs ---------------------------------------------------------

  function toRun(row) {
    const { returns, has_log, ...run } = row;
    // tokens_sent, tokens_received and cost_usd are null where the tool reported none (a test step, or an unknown price).
    const seconds = run.ended_at ? Math.max(0, Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1000)) : null;
    return { ...run, seconds, has_log: has_log === 1 };
  }
  const RUN_COLUMNS = 'id, item_id, project, step, step_name, step_kind, returns, agent, model, tool, slot, started_at, ended_at, exit_code, outcome, tokens_sent, tokens_received, cost_usd, log IS NOT NULL AS has_log';

  /** The harness runs of an item, oldest first, without their output. */
  function listRuns(itemId) {
    return q(`SELECT ${RUN_COLUMNS} FROM runs WHERE item_id = ? ORDER BY id`).all(itemId).map(toRun);
  }

  /** Every harness run that has ended, oldest first, without its output; of one project if `project` is given. */
  function listEndedRuns({ project } = {}) {
    const rows =
      project === undefined
        ? q(`SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at IS NOT NULL ORDER BY id`).all()
        : q(`SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at IS NOT NULL AND project = ? ORDER BY id`).all(project);
    return rows.map(toRun);
  }

  /** Notes that a harness container was started for an item. `returns` is the item's send-back count at that moment. */
  function startRun({ item_id, project, step, step_name, step_kind, returns, agent = '', model = '', tool = '', slot = 0, started_at }) {
    const { lastInsertRowid } = q(
      'INSERT INTO runs (item_id, project, step, step_name, step_kind, returns, agent, model, tool, slot, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(item_id, project, step, step_name, step_kind, returns, agent, model, tool, slot, started_at);
    return Number(lastInsertRowid);
  }

  /**
   * Notes on the run that is under way for an item what the agent has just
   * reported (a step done, a send-back, a question). Recorded when it
   * happens, so that it does not depend on where the item stands by the time
   * the container has exited.
   */
  function noteRunOutcome(itemId, outcome, step = null) {
    // With steps side by side an item has several runs under way: `step` says whose outcome this is.
    if (step === null) q('UPDATE runs SET outcome = ? WHERE item_id = ? AND ended_at IS NULL').run(outcome, itemId);
    else q('UPDATE runs SET outcome = ? WHERE item_id = ? AND step = ? AND ended_at IS NULL').run(outcome, itemId, step);
  }

  /**
   * Notes on the run that is under way for an item what the coding tool used:
   * tokens sent to the model and received from it, and what that cost (null
   * if the tool does not know the model's price). Returns false if no run is
   * under way for the item.
   */
  function noteRunUsage(itemId, { tokens_sent, tokens_received, cost_usd }, step = null) {
    // `step`: which of the item's runs it is, when several are under way (steps side by side). Without it, or if
    // no run is under way for that step, the item's one run.
    const one = step === null ? null : q('SELECT id FROM runs WHERE item_id = ? AND step = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(itemId, step);
    if (one) return q('UPDATE runs SET tokens_sent = ?, tokens_received = ?, cost_usd = ? WHERE id = ?').run(tokens_sent, tokens_received, cost_usd, one.id).changes > 0;
    return q('UPDATE runs SET tokens_sent = ?, tokens_received = ?, cost_usd = ? WHERE item_id = ? AND ended_at IS NULL').run(tokens_sent, tokens_received, cost_usd, itemId).changes > 0;
  }

  const SPEND = 'COUNT(*) AS runs, COALESCE(SUM(tokens_sent), 0) AS tokens_sent, COALESCE(SUM(tokens_received), 0) AS tokens_received, COALESCE(SUM(cost_usd), 0) AS cost_usd';

  /**
   * What the harness runs of an item have used: { total, round }, each with
   * runs, tokens_sent, tokens_received and cost_usd. The round is the work
   * since the item was last claimed, which is what its budget is about: the
   * runs after the last one that had ended by then (the run that claimed the
   * item was already under way, so it belongs to the round).
   */
  function itemSpend(itemId) {
    const total = { ...q(`SELECT ${SPEND} FROM runs WHERE item_id = ?`).get(itemId) };
    const round = { ...q(`SELECT ${SPEND} FROM runs WHERE item_id = ? AND id > (SELECT round_run FROM items WHERE id = ?)`).get(itemId, itemId) };
    return { total, round };
  }

  /** What all harness runs that started at or after `since` (an ISO time) have used. */
  function spendSince(since) {
    return { ...q(`SELECT ${SPEND} FROM runs WHERE started_at >= ?`).get(since) };
  }

  /** The newest run that was done in a harness container slot, without its output, or undefined. */
  function lastRunInSlot(slot) {
    const row = q(`SELECT ${RUN_COLUMNS} FROM runs WHERE slot = ? ORDER BY id DESC LIMIT 1`).get(slot);
    return row ? toRun(row) : undefined;
  }

  /** The newest `count` runs that have ended, newest first, without their output. */
  function lastEndedRuns(count) {
    return q(`SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT ?`).all(count).map(toRun);
  }

  /** The runs that have not ended yet, oldest first: one per harness container that is at work. */
  function openRuns() {
    return q('SELECT * FROM runs WHERE ended_at IS NULL ORDER BY id').all().map((row) => ({ ...row }));
  }

  /** Stores how a run ended and what it printed. Output older than the newest RUN_LOGS_KEPT runs is dropped. */
  function finishRun(id, { ended_at, exit_code, outcome, log }) {
    return tx(() => {
      q('UPDATE runs SET ended_at = ?, exit_code = ?, outcome = ?, log = ? WHERE id = ?').run(ended_at, exit_code, outcome, log, id);
      q('UPDATE runs SET log = NULL WHERE log IS NOT NULL AND id <= (SELECT id FROM runs ORDER BY id DESC LIMIT 1 OFFSET ?)').run(RUN_LOGS_KEPT);
    });
  }

  /** What a run printed, or undefined if the item has no such run or its output is no longer kept. */
  function getRunLog(itemId, runId) {
    return q('SELECT log FROM runs WHERE id = ? AND item_id = ?').get(runId, itemId)?.log ?? undefined;
  }

  // --- Suggestions for follow-up tickets -------------------------------------

  const toSuggestion = (row) => (row ? { ...row } : undefined);

  /** The suggestions the human has not decided on yet, oldest first; of one project if `project` is given. */
  function listSuggestions({ project } = {}) {
    const rows =
      project === undefined
        ? q("SELECT * FROM suggestions WHERE status = 'pending' ORDER BY id").all()
        : q("SELECT * FROM suggestions WHERE status = 'pending' AND project = ? ORDER BY id").all(project);
    return rows.map(toSuggestion);
  }

  function getSuggestion(id) {
    return toSuggestion(q('SELECT * FROM suggestions WHERE id = ?').get(id));
  }

  /** How many undecided suggestions came from one item. */
  function pendingSuggestionsOf(itemId) {
    return q("SELECT COUNT(*) AS n FROM suggestions WHERE item_id = ? AND status = 'pending'").get(itemId).n;
  }

  /**
   * Stores a suggestion made while working on `item`. Returns it, or
   * undefined if the project already has a suggestion (decided or not) or a
   * ticket with that title, so that the same thing is not proposed twice.
   */
  function addSuggestion(item, { title, description = '', author }) {
    return tx(() => {
      const known = q(
        `SELECT 1 FROM suggestions WHERE project = ? AND lower(title) = lower(?)
         UNION ALL SELECT 1 FROM items WHERE project = ? AND lower(title) = lower(?) LIMIT 1`,
      ).get(item.project, title, item.project, title);
      if (known) return undefined;
      const { lastInsertRowid } = q(
        'INSERT INTO suggestions (item_id, project, title, description, author, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(item.id, item.project, title, description, author, now());
      return getSuggestion(Number(lastInsertRowid));
    });
  }

  /**
   * The human's decision on a pending suggestion. 'accepted' creates a
   * Backlog item from it, in the project it was made for, and returns that
   * item; 'discarded' returns true. Returns undefined if the suggestion does
   * not exist or was decided already.
   */
  function decideSuggestion(id, decision) {
    return tx(() => {
      const suggestion = getSuggestion(id);
      if (!suggestion || suggestion.status !== 'pending') return undefined;
      q('UPDATE suggestions SET status = ? WHERE id = ?').run(decision, id);
      if (decision !== 'accepted') return true;
      const origin = suggestion.item_id ? ` while working on #${suggestion.item_id}` : '';
      const note = `(Suggested by ${suggestion.author}${origin}.)`;
      return insertItem({ title: suggestion.title, description: suggestion.description ? `${suggestion.description}\n\n${note}` : note, project: suggestion.project }, 'human');
    });
  }

  // --- Plans: a goal broken down into tickets -----------------------------------

  const toPlan = (row) => (row ? { ...row, tickets: JSON.parse(row.tickets) } : undefined);
  const OPEN_PLANS = "('pending', 'running', 'ready', 'failed')";

  /** Notes a goal to be broken down into tickets for a project. It waits until an agent is started for it. */
  function createPlan({ project, goal }) {
    const { lastInsertRowid } = q('INSERT INTO plans (project, goal, created_at) VALUES (?, ?, ?)').run(project, goal, now());
    return getPlan(Number(lastInsertRowid));
  }

  function getPlan(id) {
    return toPlan(q('SELECT * FROM plans WHERE id = ?').get(id));
  }

  /** The plans the human has not decided on yet (waiting, being written, proposed or failed), oldest first; of one project if given. */
  function listPlans({ project } = {}) {
    const rows =
      project === undefined
        ? q(`SELECT * FROM plans WHERE status IN ${OPEN_PLANS} ORDER BY id`).all()
        : q(`SELECT * FROM plans WHERE status IN ${OPEN_PLANS} AND project = ? ORDER BY id`).all(project);
    return rows.map(toPlan);
  }

  /** The plan an agent should be started for next, if any: the oldest that waits. */
  function nextPlan() {
    return toPlan(q("SELECT * FROM plans WHERE status = 'pending' ORDER BY id LIMIT 1").get());
  }

  /** The plans an agent is at work on. */
  function runningPlans() {
    return q("SELECT * FROM plans WHERE status = 'running' ORDER BY id").all().map(toPlan);
  }

  /** Notes that a harness container was started for a waiting plan, in `slot`. False if it does not wait any more. */
  function startPlan(id, slot, at) {
    return q("UPDATE plans SET status = 'running', slot = ?, started_at = ?, error = NULL WHERE id = ? AND status = 'pending'").run(slot, at, id).changes > 0;
  }

  /**
   * Ends the work on a plan that is being written: with the proposed
   * `tickets` it is ready for the human, with an `error` it has failed.
   * `usage` is what the run used, if known. One conditional UPDATE: false if
   * the plan is not being written (the human discarded it meanwhile).
   */
  function finishPlan(id, { tickets, error, usage = {} }) {
    return (
      q(
        `UPDATE plans SET status = ?, tickets = ?, error = ?, ended_at = ?, tokens_sent = ?, tokens_received = ?, cost_usd = ?
          WHERE id = ? AND status = 'running'`,
      ).run(error ? 'failed' : 'ready', JSON.stringify(tickets ?? []), error ?? null, now(), usage.tokens_sent ?? null, usage.tokens_received ?? null, usage.cost_usd ?? null, id).changes > 0
    );
  }

  /** The human wants a failed plan written again. False if it has not failed. */
  function retryPlan(id) {
    return q("UPDATE plans SET status = 'pending', slot = NULL, started_at = NULL, ended_at = NULL WHERE id = ? AND status = 'failed'").run(id).changes > 0;
  }

  /** The human does not want the plan (any longer). False if it was decided already. */
  function discardPlan(id) {
    return q(`UPDATE plans SET status = 'discarded', ended_at = COALESCE(ended_at, ?) WHERE id = ? AND status IN ${OPEN_PLANS}`).run(now(), id).changes > 0;
  }

  /**
   * The human accepts a proposal: every one of `tickets` becomes a Backlog
   * item of the plan's project, in the order given, and an item that
   * `depends_on` earlier ones (their positions in the list, from 1) is
   * blocked by the items those became. All in one transaction. Returns the
   * items, or undefined if the plan is not ready.
   */
  function acceptPlan(id, tickets) {
    return tx(() => {
      const plan = getPlan(id);
      if (!plan || plan.status !== 'ready') return undefined;
      const created = [];
      for (const ticket of tickets) {
        const blocked_by = (ticket.depends_on ?? []).map((position) => created[position - 1]?.id).filter(Boolean);
        const note = `(From the plan for: ${plan.goal.length > 200 ? `${plan.goal.slice(0, 197)}...` : plan.goal})`;
        created.push(
          insertItem(
            { title: ticket.title, description: ticket.description ? `${ticket.description}\n\n${note}` : note, acceptance_criteria: ticket.acceptance_criteria ?? '', priority: ticket.priority ?? 3, project: plan.project, blocked_by },
            'human',
          ),
        );
      }
      q("UPDATE plans SET status = 'accepted', ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(now(), id);
      return created;
    });
  }

  /** How many undecided suggestions each project has: { name: n }. */
  function suggestionCounts() {
    return Object.fromEntries(q("SELECT project, COUNT(*) AS n FROM suggestions WHERE status = 'pending' GROUP BY project").all().map((row) => [row.project, row.n]));
  }

  /** How many items each project has: { name: { total, open } }; open = not archived and not Done. */
  function projectCounts() {
    const rows = q(
      `SELECT project, COUNT(*) AS total, SUM(archived_at IS NULL AND status != 'Done') AS open FROM items GROUP BY project`,
    ).all();
    return Object.fromEntries(rows.map((row) => [row.project, { total: row.total, open: row.open }]));
  }

  function getSetting(key) {
    return q('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  }

  function setSetting(key, value) {
    q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
      key,
      value,
    );
  }

  /**
   * Writes a consistent copy of the whole database, as it is at this moment,
   * to a new file and returns that file's path. The caller removes the file
   * when it is done with it. The copy is written beside the database (a
   * database in memory: in the system's folder for temporary files), where
   * there is room for it; it holds everything, the stored credentials too.
   */
  function snapshot() {
    const target = onDisk(path) ? `${path}${DOWNLOAD_MARK}${randomBytes(8).toString('hex')}` : join(tmpdir(), `botthebuilder${DOWNLOAD_MARK}${randomBytes(8).toString('hex')}`);
    try {
      db.prepare('VACUUM INTO ?').run(target);
    } catch (err) {
      rmSync(target, { force: true }); // what was written of it before the disk was full
      throw err;
    }
    return target;
  }

  function close() {
    statements.clear();
    db.close();
  }

  return {
    getItem,
    getItemDetail,
    listItems,
    nextItem,
    createItem,
    createItems,
    updateItem,
    deleteItem,
    moveItem,
    claimItem,
    submitReview,
    reportStep,
    recordWork,
    markMerged,
    archiveItem,
    unarchiveItem,
    addComment,
    lastCommentId,
    listAttachments,
    countAttachments,
    addAttachment,
    clearScreenshots,
    getAttachment,
    deleteAttachment,
    askQuestion,
    listRuns,
    listEndedRuns,
    startRun,
    noteRunOutcome,
    noteRunUsage,
    itemSpend,
    spendSince,
    listNotes,
    addNote,
    deleteNote,
    clearNotes,
    replayItem,
    replayFamily,
    listLessons,
    getLesson,
    addLesson,
    updateLesson,
    activeLessons,
    pendingLessonsOf,
    lessonCounts,
    setPull,
    itemsWithOpenPulls,
    issueNumbers,
    holdItem,
    resumeItem,
    setDigest,
    requestDigest,
    clearDigest,
    scheduleRetry,
    clearRetryTimes,
    lastEndedRuns,
    lastRunInSlot,
    openRuns,
    finishRun,
    getRunLog,
    listSuggestions,
    getSuggestion,
    pendingSuggestionsOf,
    addSuggestion,
    decideSuggestion,
    suggestionCounts,
    createPlan,
    getPlan,
    listPlans,
    nextPlan,
    runningPlans,
    startPlan,
    finishPlan,
    retryPlan,
    discardPlan,
    acceptPlan,
    projectCounts,
    getSetting,
    setSetting,
    snapshot,
    close,
  };
}
