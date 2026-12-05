// Attachments (the table attachments): the images and videos the human attached to an item, and the
// screenshots the harness took.

/** The functions of the table attachments. `q`, `tx`, `now` and `logActivity` are the helpers of openDb in db.js. */
export function attachmentStore({ q, tx, now, logActivity }) {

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

  return { listAttachments, countAttachments, addAttachment, clearScreenshots, getAttachment, deleteAttachment };
}
