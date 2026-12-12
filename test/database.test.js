// The database: upgrades of files from earlier versions, the copies kept before an upgrade, the download of a backup.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SCHEMA_VERSION, openDb } from '../db.js';
import { TOKEN, MEDIA, start, lockedBoard } from './helpers.js';

test('a database from before archiving is upgraded in place and keeps its data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botthebuilder-test-'));
  const file = join(dir, 'old.db');
  try {
    // The 1.1 schema, as an existing installation has it on disk.
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL CHECK (length(title) > 0),
        description TEXT NOT NULL DEFAULT '', acceptance_criteria TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Backlog' CHECK (status IN ('Backlog', 'To Do', 'In Progress', 'Review', 'Done')),
        priority INTEGER NOT NULL DEFAULT 3, position INTEGER NOT NULL DEFAULT 0,
        claimed_by TEXT CHECK (claimed_by IS NULL OR status = 'In Progress'),
        docs_updated INTEGER CHECK (docs_updated IN (0, 1)), docs_files TEXT NOT NULL DEFAULT '[]',
        docs_skipped_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX items_by_column ON items (status, position);
      CREATE TABLE comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
        author TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX comments_by_item ON comments (item_id, id);
      CREATE TABLE activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
        actor TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('created', 'edited', 'status', 'comment')),
        from_status TEXT, to_status TEXT, detail TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX activity_by_item ON activity (item_id, id);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('agent_token', 'old-token');
      INSERT INTO settings VALUES ('harness_config', '{"repo":"webGame","model":"sonnet"}');
      INSERT INTO items (id, title, status, priority, position, claimed_by, docs_updated, docs_files, created_at, updated_at)
        VALUES (4, 'Old ticket', 'In Progress', 2, 0, 'bot', 1, '["README.md"]', '2026-11-01T10:00:00.000Z', '2026-11-02T10:00:00.000Z');
      INSERT INTO comments (id, item_id, author, body, created_at) VALUES (9, 4, 'bot', 'Working on it.', '2026-11-02T10:00:00.000Z');
      INSERT INTO items (id, title, status, priority, position, created_at, updated_at) VALUES
        (5, 'Finished long ago', 'Done', 3, 0, '2026-10-01T10:00:00.000Z', '2026-10-03T10:00:00.000Z'),
        (6, 'Never started', 'Backlog', 3, 0, '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z'),
        (7, 'Rejected', 'To Do', 3, 0, '2026-10-01T10:00:00.000Z', '2026-10-05T10:00:00.000Z');
      INSERT INTO activity (id, item_id, actor, action, from_status, to_status, detail, created_at) VALUES
        (20, 4, 'human', 'created', NULL, 'Backlog', NULL, '2026-11-01T10:00:00.000Z'),
        (21, 4, 'bot', 'status', 'To Do', 'In Progress', 'claimed by bot', '2026-11-02T10:00:00.000Z'),
        (22, 5, 'first-bot', 'status', 'To Do', 'In Progress', 'claimed by first-bot', '2026-10-01T11:00:00.000Z'),
        (23, 5, 'human', 'status', 'Review', 'To Do', NULL, '2026-10-02T10:00:00.000Z'),
        (24, 5, 'second-bot', 'status', 'To Do', 'In Progress', 'claimed by second-bot', '2026-10-02T11:00:00.000Z'),
        (25, 5, 'human', 'status', 'Review', 'Done', NULL, '2026-10-03T10:00:00.000Z'),
        (26, 7, 'bot', 'status', 'To Do', 'In Progress', 'claimed by bot', '2026-10-04T10:00:00.000Z'),
        (27, 7, 'human', 'status', 'Review', 'To Do', NULL, '2026-10-05T10:00:00.000Z');
    `);
    old.close();

    let db = openDb(file);
    const before = db.getItemDetail(4, { activity: true });
    assert.deepEqual(
      [before.title, before.status, before.claimed_by, before.docs_updated, before.docs_files, before.archived_at],
      ['Old ticket', 'In Progress', 'bot', true, ['README.md'], null],
      'existing items are kept and start out not archived',
    );
    assert.deepEqual([before.pipeline_step, before.pipeline_returns, before.pipeline_unresolved, before.work_repo, before.merged_at], [null, 0, false, null, null], 'and not on any pipeline step'
    );
    assert.deepEqual([before.blocked_by, before.blockers_open, before.question_at, before.resume_step], [[], [], null, null], 'and wait for nothing');
    assert.deepEqual([before.hold_kind, before.hold_reason, before.budget_grants, before.round_run], [null, null, 0, 0], 'and are not on hold');
    // Assignees are worked out from what is known: the agent holding a ticket, or the one that last took a finished one.
    assert.deepEqual([4, 5, 6, 7].map((id) => db.getItem(id).assignee), ['bot', 'second-bot', null, null], 'a ticket that is back in To Do or still in Backlog is nobody\'s');
    assert.deepEqual(db.getItemDetail(5).assignments.map((entry) => entry.agent), ['first-bot', 'second-bot'], 'and the history of who took it is there too');
    assert.equal(before.project, 'webGame', 'tickets from before projects existed go to the project that was selected'
    );
    assert.deepEqual(before.comments.map((comment) => [comment.id, comment.body]), [[9, 'Working on it.']]);
    assert.deepEqual(before.activity.map((entry) => [entry.id, entry.action, entry.detail]), [[20, 'created', null], [21, 'status', 'claimed by bot']]);
    assert.equal(db.getSetting('agent_token'), 'old-token');

    assert.ok(db.archiveItem(4).archived_at, 'the upgraded database accepts the new activity actions');
    const created = db.createItem({ title: 'New after upgrade' });
    assert.ok(created.id > 4);
    db.close();

    db = openDb(file); // opening it again must change nothing
    const after = db.getItemDetail(4, { activity: true });
    assert.deepEqual(after.activity.map((entry) => entry.action), ['created', 'status', 'archived']);
    assert.equal(after.activity.at(-1).id, 28, 'activity ids continue after the old ones');
    assert.deepEqual(db.listItems().map((item) => item.title), ['Finished long ago', 'Never started', 'Rejected', 'New after upgrade'], 'the archived one is left out');
    db.close();

    // The file was copied before the upgrade touched it, once: the copy is the database as the old version left it.
    const copies = readdirSync(dir).filter((name) => name.startsWith('old.db.before-upgrade-'));
    assert.equal(copies.length, 1, 'one copy for the upgrade, none for opening a current database');
    assert.match(copies[0], /^old\.db\.before-upgrade-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
    const copy = new DatabaseSync(join(dir, copies[0]));
    assert.deepEqual(copy.prepare('PRAGMA table_info(items)').all().map((column) => column.name).includes('archived_at'), false);
    assert.deepEqual(copy.prepare('SELECT id, title FROM items ORDER BY id').all().map((row) => [row.id, row.title]), [[4, 'Old ticket'], [5, 'Finished long ago'], [6, 'Never started'], [7, 'Rejected']]);
    assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 0);
    copy.close();
    const now = new DatabaseSync(file);
    assert.equal(now.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'the file says which schema it has');
    now.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an upgrade of the database happens whole or not at all, repairs what an earlier version left half done, and keeps the last three copies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'btb-upgrade-'));
  const file = join(dir, 'data.db');
  const columns = (handle, table) => handle.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
  const copies = () => readdirSync(dir).filter((name) => name.startsWith('data.db.before-upgrade-')).sort();
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5)); // the copies are named after the millisecond
  try {
    // A new database: created with the current schema and its number, and there is nothing to make a copy of.
    let db = openDb(file);
    const { id } = db.createItem({ title: 'Kept through every upgrade' });
    db.close();
    assert.deepEqual(copies(), []);
    let raw = new DatabaseSync(file);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const current = { items: columns(raw, 'items'), runs: columns(raw, 'runs'), attachments: columns(raw, 'attachments') };

    // What earlier versions could leave behind when they were stopped between two statements of one step: the
    // first column of the step is there, a later one is not. They looked at the first only, so this was never repaired.
    const half = [['items', 'pipeline_unresolved'], ['items', 'merged_at'], ['items', 'budget_grants'], ['items', 'retry_at'], ['items', 'github_issue'], ['items', 'run_tool'], ['items', 'digest_wanted'], ['items', 'stacked_on'], ['items', 'reviewed_head'], ['runs', 'model'], ['runs', 'tokens_received'], ['attachments', 'step']];
    for (const [table, column] of half) raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    raw.close();
    db = openDb(file);
    assert.equal(db.getItem(id).title, 'Kept through every upgrade');
    assert.deepEqual([db.getItem(id).pipeline_unresolved, db.getItem(id).merged_at, db.getItem(id).budget_grants], [false, null, 0], 'the columns that were missing are there, with their defaults');
    assert.deepEqual([db.getItem(id).stacked_on, db.getItem(id).builds_on, db.getItem(id).submitted_head, db.getItem(id).reviewed_head], [[], [], null, null], 'also those of 1.41: nothing is built on anything, and no commit is known');
    db.startRun({ item_id: id, project: '', step: 0, step_name: 'Plan', step_kind: 'analyse', returns: 0, model: 'sonnet', started_at: '2026-12-05T10:00:00.000Z' });
    assert.equal(db.noteRunUsage(id, { tokens_sent: 10, tokens_received: 5, cost_usd: 0.01 }), true);
    db.close();
    raw = new DatabaseSync(file);
    for (const table of ['items', 'runs', 'attachments']) assert.deepEqual(columns(raw, table).toSorted(), current[table].toSorted(), table);
    raw.close();
    assert.equal(copies().length, 1, 'and the file was copied before it was changed');

    // An upgrade that fails half-way changes nothing: not the columns it had added already, not the tables, not the number.
    raw = new DatabaseSync(file);
    raw.exec('ALTER TABLE items DROP COLUMN archived_at; DROP TABLE plans; PRAGMA user_version = 0;');
    // The last step renames "activity" to "activity_old" to rebuild it. With that name taken, it fails after everything before it was done.
    raw.exec(`ALTER TABLE activity RENAME TO activity_new; CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('created', 'edited', 'status', 'comment')), from_status TEXT, to_status TEXT, detail TEXT, created_at TEXT NOT NULL);
      INSERT INTO activity SELECT * FROM activity_new; DROP TABLE activity_new; CREATE TABLE activity_old (x)`);
    raw.close();
    await pause();
    assert.throws(() => openDb(file), /activity_old/);
    raw = new DatabaseSync(file);
    assert.equal(columns(raw, 'items').includes('archived_at'), false, 'the column the failed upgrade had added is gone again');
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'plans'").get().n, 0, 'and so is the table');
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(raw.prepare('SELECT title FROM items WHERE id = ?').get(id).title, 'Kept through every upgrade');
    assert.equal(copies().length, 2, 'the copy was made before the attempt');
    // With the obstacle out of the way, the next start does the whole upgrade.
    raw.exec('DROP TABLE activity_old');
    raw.close();
    await pause();
    db = openDb(file);
    assert.ok(db.archiveItem(id).archived_at);
    assert.equal(db.createPlan({ project: 'alpha', goal: 'Something' }).status, 'pending');
    db.close();
    raw = new DatabaseSync(file);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    raw.close();
    assert.equal(copies().length, 3);

    // Of the copies, the newest three are kept. Each is the database as it was before that upgrade.
    const oldest = copies()[0];
    for (let round = 0; round < 2; round++) {
      raw = new DatabaseSync(file);
      raw.exec('ALTER TABLE items DROP COLUMN digest_wanted');
      raw.close();
      await pause();
      openDb(file).close();
    }
    assert.equal(copies().length, 3, 'older copies are deleted');
    assert.equal(copies().includes(oldest), false);
    const newest = new DatabaseSync(join(dir, copies().at(-1)));
    assert.equal(columns(newest, 'items').includes('digest_wanted'), false);
    assert.equal(newest.prepare('SELECT title FROM items WHERE id = ?').get(id).title, 'Kept through every upgrade');
    newest.close();
    // Opening a current database makes no copy, and neither does a file from a newer version, whose number is left alone.
    raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
    raw.close();
    openDb(file).close();
    raw = new DatabaseSync(file);
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 5);
    raw.close();
    assert.equal(copies().length, 3);

    // If the copy cannot be written, the upgrade is not begun. (Here: a file name so long that the copy's name is not allowed.)
    const long = join(dir, `${'x'.repeat(236)}.db`);
    openDb(long).close();
    raw = new DatabaseSync(long);
    raw.exec("INSERT INTO items (title, created_at, updated_at) VALUES ('Mine', '2026-12-05T10:00:00.000Z', '2026-12-05T10:00:00.000Z'); ALTER TABLE items DROP COLUMN digest_wanted");
    raw.close();
    assert.throws(() => openDb(long), /has to be upgraded, but the copy that is made of it first could not be written \(.*\): .*\. Nothing was changed\. Make room in that folder, or make it writable, and start again\.$/s);
    raw = new DatabaseSync(long);
    assert.equal(columns(raw, 'items').includes('digest_wanted'), false);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the whole database can be downloaded as one consistent copy, by the human only', async (t) => {
  const { human, agent, base, db, itemIn } = await start(t);
  const id = await itemIn('To Do', { title: 'In the backup' });
  await human('POST', `/api/items/${id}/comments`, { body: 'With its comments.' });
  await fetch(`${base}/api/items/${id}/attachments?name=shot.png`, { method: 'POST', body: MEDIA.png });
  db.setSetting('harness_config', JSON.stringify({ variables: { OPENAI_API_KEY: 'sk-stored' } }));
  const temporary = () => readdirSync(tmpdir()).filter((name) => name.startsWith('botthebuilder.download-'));
  const leftBefore = temporary().length;

  const res = await fetch(`${base}/api/backup`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.sqlite3');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="botthebuilder-\d{8}-\d{6}\.db"$/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(Number(res.headers.get('content-length')), bytes.length);
  assert.equal(bytes.subarray(0, 16).toString('latin1'), 'SQLite format 3\0');

  // What was downloaded is a database that opens by itself, with everything in it.
  const dir = mkdtempSync(join(tmpdir(), 'btb-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'restored.db'), bytes);
  const restored = openDb(join(dir, 'restored.db'));
  const detail = restored.getItemDetail(id);
  assert.deepEqual([detail.title, detail.status, detail.comments.map((comment) => comment.body), detail.attachments.map((file) => file.name)], ['In the backup', 'To Do', ['With its comments.'], ['shot.png']]);
  assert.deepEqual(restored.getAttachment(id, detail.attachments[0].id).data, MEDIA.png);
  assert.match(restored.getSetting('harness_config'), /sk-stored/, 'the stored keys are in it, in plain text: it is to be kept like one');
  restored.close();
  // The copy the server made for the download is gone again.
  for (let tries = 0; tries < 200 && temporary().length > leftBefore; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(temporary().length, leftBefore);
  // A download that is broken off leaves nothing behind either.
  const controller = new AbortController();
  const broken = await fetch(`${base}/api/backup`, { signal: controller.signal });
  controller.abort();
  await broken.arrayBuffer().catch(() => {});
  for (let tries = 0; tries < 200 && temporary().length > leftBefore; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(temporary().length, leftBefore);

  // It is the human's: the agent's token does not open it, and on a locked board it needs the key.
  assert.equal((await agent('GET', '/backup')).status, 404);
  const KEY = 'board-key-for-the-test';
  const locked = await lockedBoard(t, KEY);
  assert.equal((await locked.call('GET', '/api/backup')).status, 401);
  assert.equal((await locked.call('GET', '/api/backup', { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 401);
  assert.equal((await fetch(`${locked.base}/api/backup`, { headers: { 'X-Board-Key': KEY } })).status, 200);

  // A database in a file is copied beside it, where there is room; a copy left over from a download that never ended is cleared away at the next start.
  const file = join(dir, 'data.db');
  let store = openDb(file);
  store.createItem({ title: 'On disk' });
  const snapshot = store.snapshot();
  assert.match(snapshot, /data\.db\.download-[0-9a-f]{16}$/);
  assert.equal(snapshot.startsWith(dir), true);
  store.close();
  assert.equal(existsSync(snapshot), true, 'whoever asked for the copy removes it');
  const copy = new DatabaseSync(snapshot);
  assert.deepEqual(copy.prepare('SELECT title FROM items').all().map((row) => row.title), ['On disk']);
  copy.close();
  store = openDb(file);
  assert.equal(existsSync(snapshot), false);
  store.close();
});

test('comments the product wrote under its former name are shown under the new one after an upgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'btb-rename-'));
  const file = join(dir, 'data.db');
  try {
    let db = openDb(file);
    const id = db.createItem({ title: 'Merged long ago' }).id;
    db.addComment(id, 'human', 'A comment by the human.');
    db.close();
    // What a database written before the rename contains.
    const old = new DatabaseSync(file);
    old.prepare("INSERT INTO comments (item_id, author, body, created_at) VALUES (?, 'pm-tool', 'Merged the branch.', '2026-11-29T10:00:00.000Z')").run(id);
    old.prepare("INSERT INTO activity (item_id, actor, action, detail, created_at) VALUES (?, 'pm-tool', 'comment', 'Merged the branch.', '2026-11-29T10:00:00.000Z')").run(id);
    old.close();

    db = openDb(file);
    const detail = db.getItemDetail(id, { activity: true });
    assert.deepEqual(detail.comments.map((comment) => comment.author), ['human', 'BotTheBuilder']);
    assert.deepEqual(detail.activity.map((entry) => entry.actor), ['human', 'human', 'BotTheBuilder']);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a database from before several tickets could run at a time is told the container of each harness run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'btb-slot-'));
  const file = join(dir, 'data.db');
  try {
    // A current database with the new column taken out again is what version 1.24 left on disk.
    let db = openDb(file);
    const { id } = db.createItem({ title: 'Ran before' });
    db.close();
    const old = new DatabaseSync(file);
    for (const column of ['slot', 'tool', 'tokens_sent', 'tokens_received', 'cost_usd']) old.exec(`ALTER TABLE runs DROP COLUMN ${column}`); // 1.25, 1.26, 1.27
    old.prepare("INSERT INTO runs (item_id, step, step_name, step_kind, started_at, ended_at, outcome) VALUES (?, 0, 'Plan', 'analyse', '2026-11-30T10:00:00.000Z', '2026-11-30T10:01:00.000Z', 'done')").run(id);
    old.close();

    db = openDb(file);
    assert.deepEqual(db.listRuns(id).map((run) => [run.step_name, run.slot, run.seconds]), [['Plan', 0, 60]], 'earlier runs were all done by the one container there was');
    assert.deepEqual(db.listRuns(id).map((run) => [run.tool, run.tokens_sent, run.tokens_received, run.cost_usd]), [['', null, null, null]], 'with which tool, and what they used, is not known');
    assert.deepEqual(db.itemSpend(id).total, { runs: 1, tokens_sent: 0, tokens_received: 0, cost_usd: 0 });
    db.startRun({ item_id: id, project: '', step: 1, step_name: 'Build', step_kind: 'code', returns: 0, slot: 2, started_at: '2026-12-03T10:00:00.000Z' });
    assert.deepEqual(db.openRuns().map((run) => [run.item_id, run.slot]), [[id, 2]]);
    db.close();
    openDb(file).close(); // opening it again must change nothing
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
