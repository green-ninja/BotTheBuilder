// The schema of the database, and what brings a database of an earlier version up to it: `migrate`, which db.js
// calls when it opens the file. A schema change is made here (see "Code style" in docs/CONVENTIONS.md).
import { readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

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
  stage_done          TEXT    NOT NULL DEFAULT '{}',
  stacked_on          TEXT    NOT NULL DEFAULT '[]',
  submitted_head      TEXT,
  reviewed_head       TEXT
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

// The number of the schema this code works with, kept in the database file as PRAGMA user_version, so that a file
// says which version of the schema it was last brought to. Raise it by one with every upgrade step that is added
// below. The steps do not rely on it: each looks at the actual schema.
export const SCHEMA_VERSION = 2;

// How many of the copies made before an upgrade are kept beside the database. Older ones are deleted.
const BACKUPS_KEPT = 3;
const BACKUP_MARK = '.before-upgrade-';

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
  // 1.41: an item can be started on work that is still in Review. stacked_on: the items (a JSON list of ids)
  // whose work, not yet on the base branch, the item's branch was started on; an id leaves the list when that
  // item is Done or deleted.
  ['items', 'stacked_on', "TEXT NOT NULL DEFAULT '[]'"],
  // 1.41: the commit an item's branch stood at when it was last handed over for review, and the one the human
  // last decided on (it stood there when they took the item out of Review): what "since the last review" is
  // counted from.
  ['items', 'submitted_head', 'TEXT'],
  ['items', 'reviewed_head', 'TEXT'],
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
 *
 * `formerAuthor` is the name the product wrote its own comments under before it
 * was renamed (FORMER_AUTHOR in db.js).
 */
function upgradeSteps(db, formerAuthor) {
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
  const former = tables.has('comments') && tables.has('activity') && db.prepare('SELECT 1 FROM comments WHERE author = ? UNION ALL SELECT 1 FROM activity WHERE actor = ? LIMIT 1').get(formerAuthor, formerAuthor);
  if (former) {
    steps.push(() => {
      db.prepare("UPDATE comments SET author = 'BotTheBuilder' WHERE author = ?").run(formerAuthor);
      db.prepare("UPDATE activity SET actor = 'BotTheBuilder' WHERE actor = ?").run(formerAuthor);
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
export const onDisk = (path) => path !== '' && path !== ':memory:' && !path.startsWith('file:');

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
export function migrate(db, path, formerAuthor) {
  const have = new Set(db.prepare('SELECT name FROM sqlite_master').all().map((row) => row.name));
  const steps = upgradeSteps(db, formerAuthor);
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
