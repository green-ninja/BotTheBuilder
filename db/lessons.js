// Lessons (the table lessons): what a project has learned from tickets that were rejected or sent back.

/** The functions of the table lessons. `q`, `tx` and `now` are the helpers of openDb in db.js. */
export function lessonStore({ q, tx, now }) {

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

  return { listLessons, getLesson, addLesson, updateLesson, activeLessons, pendingLessonsOf, lessonCounts };
}
