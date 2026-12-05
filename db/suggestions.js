// Suggestions for follow-up tickets (the table suggestions): what an agent proposed while working on an item.

/**
 * The functions of the table suggestions. `q`, `tx` and `now` are the helpers of openDb in db.js; `insertItem`
 * is the item store's, for the Backlog item an accepted suggestion becomes.
 */
export function suggestionStore({ q, tx, now }, { insertItem }) {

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

  /** How many undecided suggestions each project has: { name: n }. */
  function suggestionCounts() {
    return Object.fromEntries(q("SELECT project, COUNT(*) AS n FROM suggestions WHERE status = 'pending' GROUP BY project").all().map((row) => [row.project, row.n]));
  }

  return { listSuggestions, getSuggestion, pendingSuggestionsOf, addSuggestion, decideSuggestion, suggestionCounts };
}
