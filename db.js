// Storage layer: schema, queries and the atomic state-changing operations.
// Uses Node's built-in node:sqlite (synchronous), so every function here runs
// to completion without yielding to another request.
// This file opens the database and puts the store together. Its parts are in db/: the schema and the upgrade of a
// database from an earlier version (schema.js), and the functions of each table (items.js, runs.js and so on).
import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { attachmentStore } from './db/attachments.js';
import { itemStore } from './db/items.js';
import { lessonStore } from './db/lessons.js';
import { noteStore } from './db/notes.js';
import { planStore } from './db/plans.js';
import { runStore } from './db/runs.js';
import { migrate, onDisk } from './db/schema.js';
import { suggestionStore } from './db/suggestions.js';

export { SCHEMA_VERSION } from './db/schema.js';

export const STATUSES = ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'];
// The author the product wrote its own comments under before it was renamed (1.21). `migrate` turns it into
// "BotTheBuilder" at every start, which is why server.js lets no agent use it as its name.
export const FORMER_AUTHOR = 'pm-tool';

const DOWNLOAD_MARK = '.download-';

/** Opens (and if needed creates) the database and returns the store API. */
export function openDb(path = './data.db') {
  const db = new DatabaseSync(path);
  // The journal mode cannot be changed inside a transaction, so it is set before the upgrade.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db, path, FORMER_AUTHOR);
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

  function logActivity(itemId, actor, action, { from = null, to = null, detail = null } = {}) {
    q(`INSERT INTO activity (item_id, actor, action, from_status, to_status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`).run(itemId, actor, action, from, to, detail, now());
  }

  // The functions of each table are in db/. Every store is handed the helpers above, and the functions of the
  // other stores that it calls.
  const helpers = { q, tx, now, logActivity };
  const { listNotes, addNote, deleteNote, clearNotes } = noteStore(helpers);
  const { listLessons, getLesson, addLesson, updateLesson, activeLessons, pendingLessonsOf, lessonCounts } = lessonStore(helpers);
  const { listAttachments, countAttachments, addAttachment, clearScreenshots, getAttachment, deleteAttachment } = attachmentStore(helpers);
  const { listRuns, listEndedRuns, startRun, noteRunOutcome, noteRunUsage, itemSpend, spendSince, lastRunInSlot, lastEndedRuns, openRuns, finishRun, getRunLog } = runStore(helpers);
  const {
    getItem,
    getItemDetail,
    listItems,
    nextItem,
    insertItem,
    createItem,
    createItems,
    updateItem,
    deleteItem,
    itemsBuiltOn,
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
    askQuestion,
    replayItem,
    replayFamily,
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
    projectCounts,
  } = itemStore(helpers, { listAttachments, listRuns, itemSpend, listNotes });
  const { listSuggestions, getSuggestion, pendingSuggestionsOf, addSuggestion, decideSuggestion, suggestionCounts } = suggestionStore(helpers, { insertItem });
  const { createPlan, getPlan, listPlans, nextPlan, runningPlans, startPlan, finishPlan, retryPlan, discardPlan, acceptPlan } = planStore(helpers, { insertItem });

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
    itemsBuiltOn,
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
