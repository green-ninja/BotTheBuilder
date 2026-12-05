// Notes on the lines of an item's changes (the table review_notes): what the human noted while reviewing.

/** The functions of the table review_notes. `q` and `now` are the helpers of openDb in db.js. */
export function noteStore({ q, now }) {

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

  return { listNotes, addNote, deleteNote, clearNotes };
}
