// How finished work is delivered: as a pull request on GitHub (pushing the branch, opening the pull request,
// following its checks and reviews, importing issues), or by merging the ticket's branch in the local repository.
// One part of the harness control (see harness-control.js).
import { githubClient } from './clients.js';
import { GITHUB_POLL_MS, MAX_TEXT, MAX_TITLE } from './constants.js';
import { loadPipeline } from './pipeline-config.js';
import { sendBackBuiltOn } from './stacking.js';
import { HttpError } from './validation.js';

/**
 * The description of the pull request that publishes an item's work. `bases`
 * are the items whose work, not merged yet, the item's branch was started on.
 */
function pullBody(item, bases = []) {
  const named = bases.map((base) => `ticket #${base.id}${base.pull?.number ? ` (pull request #${base.pull.number})` : ''}`).join(', ');
  return [
    item.description.trim(),
    item.acceptance_criteria.trim() ? `**Acceptance criteria**\n\n${item.acceptance_criteria.trim()}` : '',
    item.github_issue ? `Closes #${item.github_issue}` : '',
    bases.length > 0 ? `**Built on work that is not merged yet:** ${named}. Until that is merged, this pull request shows its commits too. Merge it first.` : '',
    `_Opened by BotTheBuilder for ticket #${item.id}._`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The delivery of a ticket's work. `loadConfig` and `configFor` are createHarnessConfig's (harness-settings.js);
 * `launcherStatus` gives the launcher's last answer, which the supervisor keeps.
 */
export function createDelivery({ db, launcher, now, githubApi, loadConfig, configFor, assertConfigured, launcherStatus }) {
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
      const pull = open[0] ?? (await api.call('POST', `/repos/${pushed.remote}/pulls`, { title: item.title, head: pushed.branch, base: pushed.base, body: pullBody(item, item.stacked_on.map((id) => db.getItem(id)).filter(Boolean)) }));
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
  function sendBack(item, text, noted, { reviewed = false } = {}) {
    const { steps } = loadPipeline(db, item.project);
    const code = steps.findIndex((step) => step.kind === 'code');
    // Seen is seen, moved or not: the same review or commit does not send the item back at a later time.
    db.setPull(item.id, noted);
    // reviewed: a person looked at the work as it stands (a review, not a failed check), so "since the last review" counts from here.
    const moved = db.moveItem(item.id, 'To Do', { actor: 'github', comment: text, resumeStep: code > 0 ? code : null, from: 'Review', seen: reviewed });
    if (moved === false && db.getItem(item.id).status !== 'Done') db.addComment(item.id, 'github', text);
    // The work is going to change: what was built on it goes back to wait for it.
    if (moved) sendBackBuiltOn(db, item);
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
      sendBack(item, text, { review: asked.id }, { reviewed: true });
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
      return { ...result, repo: repo || launcherStatus().default_repo || '' };
    } catch (err) {
      if (err.refused) throw Object.assign(new HttpError(409, `The branch of ticket #${item.id} could not be merged: ${err.message}`), { conflict: err.conflict === true });
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  /**
   * What a ticket's branch changes compared with the base branch of its
   * project's repository, and with the work of the tickets it is built on,
   * which is not the ticket's own: { found, branch, base, files, patch,
   * truncated, since, notes, built_on, repo }. With `sinceReview`, only what
   * changed since the commit the human last reviewed. Nothing is changed by
   * asking.
   */
  async function changes(item, { sinceReview = false } = {}) {
    assertConfigured();
    const repo = item.project;
    if (sinceReview && !item.reviewed_head) {
      throw new HttpError(409, `Ticket #${item.id} has not been taken out of Review before with a known commit, so there is nothing to count from. Ask for all its changes instead.`);
    }
    try {
      // built_on: the tickets whose work is on the branch too and is not this ticket's. since: the commit to count from.
      const extra = { ...(item.stacked_on.length > 0 ? { built_on: item.stacked_on } : {}), ...(sinceReview ? { since: item.reviewed_head } : {}) };
      const result = await launcher.diffTicket({ repo: repo || undefined, ticket: item.id, base: configFor(repo).base_branch, ...extra });
      return { ...result, built_on: item.stacked_on, repo: repo || launcherStatus().default_repo || '' };
    } catch (err) {
      if (err.refused) throw new HttpError(409, `The changes of ticket #${item.id} could not be read: ${err.message}`);
      throw new HttpError(502, `The harness launcher did not answer: ${err.message}`);
    }
  }

  return { publish, publishLater, mergePull, syncPulls, importIssues, deliveryFor, mergesOnDone, deliver, changes };
}
