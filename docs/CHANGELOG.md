# Changelog

One entry per completed ticket, newest first. Entries stand under the
version that carried them; an entry that names no version stands under the
next version after it. Each entry has the date, the title, what changed and
the files touched. An entry without a ticket number was asked for by the
owner directly, not through the board; the request is quoted where it was
recorded.

## 1.41.0

### 2026-12-12 · A ticket can be started on work that still waits for review

The request: "ok implement as suggested", after the suggestion to let a chain
of tickets run through unattended: "Stacking on a blocker's branch, opt-in.
[...] rejecting a base ticket makes the tickets built on it stale, so they
need to pick up the fixed branch and rerun from the code step."

- **The setting.** "Start tickets on work that waits for review" (Settings,
  pane General; `build_on_review` in the harness settings, off by default).
  With it, a To Do ticket whose blockers are all Done or in Review is taken.
  Work can be built on if an agent handed it over, in the same project, with
  every pipeline step satisfied, and it is not archived. `blockers_open` no
  longer names such blockers; the new `builds_on` does.
- **The branch.** The claim stores what the ticket is started on
  (`items.stacked_on`). The harness starts the ticket's branch from the base
  branch and merges the branches of those tickets into it: at every `code`
  step, with the base branch, and resolving conflicts as before; at every
  other step only in the working copy, so that a plan is made on that work.
  The prompt has a section that names the tickets and says their work is not
  to be redone or reported.
- **Only the ticket's own changes count as its own**: in the diff a step is
  shown, in the summary and the docs checklist, in the check that the first
  code step left work, and under Changes on the board. Both the harness
  (`own_base`) and the launcher (`DIFF_SCRIPT`) compare with what the branch
  was started from, worked out from the commits it shares with the base
  branch and with the branches it is built on; where those stand side by
  side, with their merge, made only to compare with. For a ticket built on
  nothing the result is the same as before.
- **Approval in order.** A ticket whose branch holds unapproved work cannot
  be moved to Done before that work is (409). When a ticket becomes Done or
  is deleted, it leaves the `stacked_on` lists of the others.
- **A rejection goes up the chain.** When a ticket leaves Review without
  becoming Done (on the board, or because of a review or failed checks on
  GitHub), the tickets built on it that are In Progress or in Review are
  moved back to To Do by the board, with a comment, to start again at the
  first code step once it is in Review again; and so on for what was built
  on them.
- A pull request for such a ticket names the pull request it is built on.
  Cards say `builds on #n` (To Do) or `built on #n`; the inspector says the
  same in a sentence.
- The database gets the column with `SCHEMA_VERSION` 2; existing tickets are
  built on nothing.

Files: `db/schema.js`, `db/items.js`, `db.js`, `server/stacking.js` (new),
`server/routes-human.js`, `server/routes-agent.js`,
`server/harness-settings.js`, `server/harness-control.js`,
`server/harness-delivery.js`, `server/clients.js`, `launcher.js`,
`harness_lib/gitrepo.py`, `harness_lib/run.py`, `harness_lib/diffparts.py`,
`harness_lib/prompts.py`, `public/index.html`, `public/app.js`,
`public/app/board.js`, `public/app/inspector.js`, `public/app/settings.js`,
`scripts/ui-smoke.mjs`, the tests (`agent`, `harness`, `launcher`,
`launcher-scripts`, `delivery`, `settings`, `database`), `openapi.json`,
`AGENT_API.md`, `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
`docs/CODEMAP.md`, `docs/CONVENTIONS.md`.

### 2026-12-12 · The changes of a ticket since the last review

The request: the same "ok implement as suggested"; the suggestion was "The
round-to-round diff. It makes the morning review of a deep stack fast enough
that stacking pays off."

- The harness reports the commit a ticket's branch stands at when it hands
  the ticket over (`head` of `POST /api/agent/items/:id/review`, optional
  for other agents; `items.submitted_head`). When a person takes the ticket
  out of Review (the human on the board, or a reviewer who requests changes
  on GitHub), that commit is kept as `items.reviewed_head`. Failed checks
  and moves by the board itself do not count as a review.
- `GET /api/items/:id/changes?since=review` shows what changed since that
  commit. The launcher's diff script counts from the commit brought up to
  date with what the branch has taken in from elsewhere since, so that a
  base branch (or a ticket it is built on) that was merged in between two
  rounds is not shown as the ticket's change. Where the two changed the same
  lines it shows both and says so (`notes`), and if the commit is gone it
  shows everything and says that.
- On the board, the Changes section of a ticket that was reviewed before
  opens on "Since the last review"; **Show All Changes** and **Show Changes
  Since Last Review** switch. Notes on lines work in both. The wording is in
  `changesText` (`public/diff.js`), without DOM access.
- The diff script no longer picks one of several commits a branch shares
  with its base where each was merged into the other: it takes all of them.
  Reading a diff still writes nothing to the repository: what it has to
  create to compare with goes to a folder of the helper container.

Files: `db/schema.js`, `db/items.js`, `server/validation.js`,
`server/routes-human.js`, `server/harness-delivery.js`, `launcher.js`,
`harness_lib/run.py`, `public/diff.js`, `public/app/changes.js`,
`public/app.js`, `public/index.html`, `scripts/ui-smoke.mjs`, the tests
(`agent`, `delivery`, `launcher`, `launcher-scripts`, `lessons`, `harness`),
`openapi.json`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
`docs/CODEMAP.md`.

How both were checked: `scripts/check.sh` (137 tests, none skipped; 130
click-through checks). The diff script against real git, in a repository
with a chain, two branches side by side, a base branch that moved on, a
rejected base, and the two cases it cannot separate. `harness.py` end to end
with the stand-in for Aider. And live, beside the running installation: a
chain of three tickets through real harness containers with a stand-in for
Aider, all three in Review without an approval; the first rejected, the
other two sent back and done again on the changed work; the diff since the
review; approval in order, with everything on `main` at the end. Not
checked: a real model on a real chain, and how the new badge, switch and
button look in a browser.

## 1.40.0

### 2026-12-05 · The rest of the review: smaller files, one set of pipeline rules, tidier documents

The request: "Fix them all one by one" (the findings of the review of the
whole project; the fixes that change what the product does are under 1.39.0).

- **The large files are split, without a change in behaviour.** `server.js`
  (3,367 lines) and `db.js` (1,479) are entry files of about 250 lines; their
  code is in `server/` (validation, CSV, workflow rules, token and key,
  pipeline configuration, outbound clients, the routes of each side, and the
  harness control as supervisor, settings and delivery) and `db/` (the schema
  with its upgrades, one file per table). `public/app.js` (3,400) is the
  entry of the page's script, with one module per part of the page in
  `public/app/` and the shared variables in `app/state.js`. `harness.py`
  (2,400) is the entry script of the package `harness_lib/`, which the
  launcher copies into each harness container with it. Every exported name
  is kept. The supervisor (841 lines) stays whole: its functions share a
  dozen variables. The convention "keep the file count low" is replaced by
  one that says where new code goes.
- **The pipeline rules are written once.** The harness had a copy in Python
  of the rules in `public/pipeline.js` (which steps run side by side, where
  a ticket goes from a stage). The board now sends what follows from them
  with the pipeline (`shape` in `GET /api/agent/pipeline`), and the harness
  answers from that. A harness that is sent no shape says that the board is
  older than it is.
- **The test file is fifteen files by area**, with the shared helpers in
  `test/helpers.js`; every test body is unchanged, and the suite runs in
  about half the time.
- **The README is a front page** (264 lines, from 1,210). How to use the
  tool is written once, in the user guide, which says "ticket" throughout.
  The changelog is grouped by version; the code map's file table can be read
  again.
- References that pointed at the README's former chapters (in `harness.py`,
  the Settings sheet, `.env.example`) point at the user guide.

How it was checked: `scripts/check.sh` after every merge (131 tests, 120
click-through checks); an undefined-name check on every moved file (eslint
`no-undef` for the JavaScript, pyflakes for the Python: none); the split
`harness.py` started on the harness image's own Python; the server started
for real on a temporary database; and the page in a headless Chromium on the
copy of the server with made-up tickets (every view opened, dragging, menus,
shortcuts, the log, Settings, the backup, the origin check; no page error).
Not run: a real model on a real ticket through the split harness.

## 1.39.0

### 2026-12-05 · Fixes from a review of the whole project

The request: "review the project holistically and see what can be made to
improve", and then, of the findings: "Fix them all one by one." Each fix is a
commit of its own.

Safety:

- **The GitHub token cannot be taken by what an agent wrote.** The push for
  a pull request ran `git push` inside the project's repository with the
  token in its environment, so a hook or a setting planted there by
  model-run code could read it. The push now runs from a throwaway
  repository, with no hook and no setting of the project's, and hands the
  token only to the configured GitHub address. The merge and diff helpers
  run with hooks off too (your own `post-merge` hook no longer runs on Done).
- **Only the board's own page may change anything.** A page on another port
  of this computer (an app an agent built, opened in the same browser) could
  send requests with the board's cookie. Requests that change something are
  now refused unless they come from the board's page or carry no browser
  headers at all (scripts, which need the key). The cookie holds a value
  derived from the key, not the key; unlocked browsers stay unlocked.
- **An agent cannot sign as "human", "github" or "BotTheBuilder".** Agent
  names are letters, digits, dot, underscore and hyphen.
- **A board key with "=", "+", a space or ";"** unlocks the browser; the
  link in the log carries it encoded.

Work that was lost or misreported:

- **A ticket's branch is never taken as the base branch.** With no base
  branch set and a ticket's branch checked out in the project folder, moving
  the ticket to Done "merged" it into itself and recorded a merge that never
  reached `main`. The base is then `main`, else `master`, else a refusal that
  says to set it in Settings.
- **A ticket keeps its branch when it is renamed**; two branches for one
  ticket are refused, naming both.
- **A restart of the board no longer loses a step.** The harness retries its
  requests for five minutes; if it gives up, only its ticket is tried again.
  A first code step that is run again counts what its branch already holds.
- **What you typed in a ticket is not thrown away without a word**: closing
  the inspector, opening another ticket, switching project or leaving the
  page asks first.
- **The merge moves the base branch only if it still stands where the merge
  found it.**
- **A move decided before a wait does not undo what happened during it**
  (409 if the ticket moved meanwhile).

Robustness:

- **Database upgrades happen whole or not at all**, after a copy of the file
  is written beside it (three are kept). **Download Backup** in the More
  menu, or `GET /api/backup`, gives a consistent copy at any time.
- **A step has one time limit, and it stops everything the step started.** A
  container that hangs anyway is stopped from outside after three time
  limits and ten minutes, alone, and its ticket put on hold.
- **The supervisor does one thing at a time**: ticks, Start and Stop no
  longer overlap.
- **A ticket whose project folder is gone no longer blocks the queue**; the
  yellow line names it.
- **Every failure of a step is said on the ticket**, also one nobody foresaw
  (a file that is not UTF-8, a screenshot command that hangs).
- **Harness containers have a limit on processes**, and on memory and
  processors if `.env` sets `HARNESS_MEMORY` and `HARNESS_CPUS`. One-off
  containers (merge, diff, push) have a time limit and no longer block each
  other.
- **The Aider image is a fixed version** (`paulgauthier/aider-full:v0.86.2`,
  the same image as `latest` was on this day), so a rebuild cannot silently
  change what the harness parses.
- **The board's image has the certificates git needs**: without them every
  push to GitHub over HTTPS failed.
- Small defects: the cap on lessons also holds for a lesson given with a
  rejection; a large JSON body gets the right message; and others.

The page:

- **Comments are shown as Markdown** (headings, lists, code, quotes, bold,
  italic, links), built with `textContent` from a structure that
  `public/markdown.js` reads: nothing in a comment becomes HTML.
- **The inspector can be made wider or narrower** by its left edge.
- **Archive Done Tickets…** in the More menu.

Workflow:

- **`scripts/check.sh` runs every check** (code map, tests, click-through)
  with only Docker; `npm run check` does the same on the Node.js at hand, and
  GitHub runs it on every push. It fails when tests were skipped.
- **41 test assertions that pinned lines of the page's script or stylesheet
  are gone**; the click-through checks that behaviour.
- The version is the same wherever it is written (a test holds it).

Changes you may notice: a first code step after a rejection that changes
nothing now passes if the branch already holds commits; with two branches for
one ticket in a repository, merge, diff and push refuse until one is deleted;
the server does not start if it cannot write the copy before an upgrade; and
the next build fetches the manifest of the pinned Aider image.

How it was checked: 130 tests (107 before) and 120 click-through checks,
through `scripts/check.sh`; the page fixes, the origin check and the backup
also in a headless Chromium on the copy of the server with made-up tickets;
the certificates with `git ls-remote` against GitHub in the old and the new
image. Not run: a real push to GitHub with a token, the restore commands in
the README, and anything against a real model.

### 2026-12-05 · More ways into Settings

The human wrote: "I think general settings for harness that would be used as a
default were lost along the way?" Nothing was lost (the stored settings were
read and were all there), but Settings had moved from a button beside the
harness to a gear at the foot of the left panel, which is easy to miss.
Offered two more ways in where it used to be, the human said: "yes, add
those".

What changed:

- **Settings…** in the More menu of the toolbar.
- **Harness Settings…** in the popover behind the harness button. It opens
  Settings on the General pane (what the harness works with unless a step
  or a project says otherwise), wherever Settings was left the last time.
- Both are only there where there is a harness, like the gear, which stays.

Files: `public/index.html`, `public/app.js`, `scripts/ui-smoke.mjs`,
`test/server.test.js`, `README.md`, `docs/USER_GUIDE.md`,
`docs/CODEMAP.md`, `docs/CHANGELOG.md`.

### 2026-12-05 · The harness log refreshes by itself

The request: "I want Harness Log to refresh automatically every 1.5 seconds".

What changed:

- The sheet behind **Log** in the toolbar asks for the live log of the
  harness again every 1.5 seconds for as long as it is open (and the page is
  looked at), one request at a time. Its Refresh button is gone there; the
  line above the log says that it refreshes by itself.
- New text does not disturb the reader: the log follows its end only if it
  was at its end, stays where the human has scrolled to otherwise, and is
  not refreshed while text in it is selected, so that it can be copied.
- The list that chooses whose log is shown (with several tickets under way)
  is only drawn anew when it has changed, so it does not close under the
  pointer.
- Closing the sheet in any way stops the asking. The stored log of an
  earlier run (from "Harness Runs" of a ticket) does not change and is not
  refreshed; it keeps its Refresh button.

How it was checked: a test of the wiring, three more checks in the
click-through check (the log is asked for again without a click, and no
more after the sheet is closed), and in a headless Chromium on the copy of
the server with made-up tickets: new text every 1.5 seconds, the place kept
when scrolled up, no refresh while text is selected, and no request after
Escape.

Files: `public/app.js`, `scripts/ui-smoke.mjs`, `test/server.test.js`,
`README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
`docs/CHANGELOG.md`.

## 1.38.0

### 2026-12-05 · The look and behaviour of a macOS app: toolbar, inspector, sheets, menus and shortcuts

The request: "Now I want us to think big and do a proper overhaul of design. I
want you to apply Apple Design Guidelines so the solution we're building gets
the Apple macOS native feel to it." Asked before work began, the human chose:
the look of macOS 26 (Liquid Glass); the look and the behaviour, not the look
alone; all four patterns offered (toolbar and sidebar, sheets and tabbed
Settings, the ticket as an inspector, menus and shortcuts); a mock-up to
approve first; the accent colour of their Mac; single keys as shortcuts; and
everything delivered at once. The mock-up was approved with one remark ("it
seems the drag and drop of tickets between lane got lost?": the mock-up had
none, the board never lost it), and the page was then rebuilt in its style.

What changed:

- **The look.** A new stylesheet built on tokens: text, surfaces, glass,
  shadows and Apple's system colours, each for light and dark, which follow
  the system. The accent colour is the one set in System Settings where the
  browser tells (Safari does; Chrome uses its own blue). Glass is used for
  what floats (the panel at the left, the toolbar, menus, popovers, sheets,
  messages), plain surfaces for content. The system's "Reduce transparency",
  "Increase contrast" and "Reduce motion" are respected. The text is the
  system font at 13 points. Symbols are drawn for the page. Buttons, menus
  and titles are in Title Case, and the page says "ticket" where it said
  "item".
- **Toolbar and panel.** The panel at the left floats, and the board scrolls
  under it; "New Project" and Settings (a gear) are at its foot. The top bar
  became a toolbar: the project on screen and its number of tickets; the
  harness as a dot and a few words, with the rest in a popover (details, the
  tickets in hand, "Start automatically") and Start or Stop and Log beside
  it; Pipeline, Filters and More, each a toolbar item of its own (they
  shared one piece of glass at first; the human: "Those 3 have nothing to do
  with each other so there's no point in making it visually like one
  section"); the search field and "New Ticket".
  Suggestions, Lessons, Plan Tickets, Import CSV, the API documentation and
  the list of shortcuts are in the More menu, which carries a dot when
  suggestions or proposed lessons wait.
- **The toolbar ends at the inspector.** At first its right end (the search
  field and "New Ticket") stood above the open ticket. The human: "when 'New
  ticket' is clicked and the side panel opens, the search bar remains fully
  visible and on top. That is not correct." The inspector is now a pane of
  its own from the top of the window that lies over the end of the toolbar.
  The toolbar of the pipeline editor ends at the settings of the chosen
  step, which go under the blocks at 1100 pixels or less (was 900). Toolbar
  items drop their words by the toolbar's own width.
- **Nothing moves when a ticket opens.** For a while the board made room
  for the inspector, so every column and toolbar item shifted with each
  ticket opened and closed. The human: "it's not good that the whole board
  and everything shifts left and right as you open the side view of
  tickets. It's too much moving around." The inspector now lies over the
  right of the board; what is under it stays where it is.
- **Filters.** The search field is always in the toolbar; the other filters
  are in a popover. Filters in force are named in a line under the toolbar
  and mark the Filters button. The bar that could be hidden, and the
  preference for it, are gone.
- **The ticket as an inspector.** A ticket opens in a pane at the right,
  over the board, with its title above four tabs: Details, Work (changes,
  delivery, harness runs, replay), Comments (with their number) and
  Activity. Delete, Archive and Save are at its foot; a ticket in Review also
  has Reject and Approve there, and Approve is then the marked button (it
  asks for the docs to be checked unless the box in Details is ticked). A
  ticket with an open question or on hold opens on its comments.
- **Sheets and Settings.** Pop-ups became sheets. Settings is one window
  with seven panes (General, Models, Budgets, GitHub, Notifications, Long
  Tickets, This Project) and one Save for all of them, which closes it;
  after a new address of a model server it stays open on Models to show
  what was found. API keys and the import of GitHub issues still act at
  once.
- **Alerts.** Every question that was a box of the browser is an alert of
  the page: deleting a ticket, removing an attachment, resetting or removing
  a pipeline, dropping unsaved changes to a pipeline, sending a ticket back
  after a merge conflict. Cancel stands first; for what cannot be undone the
  action is marked and the Return key presses Cancel. Rewording a lesson is
  a small sheet.
- **Menus.** A right-click on a ticket (or the menu key) offers Open, Move
  To with the five columns, Archive and Delete. An archived ticket's menu
  has no columns.
- **Shortcuts.** N new ticket; / or Command-F search; arrows between
  tickets and Return to open; Command-S saves the ticket or the pipeline;
  Command-Return sends a comment; P the pipeline editor; comma Settings;
  [ the project list; Escape closes the menu or the ticket; ? lists them
  (Control in place of Command elsewhere than on a Mac). Single keys do
  nothing while a field has the cursor or a sheet is open.
- **Dragging.** As before, and the column a ticket would land in is now lit
  while it is dragged.
- **The pipeline editor** has a toolbar of its own (Board, the number of
  steps and stages, whose steps these are, "Edited", Timings, Reset, Save),
  blocks with a symbol for the kind of step, and its settings in grouped
  forms.
- **Fixed on the way.** "Plan Tickets" (formerly "Plan tickets") stayed
  hidden after loading the page until something about the projects changed,
  because whether there is a harness was not yet known when the list was
  first drawn. It is now shown as soon as that is known. Opening another
  ticket, or another tab, starts at its top.
- In windows under 900 pixels wide the panel at the left is shown as its
  rail (it was 700), so that the toolbar has room.

How it was checked: the tests (106) and the click-through check on a
simulated page (106 checks, now also the board, its menus and popovers, the
inspector, the shortcuts and Settings). With the human's permission the page
was also photographed in light and dark in a headless Chromium, on a
throwaway copy of the server with made-up tickets and no network. Not seen:
the page in Safari or on a Mac's own fonts (the test browser has neither San
Francisco nor its weights), the accent colour following System Settings, and
the views the test copy had no data for (a diff with notes, attachments with
pictures, the table of replays, lists of suggestions and plans, harness
runs).

Files: `public/index.html`, `public/style.css`, `public/app.js`,
`public/filters.js` (`filterTokens`), new `public/floating.js` and
`public/shortcuts.js`, `scripts/ui-smoke.mjs`, `test/server.test.js`,
`README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
`docs/CONVENTIONS.md`, `docs/CODEMAP.md`, `package.json`,
`package-lock.json`, `openapi.json`.

## 1.37.0

### 2026-12-04 · A visual Pipeline editor, steps side by side, and paths that depend on the outcome

The request: "The Pipeline steps editor I want to be visual. So user can
visually order steps, each step is like a little block, when they click each
step they can fine tune settings for that step such as instructions, which AI
to use, etc. The same things they can do today in the "primitive" UI." Asked
before work began, the human chose: blocks from left to right; a page of its
own rather than a pop-up; the settings of the chosen block in a panel beside
the blocks; a Save button; and, beyond the editor, three kinds of branching
(checks side by side, a send-back target of one's own choice, paths by
outcome), with steps side by side all left to finish before the ticket moves,
and everything delivered at once.

What changed:

- **The editor.** "Pipeline" opens a view in place of the board. Steps are
  blocks in columns from "Start" to "Your review", with arrows for where a
  ticket goes (solid: satisfied; dashed: not satisfied; faint: the default;
  strong: chosen). Clicking a block shows its settings beside the blocks;
  "Start" shows what applies to every step. Blocks are dragged onto a gap to
  move them, or onto a column to stand side by side; "+" adds a step in a
  gap, "+ beside" in a column; every move is also a button or a list in the
  settings. Blocks that lack something are highlighted and listed. Nothing
  is saved before "Save pipeline"; leaving, switching project or closing the
  page with changes asks. The old form in a pop-up is gone.
- **Steps side by side.** A step with `parallel: true` runs beside the step
  before it; together they are a stage. The harness starts a container for
  each (within "Tickets worked on at the same time"), the ticket leaves the
  stage when all have reported, and if one or more are not satisfied it
  takes the "not satisfied" way once, with a comment that names them. Only
  steps that do not change the code may share a stage.
- **Exits of a stage.** `on_done` (a later step, or "end") and
  `on_send_back` (any other stage) on the first step of a stage. Going back
  is a send-back and is limited; going on is not.
- New item field `stage_done` (database column of that name, added on
  start); the step report answers `stage_waiting` and `moved_on`; question
  and usage reports take `step`; a worker in `GET /api/harness` has `beside`
  and `reported` when its ticket is on several steps.
- The launcher runs several containers for one ticket if each is told a
  step of its own (`HARNESS_STEP`, label `botthebuilder.step`). Found in a
  live run: before this it refused the second one, and the ticket stood
  still.
- `harness.py` does the step it is started for, or the first that is
  waiting, and words "DONE", "SEND BACK" and the new "NOT SATISFIED" by where
  they lead.
- The card of a ticket on several steps says "steps 3–4/6: Review + Tests (1
  of 2 done)".
- New file `public/pipeline.js` with the rules of a pipeline's shape, used
  by server and editor; the send-back rule moved there from `server.js`.
- New file `scripts/ui-smoke.mjs`: a click-through of the page on a simulated
  page, since no browser was at hand. It found one bug before release (a
  click on "+ beside" also deselected the new step).
- Existing pipelines are untouched: without the new fields a pipeline is the
  straight line it was, and all earlier tests pass unchanged.
- API version is now 1.37.0.

Checked: 103 tests; the click-through (53 checks); and a live run in a
separate stack with real containers, in which three steps of one ticket
started in the same second in three containers and an unsatisfied review led
on to the fix step. Not checked: how the editor looks. It has not been seen
in a browser.

Files touched:

- `public/pipeline.js` (new), `public/app.js` (the editor: `renderPipeline`,
  `renderPipelineFlow`, `drawPipelineArrows`, `renderPipelineInspector`,
  `renderPipelineStatus`, `stepModelFields`, `movePipelineStep`,
  `addPipelineStep`, `openPipeline`, `closePipeline`, `savePipeline`; the
  card badge), `public/index.html`, `public/style.css`
- `server.js` (`validatePipeline`, `startStep`, the step, question, usage
  and claim routes, the supervisor: `queue`, `stageSteps`, `openRun`,
  `launch`, `runOutcome`), `db.js` (`reportStep` in place of `completeStep`,
  `noteRunOutcome`, `noteRunUsage`, migration), `launcher.js` (`harnessSpec`,
  `start`, the status of a slot), `harness.py` (`stages_of`, `stage_of`,
  `stage_exits`, `automatic_back`, `send_back_target`, `after_done`,
  `build_prompt`, `step_verdict`, `run_step`, `main`)
- `scripts/ui-smoke.mjs` (new)
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-12-04 · The name BotTheBuilder heads the panel at the left

The request: "botthebuilder banner that's in top left should be a part of the
resizable left-side banner/panel you just made instead of the "project view"".

What changed:

- The heading "BotTheBuilder" moved from the top bar into the head of the
  panel at the left, with a mark "B" in front of it. Minimised, the mark is
  what stays, above the button that opens the panel again.
- The panel is therefore always there. What appears only once there are
  projects (or a harness) is its project list, `#project-list`.
- The top bar starts with the harness box.

Files touched:

- `public/index.html`, `public/app.js` (`refreshProjects`, `renderSidebar`),
  `public/style.css`
- `test/server.test.js`
- `docs/USER_GUIDE.md`, `docs/CODEMAP.md`, `docs/CHANGELOG.md`

### 2026-12-04 · Projects are listed in a panel at the left

The request: "Instead of a project dropdown at the top page, I want projects
to be listed in a new left side panel that is resizable and can be "minimized"
showing only initials of the project".

What changed:

- The "Project" dropdown in the top bar is gone. A **Projects** panel at the
  left lists every project as a button: a coloured badge with its initials,
  its name and its number of open tickets. The project on screen is
  highlighted; a click switches. "New project" is at the bottom of the panel.
- The panel's right edge can be dragged to resize it (160 to 480 pixels;
  arrow keys work too).
- It can be minimised to a rail that shows only the initials: with the «
  button, by dragging the edge far to the left, or by double-clicking the
  edge. Initials are the first letters of the first two words of a name,
  where a capital inside a name starts a word ("BotTheBuilder" is BT).
- Width and state are kept in the browser (`localStorage`). On a screen
  narrower than 700 pixels the panel is always the rail.
- New file `public/sidebar.js` with that logic, free of the DOM and tested.
  No change to the API.

Files touched:

- `public/sidebar.js` (new), `public/app.js` (`refreshProjects`,
  `renderSidebar`, `setSidebar`; `projectLabel` removed),
  `public/index.html`, `public/style.css`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-12-04 · A click outside a pop-up closes it

The request: "I want every modal/pop-up to be closable by clicking outside
it's frame. So when in center of the screen I get to see a modal such as
harness settings or pipeline settings i want to be able to close that
modal/pop-up by clicking outside of it."

What changed:

- All twelve dialogs of the board close when the dimmed area around them is
  clicked. It is the same as pressing Escape: nothing is saved, and the
  reject and approve dialog takes it as Cancel.
- The dialog that asks for the board key stays, as it does on Escape.
- Only a click that both begins and ends outside the frame counts, so
  selecting text in a field and letting go of the mouse outside it closes
  nothing.
- New file `public/dismiss.js` with that logic, tested with a stand-in for
  a dialog. No change to the API.

Files touched:

- `public/dismiss.js` (new), `public/app.js`
- `test/server.test.js`
- `docs/USER_GUIDE.md`, `docs/CODEMAP.md`, `docs/CONVENTIONS.md`,
  `docs/CHANGELOG.md`

## 1.36.0

### 2026-12-03 · Long tickets: a summary of the conversation, and long diffs read in parts with an index

The request: "I need a way to handle the Limits you highlighted to me. Can you
implement 2 systems for me. 1st system is for summarisation like "compress"
feature. 2nd is intelligent breakdown that allows agents to work with diffs
beyond 20.000 characters by breaking it into chunks. When chunks are being
broken, agent should keep track of variables and function calls so they know
what appears in each chunks. Sort of like indexing?" The limits were: nothing
of a ticket's conversation was ever summarised, so it could outgrow a model's
context; a report step saw only the first 20,000 characters of a diff; and a
code step was told nothing of what had been changed.

What changed:

- **Summary of the conversation.** When the comments on a ticket would take
  more than `history_chars` characters in a prompt (default 30000; 0: never),
  the harness has the step's model summarise the older ones before the step,
  and hands the summary in (`POST /api/agent/items/{id}/digest`). Steps are
  then given the summary, what `human` and `github` wrote in those comments
  word for word, and the newest comments in full. The summary is rolling: a
  later one starts from the one there is. If it cannot be written, or is no
  shorter than what it replaces, the step gets the conversation as it is.
- The human can ask for a summary on a ticket (`POST
  /api/items/{id}/digest`, "Summarise for the model") and discard one
  (`DELETE`, "Discard the summary"). The ticket dialog says what the model
  is given, shows the summary, and marks the comments it covers. Comments
  are never changed.
- **Long diffs in parts, with an index.** A diff longer than `diff_chars`
  (default 20000) is broken into parts of that size: at file borders,
  between hunks, or inside a hunk, each piece a readable diff with correct
  line numbers. An index says for every part its files and lines, what it
  defines, changes inside of and removes, what it uses from which other
  part (with the defining line), and what it calls outside the change. With
  Aider a report step reads the parts one by one, taking notes, and writes
  its result from the notes; agents that read files themselves get the index
  and the command. Up to `diff_parts` parts are read (default 8; 0: cut the
  diff off as before); what lies beyond is indexed and named as not covered.
- A code step is given the index of what earlier steps changed, which also
  makes Aider open those files.
- Three settings under "Long tickets" in Settings, passed to the harness as
  `HARNESS_HISTORY_CHARS`, `HARNESS_DIFF_CHARS` and `HARNESS_DIFF_PARTS`.
- Several calls of Aider in one run: each is a conversation of its own, and
  their cost is added up (it used to be the last call's).
- New item fields `digest` and `digest_wanted`; database columns `digest`,
  `digest_upto`, `digest_at`, `digest_wanted` (added on start).
- API version is now 1.36.0.

Checked with real Aider and a local model in a separate stack: a 7,566
character diff at 4,000 per part was reviewed in three parts (the notes on
one part referred to `parseTags()` in store.js "[part 3]" from the index),
and a 5,050 character conversation was summarised in 2,039. Not checked with
Claude Code, which is not installed here.

Files touched:

- `harness.py` (`split_diff`, `split_file`, `index_part`, `diff_index`,
  `file_index`, `render_index`, `branch_changes`, `changes_section`,
  `conversation`, `summarise_conversation`, `summary_prompt`,
  `summary_batches`, `ask_model`, `build_prompt`, `run_model_step`,
  `run_aider`, `aider_command`, `run_process`, `note_aider_usage`;
  `branch_diff` removed)
- `server.js` (settings, `harnessEnv`, the three digest routes), `db.js`
  (`setDigest`, `requestDigest`, `clearDigest`, `toItem`, `getItemDetail`,
  migration)
- `public/digest.js` (new), `public/app.js`, `public/index.html`,
  `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-12-03 · The harness no longer takes the image's empty /cache folder for a download cache

Found while checking, at the human's request, that every pipeline step is
handed the results of the steps before it (it is; see `docs/TECHNICAL.md`,
"Harness"). The log of every run said "using the project's download cache at
/cache", also with the setting off: the folder exists in the harness image so
that a volume mounted there is writable, and the harness took its presence
for a cache. Nothing was shared (without the volume the folder is the
container's own and is discarded with it), but the line was wrong.

What changed:

- The launcher tells the harness that a cache is mounted
  (`HARNESS_CACHE_DIR=/cache` in the container's environment, only together
  with the volume). Without that the harness uses none and says nothing.

Files touched:

- `launcher.js` (`harnessSpec`), `harness.py` (`CACHE_DIR`, `use_cache`),
  `test/server.test.js`, `docs/CHANGELOG.md`

### 2026-12-03 · The pipeline editor offers a choice of models for a step

The request: "I would like to have better UI/UX for setting up a model that's
specific to a step in the pipeline. Currently it's like a text form and it's
not clear what user should even put in there".

What changed:

- "Model for this step" in the Pipeline editor is a list instead of an empty
  text field. First "As in Settings: <what that is now>"; then the models
  that can be meant for the step: the models of the local LLM server (the one
  in use marked), or the short names the step's coding tool knows, grouped by
  provider, those with a stored key first; then models used here before; and
  "Another model…", which opens a field for a name.
- A line under it explains what belongs there, and a warning appears when the
  choice cannot work: no key for Claude Code, no model set anywhere, a model
  the LLM server does not offer.
- The coding tool list of a step ("Coding tool for this step", formerly "Done
  with") says what "As in Settings" is. Changing the tool resets the step's
  model, since names differ between tools.
- New file `public/models.js` (`modelChoices`) with that logic, free of the
  DOM and tested.
- Fix in `harness.py`: with a local LLM server set up, a step done with
  Claude Code that names no model was given the server's model name. It now
  runs with Claude Code's own default.
- No change to the API: a step's `model` is still any well-formed name.

Files touched:

- `public/models.js` (new), `public/app.js` (`stepModelFields`,
  `chosenModel`, `modelsUsedWith`, `renderPipelineDraft`,
  `readPipelineDraft`, `openPipeline`), `public/style.css`, `harness.py`
  (`claude_command`)
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-12-03 · A features section at the top of the README

The request: "add a features section near the top that highlights
marketing-style what this product allows you to do".

What changed:

- `README.md` has a new section "Features" right after the introduction: what
  the product lets you do, in four groups (hands-off work, models and budget,
  review, staying in charge). It describes what exists; every point is
  explained further down in the same file.
- The list of rules that used to follow the introduction is now under its own
  heading, "How it works".
- The human put a screenshot of the board above the title (on GitHub). The
  test that checks the product's name in the README now allows a picture
  before the first heading.
- No change to the code or the API.

Files touched:

- `README.md`, `docs/CHANGELOG.md`, `test/server.test.js`

## 1.35.0

### 2026-12-03 · A download cache per project

The request: "Implement all of the suggestions one by one". Second of the two
fixes named with the suggestions: fresh containers reinstalled every
dependency in every step.

What changed:

- New harness setting `dep_cache` (off by default). With it, the launcher
  mounts the Docker volume `botthebuilder-cache-<project>` into the project's
  harness containers at `/cache` (`POST /start` takes `cache: true`; the
  launcher names the volume, `cacheVolume`).
- `harness.py` points npm, yarn, pnpm, pip, uv, Go and Cargo at folders in it
  (`use_cache`), for the coding tool and for the commands of test and
  screenshot steps (`command_env`). Without a writable `/cache` nothing
  changes.
- `Dockerfile.harness` creates `/cache` for the harness's user, so that a new
  volume is writable. `HARNESS_CACHE_DIR` is a host-only setting.
- UI: a checkbox in Settings.
- API version is now 1.35.0.

Files touched:

- `launcher.js` (`cacheVolume`, `harnessSpec`, `start`, `handle`,
  `HOST_ONLY`), `server.js` (`dep_cache`, `mergeHarnessConfig`, `launch`,
  `launcherClient`, `getConfig`), `harness.py` (`CACHE_DIR`, `CACHE_ENV`,
  `use_cache`, `command_env`, `run_command`, `run_screenshots`, `main`),
  `Dockerfile.harness`
- `public/index.html`, `public/app.js`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.34.0

### 2026-12-03 · The board is locked with a key, so that an agent cannot approve its own work

The request: "Implement all of the suggestions one by one". First of the two
fixes named with the suggestions: the human endpoints had no auth and were
reachable from the agent's network, so a container there could move a ticket
to Done.

What changed:

- Every route under `/api` that is not under `/api/agent` now needs the
  board key. Without it the answer is 401 with `locked: true`.
- The key is `BOARD_KEY`, or is generated on first run, stored in the
  database (`board_key`) and printed in the startup log on every start,
  together with a link `http://127.0.0.1:8000/?key=...`. `BOARD_KEY=off`
  switches the lock off.
- It is accepted as the cookie `btb_key`, in the header `X-Board-Key`, or as
  a bearer token. New endpoint `POST /api/unlock` sets the cookie; `GET
  /?key=...` does too and redirects to `/`.
- The agent token does not open the human routes, and the board key does not
  open the agent routes. The key is not given to the launcher or to harness
  containers.
- UI: a locked board shows a dialog that asks for the key.
- API version is now 1.34.0.

After upgrading, open the link from `docker compose logs botthebuilder` once
in each browser. Scripts that use the human API need the header.

Files touched:

- `server.js` (`resolveBoardKey`, the lock in `createApp`, the two routes,
  the error handler, startup)
- `public/index.html`, `public/app.js` (`askForKey`, `unlock`, `api`,
  `refreshProjects`, `refresh`)
- `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.33.0

### 2026-12-03 · Notes on single lines of a ticket's changes

The request: "Implement all of the suggestions one by one". Ninth of the
suggestions.

What changed:

- While a ticket is in Review, a line of its diff can be clicked to note
  what should change there. New table `review_notes`; new endpoints
  `POST /api/items/{id}/notes` and `DELETE /api/items/{id}/notes/{note}`; an
  item's detail has `notes` (for the human only).
- A rejection sends the notes: they are put after the rejection comment,
  each with its file, line and the line as it stood in the diff, and are then
  removed. A rejection that has notes needs no other comment. Notes of a
  review that ends otherwise are dropped.
- New file `public/diff.js` (`parsePatch`): which file and line each line of
  a diff is.
- UI: clickable lines and notes in the diff dialog, "Reject with these
  notes…", and a line in the reject dialog that says how many notes go along.
- API version is now 1.33.0.

Files touched:

- `db.js` (table `review_notes`, `listNotes`, `addNote`, `deleteNote`,
  `clearNotes`, `getItemDetail`), `server.js` (`notesText`, the move route,
  the two routes)
- `public/diff.js` (new), `public/index.html`, `public/app.js` (`showDiff`,
  `patchLine`, `writeNote`, `noteRow`, `ask`), `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.32.0

### 2026-12-03 · Lessons from rejections, and replays

The request: "Implement all of the suggestions one by one". Eighth of the
suggestions.

What changed:

- New table `lessons`: short rules of a project that every report and code
  step of its tickets is given, after the general instructions.
  `GET /api/agent/pipeline` returns the active ones as `lessons`.
- The human adds a lesson while rejecting (`lesson` in
  `POST /api/items/{id}/move`) or directly; new endpoints `GET` and
  `POST /api/lessons` and `PATCH /api/lessons/{id}`. At most 30 in force per
  project.
- An agent can propose a lesson (new endpoint
  `POST /api/agent/items/{id}/lessons`; `LESSON:` lines in a step's answer).
  A proposal is `pending` and has no effect until the human keeps it.
  `GET /api/projects` reports `lessons` (proposals waiting) per project.
- Replays: new endpoint `POST /api/items/{id}/replay` copies an item into
  Backlog with `replay_of` and, optionally, a model and coding tool. New item
  fields `run_model` and `run_tool` (editable on any item): what every model
  step of that item is done with, ahead of the step's and the settings'.
- New endpoint `GET /api/items/{id}/compare`: an item beside its replays,
  with runs, time, send-backs, tokens and cost.
- UI: "A lesson for later tickets" in the reject dialog; a Lessons dialog;
  Replay with the comparison table in the ticket panel.
- Existing databases get the new columns on startup.
- API version is now 1.32.0.

Files touched:

- `db.js` (table `lessons`, `items.replay_of`, `items.run_model`,
  `items.run_tool`, `migrate`, `replayItem`, `replayFamily`, the lesson
  functions, `insertItem`, `EDITABLE`), `server.js` (`itemFields`, the move
  route, `openRun`, `projects`, the seven routes, `GET /api/agent/pipeline`),
  `harness.py` (`build_prompt`, `propose_lessons`, `step_tool`,
  `run_model_step`, `run_step`, `main`)
- `public/index.html`, `public/app.js` (`showLessons`, `submitLesson`,
  `loadComparison`, `createReplay`, `ask`, `requestMove`, `renderPanel`,
  `refreshProjects`)
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.31.0

### 2026-12-03 · Screenshot steps: seeing what a change looks like

The request: "Implement all of the suggestions one by one". Seventh of the
suggestions.

What changed:

- New step kind `screenshot`, with `url` (1 to 5 addresses on `localhost`)
  and an optional `command`. The harness starts the app in the ticket's
  working copy, waits until it answers, takes a picture of each page in
  headless Chromium (Playwright, which the harness image already has) and
  attaches the pictures to the ticket. The step's comment lists them with the
  errors the page logged. No model is used.
- If the app does not come up, the ticket goes back to the nearest code step
  with what the app printed, like after a failing test (`CHECK_KINDS`).
- New agent endpoint `POST /api/agent/items/{id}/screenshots` (PNG or JPEG,
  8 per item, In Progress only; `fresh=1` replaces the step's earlier
  pictures). Attachments have `source` (`human` or `agent`) and `step`. The
  limit of 10 attachments now counts the human's only.
- Later steps are shown the screenshots like other attached images, and are
  told which pictures the harness took.
- New host setting `HARNESS_SCREENSHOT_CMD` for an image without Playwright.
- UI: the kind "Screenshot" in the Pipeline editor with its two fields;
  screenshots are marked in the ticket's attachments.
- Existing databases get the new columns on startup.
- API version is now 1.31.0.

Files touched:

- `harness.py` (`run_screenshots`, `take_pictures`, `page_answers`,
  `CHECK_KINDS`, `send_back_target`, `fetch_attachments`, `build_prompt`,
  `run_step`), `server.js` (`STEP_KINDS`, `CHECK_KINDS`, `sendBackTarget`,
  `validatePipeline`, `openRun`, the route), `db.js` (`attachments.source`,
  `attachments.step`, `migrate`, `addAttachment`, `countAttachments`,
  `listAttachments`, `clearScreenshots`), `launcher.js` (`HOST_ONLY`)
- `public/app.js` (`renderPipelineDraft`, `readPipelineDraft`,
  `attachmentRow`)
- `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.30.0

### 2026-12-03 · Delivery by pull request on GitHub, and issues as tickets

The request: "Implement all of the suggestions one by one". Sixth of the
suggestions.

What changed:

- New setting `delivery`: `merge` (as before, the default) or `pr`, shared
  and per project. New settings `github_token` (write-only; the answer has
  `github_token_set`) and `pr_ci_reject`.
- With `pr`, an item that is submitted for review has its branch pushed to
  the repository's remote `origin` on GitHub and a pull request opened. New
  item fields `pull` and `github_issue`. New endpoint
  `POST /api/items/{id}/pr` to publish, or publish again.
- The supervisor asks GitHub about open pull requests about once a minute:
  the checks are shown (`pull.ci`), a review that requests changes rejects
  the item, failing checks reject it too if `pr_ci_reject` is on (once per
  commit), and a pull request merged on GitHub moves its item to Done. Such
  rejections are made by the actor `github`.
- Moving an item with an open pull request to Done merges the pull request
  on GitHub; if GitHub refuses, the item stays (409).
- New endpoint `POST /api/projects/{name}/github/import`: every open issue of
  the project's GitHub repository becomes a Backlog item, once.
- The launcher has a new operation, `POST /push`, which runs the one-off
  container `botthebuilder-repo-push`: the repository read-only, a network,
  a fixed script that pushes only the ticket's own branch to the
  repository's own `origin`, and only on the GitHub of the host's
  configuration (`HARNESS_GITHUB_URL`). `GITHUB_API_URL` sets the API
  address for the board.
- UI: delivery, token and the checks setting in Settings; delivery per
  project; "Import GitHub issues"; the pull request and its checks on the
  card and in the ticket; "Open pull request".
- Existing databases get the new columns on startup.
- API version is now 1.30.0.

Not checked against GitHub itself: the tests use a stand-in for its API, and
the push script is run against a local git remote.

Files touched:

- `launcher.js` (`PUSH_SCRIPT`, `pushSpec`, `pushTicket`, `readConfig`,
  `handle`), `server.js` (`githubClient`, `pullBody`, `publish`,
  `publishLater`, `syncPulls`, `syncPull`, `sendBack`, `mergePull`,
  `importIssues`, `deliveryFor`, `mergeHarnessConfig`, `saveProjectSettings`,
  `launcherClient`, the move route, the two routes), `db.js` (`items.pull`,
  `items.github_issue`, `migrate`, `setPull`, `itemsWithOpenPulls`,
  `issueNumbers`, `insertItem`, `toItem`), `harness.py` (`build_prompt`)
- `public/index.html`, `public/app.js` (`card`, `renderPanel`,
  `renderSettings`, `renderProjectSettings`)
- `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.29.0

### 2026-12-03 · From a goal to tickets, and tickets that say too little

The request: "Implement all of the suggestions one by one". Fifth of the
suggestions.

What changed:

- New table `plans`. A plan is a goal for a project; an agent proposes the
  tickets for it, and the human turns the proposal into Backlog items.
- New human endpoints: `GET` and `POST /api/plans`, `GET` and
  `DELETE /api/plans/{id}`, `POST /api/plans/{id}/accept` (with `skip`) and
  `POST /api/plans/{id}/retry`. New agent endpoints:
  `GET /api/agent/plans/{id}` and `POST /api/agent/plans/{id}/result`.
- The supervisor starts a harness container for a waiting plan, ahead of
  tickets and also with auto-start off, with `HARNESS_PLAN` set. `harness.py`
  then has the coding tool read the project and write up to 12 tickets as a
  JSON list, and hands the proposal in. A run that hands nothing in fails the
  plan; it never holds the harness.
- Accepting creates the items in one transaction; a proposed ticket's
  `depends_on` becomes the item's `blocked_by`. The agent still cannot
  create items.
- New file `public/ready.js` (`readyProblems`): a ticket lacks detail if its
  description is shorter than 30 characters or it has no acceptance
  criteria. The board marks such cards in Backlog and To Do with "needs
  detail". New harness setting `require_ready` (off by default): the harness
  then leaves such tickets in To Do. `GET /api/harness` has `unready` and
  `planning`.
- UI: "Plan tickets" in the top bar with a dialog for the goal, the proposal
  and its decision; the badge; the setting; the yellow line names tickets
  that are not taken.
- API version is now 1.29.0.

What a planning run used is kept on the plan and is not counted against the
budgets.

Also fixed, from the previous change: after a restart of the server, the
container of a ticket that had been put on hold held the whole harness again
until Start was pressed. The supervisor now works out from the recorded runs
which failed containers were dealt with (`settled`, `db.lastRunInSlot`).

Files touched:

- `db.js` (table `plans`, `createPlan`, `getPlan`, `listPlans`, `nextPlan`,
  `runningPlans`, `startPlan`, `finishPlan`, `retryPlan`, `discardPlan`,
  `acceptPlan`), `server.js` (`planTickets`, `withoutTickets`, `launchPlan`,
  `recordPlans`, `freeSlots`, `tick`, `ready`, `view`, `mergeHarnessConfig`,
  the eight routes), `harness.py` (`PLAN`, `plan_prompt`, `parse_tickets`,
  `make_plan`, `main`)
- `public/ready.js` (new), `public/index.html`, `public/app.js`
  (`showPlans`, `proposedTicket`, `submitPlan`, `card`, `harnessNotice`)
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.28.0

### 2026-12-03 · Running unattended: holds, retries and notifications

The request: "Implement all of the suggestions one by one". Fourth of the
suggestions.

What changed:

- A step that fails no longer stops the harness. Its ticket is put on hold
  (`hold_kind` `failed`; `stalled` for a run that ended without completing
  its step) and the harness goes on with the other tickets. The ticket is
  continued with `POST /api/items/{id}/resume` (the Resume button), no longer
  with Start.
- `harness.py` exits with the new code 3 when a step failed because the model
  provider had trouble (rate limit, overload, connection, 5xx). Such a step
  is tried again by itself after 1, 5, 15, 30 and 60 minutes, as often as the
  new setting `retry_limit` allows (default 2, 0 to 5); then the ticket is
  put on hold. New item fields `retries` and `retry_at`. Nothing is started
  during the wait; Start ends it.
- New harness state `waiting` (with `detail`) for what passes by itself: the
  wait before a retry, and the used-up budget for 24 hours (which was
  `needs_config` in 1.27). `GET /api/harness` also has `retrying`,
  `reviews`, `held_reason` and `notify_error`.
- Everything is still held until Start after a stop by the human and after a
  configuration problem (exit code 2), and now also when the last three runs
  all failed (`held_reason`).
- Notifications: new settings `notify_url` (write-only; the answer has
  `notify_url_set`) and `notify_events` (`question`, `review`, `hold`,
  `stopped`). The server POSTs `{event, title, message, text, ticket}` to
  the address. New endpoint `POST /api/harness/notify-test`.
- UI: the settings for retries and notifications, a button for notifications
  in the browser (Notification API, decided by `harnessEvents` in
  `public/notice.js`), the status "waiting", and new wording of the yellow
  line. The comment of a failed step now says to press Resume.
- "Notifications" is no longer out of scope in `docs/CONVENTIONS.md`.
- Existing databases get the new columns on startup.
- API version is now 1.28.0.

Files touched:

- `server.js` (`settle`, `breaker`, `cooling`, `pause`, `notify`,
  `testNotification`, `forget`, `postNotification`, `NOTIFY_EVENTS`, `held`,
  `view`, `tick`, `start`, `mergeHarnessConfig`, `getConfig`, the routes),
  `db.js` (`items.retries`, `items.retry_at`, `migrate`, `scheduleRetry`,
  `clearRetryTimes`, `lastEndedRuns`, `completeStep`, `claimItem`,
  `moveItem`, `submitReview`, `resumeItem`), `harness.py` (`Transient`,
  `PROVIDER_TROUBLE`, `failure`, `AFTER_FAILURE`, `AFTER_TRANSIENT`,
  `run_step`, `run_claude`, `main`)
- `public/index.html`, `public/app.js` (`browserNotifications`,
  `renderBrowserNotify`, `toggleBrowserNotify`, `harnessTrouble`,
  `harnessNotice`, `renderHarness`, `renderSettings`), `public/notice.js`
  (`harnessEvents`), `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.27.0

### 2026-12-03 · Cost tracking and budgets

The request: "Implement all of the suggestions one by one". Third of the
suggestions.

What changed:

- Every harness run records what it used: `tokens_sent`, `tokens_received`
  and `cost_usd` on the run. The harness reads them from its coding tool
  (Aider's "Tokens: ..." lines, Claude Code's result, a usage file for a host
  command) and reports them with the new agent endpoint
  `POST /api/agent/items/{id}/usage`.
- An item's detail has `spend` (`total` and `round`). `GET
  /api/harness/stats` has tokens and cost per step, per model (`models`) and
  in all.
- New harness settings: `budget_ticket_usd`, `budget_ticket_tokens`,
  `budget_day_usd`, `budget_day_tokens`; 0 means no limit.
- A ticket that has reached its budget when a run ends is put on hold: new
  item fields `hold_kind` and `hold_reason` (and `budget_grants`,
  `round_run`). It stays In Progress, gets a comment, and the harness goes on
  with other tickets. New endpoint `POST /api/items/{id}/resume` takes it off
  hold and allows the budget once more. The budget counts per round: from the
  claim to the hand-over.
- While the runs of the last 24 hours have used up the daily budget, nothing
  is started (state `needs_config` with the reason; Start answers 409). It
  resumes by itself.
- `GET /api/harness` has `holds` and `budget`.
- UI: budget fields in Settings; "on hold" badge, note and Resume button;
  tokens and cost in the list of harness runs and in the Timings dialog, with
  a table per model.
- Existing databases get the new columns on startup.
- API version is now 1.27.0.

Budgets are checked between runs; a run under way is not cut off.

Files touched:

- `db.js` (columns of `runs` and `items`, `migrate`, `holdItem`,
  `resumeItem`, `noteRunUsage`, `itemSpend`, `spendSince`, `claimItem`,
  `moveItem`, `submitReview`, `getItemDetail`), `server.js` (`overBudget`,
  `checkTicketBudget`, `dayBudget`, `budgetView`, `holds`, `workers`,
  `recordRuns`, `runStats`, `mergeHarnessConfig`, the two routes),
  `harness.py` (`USAGE`, `token_count`, `note_aider_usage`, `report_usage`,
  `ClaudeStream`, `run_custom`, `run_step`)
- `public/index.html`, `public/app.js` (`formatTokens`, `formatCost`,
  `formatUsage`, `card`, `renderPanel`, `runRow`, `showStats`,
  `harnessNotice`, `renderSettings`)
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.26.0

### 2026-12-03 · A coding tool and a model per pipeline step

The request: "Implement all of the suggestions one by one". Second of the
suggestions: pluggable agents and a model per step.

What changed:

- A report or code step of the pipeline can name its own `model` and its own
  `tool`. Left out, the harness settings apply. Test steps have neither.
- Coding tools (`TOOLS`): `aider` (as before, the default), `claude` (Claude
  Code: works on its own, reads files, runs commands, tries again) and
  `custom` (an agent command set on the host). New harness setting `tool`
  for steps that name none.
- `harness.py` runs every tool through one runner with the same time limit
  and runaway guard. Claude Code is started in print mode with the prompt on
  standard input, a list of allowed tools (reading only for a report step;
  editing and the shell for a code step) and never with permissions switched
  off; its JSON stream becomes a readable log and its final result the answer.
  What a tool other than Aider changed is committed by the harness.
- New host settings in `.env`: `HARNESS_CLAUDE_CODE` (adds Claude Code to the
  harness image at build time; not installed otherwise), `HARNESS_CLAUDE_CMD`
  and `HARNESS_AGENT_CMD`. A caller of the launcher cannot set the two
  commands. `ANTHROPIC_...` and `CLAUDE_CODE_...` variables can be stored in
  the board and are passed to the harness.
- With a local LLM server, a step's own model is a model of that server
  (`HARNESS_MODEL_PREFIX`).
- Harness runs record the `tool`, and the model of the step that ran.
- UI: "Done with" and "Model for this step" in the Pipeline editor, "Coding
  tool" in Settings, the tool in the list of harness runs.
- The review summary now begins "The harness finished ticket ...".
- Existing databases get the new column `runs.tool` on startup.
- API version is now 1.26.0.

Not checked against the real Claude Code program: it could not be installed
in the environment this was written in. Its command line and output format
are taken from its documentation, and the tests use a stand-in that prints
the documented format.

Files touched:

- `harness.py` (`run_process`, `run_aider`, `ClaudeStream`, `claude_command`,
  `run_claude`, `run_custom`, `commit_changes`, `step_tool`,
  `run_model_step`, `build_prompt`, `aider_command`, `run_step`), `server.js`
  (`TOOLS`, `validatePipeline`, `mergeHarnessConfig`, `harnessEnv`, `llmEnv`,
  `VARIABLE_NAME`, `openRun`, `getConfig`), `launcher.js` (`HOST_ONLY`,
  `isForwardable`), `db.js` (`runs.tool`, `migrate`, `startRun`)
- `public/index.html`, `public/app.js` (`TOOL_LABELS`, `renderPipelineDraft`,
  `readPipelineDraft`, `runBy`)
- `Dockerfile.harness`, `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.25.0

### 2026-12-03 · Several tickets can be worked on at the same time

The request: "Implement all of the suggestions one by one. Regarding number 1
parallel tickets - make sure that this is a controlable setting. So default is
one, but user can adjust it". First of the suggestions.

What changed:

- New harness setting `max_parallel` ("Tickets worked on at the same time"),
  1 by default. With a higher number that many tickets are under way at once,
  each in a harness container of its own, on its own branch and in its own
  clone. Tickets under way keep precedence over new ones.
- The launcher runs up to `HARNESS_MAX_PARALLEL` harness containers (new, in
  `.env`; default 8, at most 16), each in a numbered slot with a fixed name:
  `botthebuilder-harness`, `botthebuilder-harness-2`, ... `POST /start` takes
  `slot`, `GET /logs` takes `slot`, `POST /stop` stops all, and `GET /status`
  lists every slot under `slots`. It refuses a slot outside the range and a
  ticket that another running container is working on.
- `GET` and `PATCH /api/harness/config` carry `max_parallel`; the answer also
  has `max_parallel_limit`. `GET /api/harness` has `max_parallel` and
  `workers` (every ticket under way, with the `slot` of the container at work
  on it); `working` has `slot` too. `GET /api/harness/logs` takes `slot`.
  Harness runs have `slot`.
- If one container stops with an error, the others finish their step and
  nothing new is started until Start is pressed; Start then retries the failed
  step and goes on with the rest.
- UI: the field in the Settings dialog; the Harness box names every ticket
  being worked on; the Log dialog offers a choice when several are at work.
- `harness.py` tries a push again when another container holds the
  repository's lock for a moment.
- Existing databases get the new column `runs.slot` on startup.
- API version is now 1.25.0.

Files touched:

- `launcher.js` (`containerName`, `readConfig`, `harnessSpec`, `slotStatus`,
  `assertSlot`, `status`, `launch`, `start`, `stop`, `logs`, `handle`),
  `server.js` (`createHarnessControl`: `slots`, `maxParallel`, `focus`,
  `workers`, `busy`, `queue`, `assignments`, `recordRuns`, `launchAll`,
  `tick`, `start`, `view`; `mergeHarnessConfig`, `launcherClient`, the logs
  route), `db.js` (`runs.slot`, `migrate`, `startRun`, `openRuns`),
  `harness.py` (`push_branch`)
- `public/index.html`, `public/app.js` (`describeHarness`, `renderHarness`,
  `renderSettings`, `showHarnessLog`)
- `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.24.0

### 2026-11-30 · Tickets have an assignee

The request: "I want to introduce the concept of assignees. When AI model
takes a ticket to work on, I want to see it visually as assignee in the kanban
board as well as in the ticket itself ... so we can trace which agent did
what".

What changed:

- Items have `assignee`: the agent that claimed the item. Unlike `claimed_by`
  it stays on the item in Review and Done. It is cleared when the item goes
  back to Backlog or To Do. It cannot be set through the API.
- A single item also has `assignments`: every claim with agent and time.
- Each harness run records `agent` and `model`.
- UI: the card shows the assignee as a round badge with initials and the
  name, in a colour that belongs to that name; the ticket panel has an
  Assignee box with the agent's role and, where there is more than one, who
  has had the ticket; the list of harness runs says who did each run. The
  search finds tickets by assignee.
- Existing databases are upgraded on startup: tickets in progress get the
  agent that holds them, tickets in Review and Done the agent that last
  claimed them according to the activity log.
- API version is now 1.24.0.

Not part of this change: assigning a ticket to a particular agent in advance.
The assignee follows from who claims.

Files touched:

- `db.js` (`assignee` column, `runs.agent`, `runs.model`, `migrate`,
  `claimItem`, `moveItem`, `getItemDetail`, `startRun`), `server.js`
  (`openRun`)
- `public/index.html`, `public/app.js` (`assigneeChip`, `assigneeRole`,
  `initials`, `runBy`), `public/style.css`, `public/filters.js`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

### 2026-11-29 · The warning line can be closed

The request: "warning messages ... cannot be removed once they appear. Add a
little X that can be clicked to remove such messages".

What changed:

- The yellow line under the top bar has a "×" that closes it. A closed
  message stays closed, across reloads, while it would say the same thing; it
  returns when it has something else to say, or when the same thing happens
  again after having been resolved.
- Closing hides the message only. The state of the harness does not change.
- New file `public/notice.js` with the decision (`reconcileNotice`), kept
  free of the DOM so that it is tested.
- No change to the API.

Files touched:

- `public/notice.js` (new), `public/index.html`, `public/app.js`
  (`dismissNotice`, `rememberDismissed`, `renderHarness`),
  `public/style.css`, `test/server.test.js`
- `docs/USER_GUIDE.md`, `docs/CODEMAP.md`, `docs/CHANGELOG.md`

### 2026-11-29 · The search and filter bar can be hidden

The request: "I want search and filter section to be hideable like a toggle /
dropdown".

What changed:

- A **Filters** button in the top bar hides and shows the filter bar. The
  choice is remembered in the browser (`localStorage`); the filters
  themselves are still not remembered.
- While filters are in force the button is highlighted and shows their
  number, also when the bar is hidden.
- No change to the API.

Files touched:

- `public/index.html`, `public/app.js` (`toggleFilters`,
  `renderFiltersToggle`), `public/style.css`, `test/server.test.js`
- `docs/USER_GUIDE.md`, `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.23.0

### 2026-11-29 · General instructions for the whole pipeline

The request: "I want to have, on top of it, a general system prompt section
that will be combined with pipeline step specific system prompt".

What changed:

- A pipeline has `general_prompt`: general instructions that the model is
  given in every analyse and code step, directly before that step's own
  instructions. Empty by default; at most 8000 characters. Test steps do not
  use it.
- `GET` and `PUT /api/harness/pipeline`, a project's own pipeline in
  `/api/projects/{name}/settings`, and `GET /api/agent/pipeline` carry it.
- The Pipeline editor has the field "General instructions for every step" at
  the top.
- `harness.py` puts it into each step's prompt as its own section.
- API version is now 1.23.0.

Files touched:

- `server.js` (`validateGeneralPrompt`, `loadPipeline`,
  `loadProjectSettings`, `saveProjectSettings`, the pipeline routes),
  `harness.py` (`build_prompt`, `run_aider`, `run_step`, `main`)
- `public/index.html`, `public/app.js`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.22.0

### 2026-11-29 · Images and videos can be attached to tickets

The request: "I want to add support for file attachments to the UI. So when I
create tickets, I can also add images to it" (the model in use accepts images
and video).

What changed:

- New table `attachments`. New endpoints `POST /api/items/{id}/attachments`
  (the file is the request body), `GET` and
  `DELETE /api/items/{id}/attachments/{attachment}`, and
  `GET /api/agent/items/{id}/attachments/{attachment}` for the agent. Items
  have `attachment_count`; a single item lists its `attachments`.
- Accepted: PNG, JPEG, GIF, WebP, MP4, MOV, WebM, recognised by content. 20 MB
  per image, 100 MB per video, 10 per ticket.
- UI: an Attachments section in the ticket panel (choose, paste, drop,
  preview, remove), also on a ticket that is being created; a file count on
  the card.
- The harness gives a ticket's images to the model in every step, read-only
  and outside the working copy. For a local model, BotTheBuilder asks the LLM
  server whether the model accepts images (`llm.vision`) and tells Aider so.
  New setting `images` (auto, on, off). A model that is not shown an
  attachment is told so.
- Videos are stored and play in the board but are not sent to the model:
  Aider cannot send video.
- "File uploads" is no longer out of scope in `docs/CONVENTIONS.md`.
- API version is now 1.22.0.

Files touched:

- `db.js` (table `attachments`, `addAttachment`, `getAttachment`,
  `deleteAttachment`, `listAttachments`, `countAttachments`, `toItem`,
  `getItemDetail`), `server.js` (`sniffMedia`, `attachmentName`,
  `sendAttachment`, the routes, `detectLlm`, `imageEnv`, the `images`
  setting), `harness.py` (`download`, `fetch_attachments`, `build_prompt`,
  `aider_command`, `run_step`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.21.0

### 2026-11-29 · The product is called BotTheBuilder

The request: "the project solution we're making here is called BotTheBuilder.
Make sure that name is reflected everywhere, including in the product UI
itself".

What changed:

- The name shown in the board (page title and heading), in the API reference,
  in every document and in all messages is BotTheBuilder. The product was
  called "PM Tool" until now.
- The technical names follow:

  | What | Before | Now |
  | --- | --- | --- |
  | Compose service and host name on `agent-net` | `pm-tool` | `botthebuilder` |
  | Agent base URL | `http://pm-tool:8000` | `http://botthebuilder:8000` |
  | Images | `pm-tool:local`, `pm-harness:local` | `botthebuilder:local`, `botthebuilder-harness:local` |
  | Harness container | `pm-harness` | `botthebuilder-harness` |
  | Helper containers | `pm-repo-init`, `-merge`, `-diff` | `botthebuilder-repo-init`, `-merge`, `-diff` |
  | Data volume (compose key) | `pm-data` | `botthebuilder-data` |
  | Ticket branches | `pm/<id>-<title>` | `botthebuilder/<id>-<title>` |
  | Harness setting for the board's address | `PM_URL` | `BOTTHEBUILDER_URL` |
  | Author of the comment written on a merge | `pm-tool` | `BotTheBuilder` |
  | Package name | `pm-tool` | `botthebuilder` |

- Upgrading an existing installation:
  - Comments written under the old name are renamed in the database on
    startup (`migrate` in `db.js`).
  - The data volume has a new name, so Docker creates an empty one. Copy the
    old volume's contents into it once, before the first start (the old volume
    is not touched and can be removed afterwards).
  - A ticket branch created under the old prefix is not found by the new
    version. Finish and merge tickets that are in progress before upgrading.
  - An agent of your own that talks to `http://pm-tool:8000` must use the new
    address.
- Earlier entries of this changelog have been rewritten to use the new names.
- API version is now 1.21.0. No route or field changed.

Files touched:

- Every tracked file that mentioned the name: `server.js`, `db.js`
  (`migrate`), `launcher.js`, `harness.py`, `public/index.html`,
  `public/docs.html`, `docker-compose.yml`, `Dockerfile.harness`,
  `.env.example`, `openapi.json`, `package.json`, `package-lock.json`,
  `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-11-29 · The harness image comes with pytest

The request: "There is still no pytest ... well fix it then, add it".

What changed:

- `Dockerfile.harness` installs pytest 9.2.0 with pip into the Python
  environment of the Aider image. It adds pytest, pluggy and iniconfig and
  changes none of Aider's packages; the build ends with `aider --version`.
- Building the image now downloads from PyPI once.
- No change to the API.

Files touched:

- `Dockerfile.harness`, `docker-compose.yml` and `.env.example` (comments),
  `public/app.js` (placeholder text), `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

### 2026-11-29 · The harness image comes with Node.js as well as Python

The request: "is it possible to make harness image to come with nodejs
installed together with python?"

What changed:

- New `Dockerfile.harness`: the Aider image with the Node.js 26.13.1 binary
  and npm copied in from `node:26.13.1-slim`. `docker compose up -d --build`
  builds it as `botthebuilder-harness:local` (new build-only service `harness-image`).
- `botthebuilder-harness:local` is now the default harness image, so test steps can run
  `npm test` or `node --test` as well as `python3 -m unittest`. `HARNESS_IMAGE`
  in `.env` still overrides it; `HARNESS_BASE_IMAGE` chooses the Aider image
  it is built on.
- The launcher does not try to pull `botthebuilder-harness:local` if it is missing; the
  start fails with a message that says to build it.
- No change to the API.

Files touched:

- `Dockerfile.harness` (new), `docker-compose.yml`, `launcher.js`
  (`LOCAL_HARNESS_IMAGE`, `launch`), `.env.example`, `public/app.js`
  (placeholder text)
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.20.0

### 2026-11-29 · Timings per pipeline step

The request: "implement all of the suggestions". Tenth of ten.

What changed:

- New endpoint `GET /api/harness/stats` (optionally `?project=`): per pipeline
  step, the number of harness runs and tickets, total, average and longest
  duration, and how the runs ended (done, sent back, asked, failed, other).
  Computed from the `runs` table.
- The Pipeline editor has a "Timings" button that shows this as a table for
  the project on screen.
- The "Harness runs" section of a ticket has a summary line: number of runs,
  total time, send-backs.
- API version is now 1.20.0.

Files touched:

- `server.js` (`runStats`, the route), `db.js` (`listEndedRuns`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.19.0

### 2026-11-29 · The agent can suggest follow-up tickets

The request: "implement all of the suggestions". Ninth of ten.

What changed:

- New table `suggestions`. New agent endpoint
  `POST /api/agent/items/{id}/suggestions`; new human endpoints
  `GET /api/suggestions`, `POST /api/suggestions/{id}/accept` and
  `DELETE /api/suggestions/{id}`.
- Accepting creates a Backlog item in the suggestion's project. The agent
  still cannot create items.
- No title is suggested twice for a project; at most 5 undecided suggestions
  per item.
- `GET /api/projects` reports `suggestions` per project. The board shows a
  "Suggestions (n)" button with a dialog to add or discard them.
- `harness.py`: model steps are told to stay within the ticket and to write
  other work as `FOLLOW-UP:` lines, which are posted as suggestions.
- API version is now 1.19.0.

Files touched:

- `db.js` (table `suggestions`, `addSuggestion`, `listSuggestions`,
  `getSuggestion`, `pendingSuggestionsOf`, `decideSuggestion`,
  `suggestionCounts`), `server.js` (the four routes, `projects`),
  `harness.py` (`suggest_follow_ups`, `build_prompt`, `run_step`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.18.0

### 2026-11-29 · Merge conflicts can be handed back to the agent

The request: "implement all of the suggestions". Eighth of ten.

What changed:

- The merge script reports a conflict with its own exit code (6) and names
  the conflicting files. The launcher and the server pass that on: a 409 from
  `POST /api/items/{id}/move` (to Done) or `.../merge` carries
  `"conflict": true`.
- The board then asks whether to send the ticket back to the agent. If so, it
  goes to To Do with the conflict as the comment, to start again at the first
  code step.
- `harness.py`: before a code step, the base branch is merged into the
  ticket's branch if it has moved on (`merge_base`). Conflicted files are
  given to Aider with instructions to resolve them; if markers remain the
  step fails and nothing is pushed.
- API version is now 1.18.0.

Files touched:

- `launcher.js` (`MERGE_SCRIPT`, `mergeTicket`, `handle`), `server.js`
  (`launcherClient`, `deliver`, `mergeWork`, the error handler), `harness.py`
  (`merge_base`, `unresolved_conflicts`, `build_prompt`, `aider_command`,
  `run_step`)
- `public/app.js` (`api`, `offerConflictFix`)
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.17.0

### 2026-11-29 · A rejection can name the pipeline step to start again from

The request: "implement all of the suggestions". Seventh of ten.

What changed:

- `POST /api/items/{id}/move` to To Do accepts `restart_step`. It is stored on
  the item as `resume_step`; the next claim puts the item on that step instead
  of the first, and clears it. Any other move clears it too.
- The reject dialog has a "Start again from" list of the pipeline steps; a
  card that will start at a later step says so.
- The harness run for such a ticket is recorded against the right step.
- Existing databases get the new column on startup.
- API version is now 1.17.0.

Files touched:

- `db.js` (`resume_step` column and `migrate`, `moveItem`, `claimItem`),
  `server.js` (the move and claim routes, `openRun`)
- `public/index.html`, `public/app.js`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.16.0

### 2026-11-29 · The log of every harness run is kept with its ticket

The request: "implement all of the suggestions". Sixth of ten.

What changed:

- New table `runs`: one row per harness container started for an item, with
  the pipeline step, start and end time, exit code, outcome and output. The
  supervisor writes it (`openRun`, `recordRun`), saving the output before the
  next container replaces the old one.
- `GET /api/items/{id}` includes `runs`; new endpoint
  `GET /api/items/{id}/runs/{run}/log` returns a run's output.
- The ticket panel lists the runs under "Harness runs", each with a Log
  button.
- The check for "the last run made no progress" now compares the id of the
  ticket's newest comment instead of a timestamp, which could repeat within
  one millisecond.
- Output is kept for the newest 300 runs.
- A run's outcome is noted the moment the agent reports it (`noteRunOutcome`),
  not judged afterwards from where the ticket stands (added later the same
  day, after a live check showed a quick move by the human could mislabel it).
- API version is now 1.16.0.

Files touched:

- `db.js` (table `runs`, `startRun`, `openRun`, `finishRun`, `listRuns`,
  `getRunLog`, `lastCommentId`, `getItemDetail`), `server.js` (`openRun`,
  `runOutcome`, `recordRun`, `workKey`, the log route)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.15.0

### 2026-11-29 · The agent can ask a question; the ticket waits for the answer

The request: "implement all of the suggestions". Fifth of ten.

What changed:

- New agent endpoint `POST /api/agent/items/{id}/question`. Items have
  `question_at`. While it is set the agent cannot report a step, submit or
  ask again (409).
- The human's next comment on the item is the answer and clears
  `question_at`; so does any status change.
- The harness sets a waiting ticket aside and works on the next one, and
  resumes it at the same step after the answer. `GET /api/harness` lists the
  waiting tickets under `questions`.
- Model steps are offered "STEP RESULT: QUESTION". The pipeline has a new
  flag `questions` (default on) to switch that off, also per project.
- UI: a "needs your answer" badge on the card, a note and an "Answer" button
  in the ticket, a line at the top of the board naming the waiting tickets,
  and a checkbox in the Pipeline editor.
- Existing databases get the new column on startup.
- API version is now 1.15.0.

Files touched:

- `db.js` (`question_at` column and `migrate`, `askQuestion`, `addComment`,
  `moveItem`, `claimItem`, `submitReview`, `completeStep`), `server.js`
  (`assertNotWaiting`, `validateQuestions`, `loadPipeline`, the question
  route, `working`, `questions`, `workKey`), `harness.py` (`build_prompt`,
  `step_verdict`, `run_step`, `take_ticket`, `main`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.14.0

### 2026-11-29 · Tickets can be blocked by other tickets

The request: "implement all of the suggestions". Fourth of ten.

What changed:

- Items have `blocked_by` (ids of the items they wait for, set by the human)
  and the computed `blockers_open` (those not Done yet).
- A blocked item is passed over by `GET /api/agent/next`, cannot be claimed
  (409) and is not started by the harness. `todo` in `GET /api/harness` counts
  only tickets that could be taken.
- The server refuses unknown ids, an item blocking itself and circles (422).
  Deleting an item removes it from the lists of others.
- UI: a "Blocked by" field in the ticket panel and a "blocked by #n" badge on
  the card; the "next" badge skips blocked cards.
- Existing databases get the new column on startup.
- API version is now 1.14.0.

Files touched:

- `db.js` (`blocked_by` column and `migrate`, `toItem`, `nextItem`,
  `insertItem`, `updateItem`, `deleteItem`), `server.js` (`itemFields`,
  `assertBlockers`, the claim route, `ready` in `createHarnessControl`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.13.0

### 2026-11-29 · Settings and pipeline per project

The request: "implement all of the suggestions". Third of ten.

What changed:

- A project can have its own base branch, read-only context files, extra
  Aider arguments and pipeline. New endpoints `GET` and
  `PATCH /api/projects/{name}/settings`; stored under the setting
  `project_config`. What a project does not set comes from the shared
  settings.
- The harness is started with the settings of the ticket's project; the step
  route, the diff and the merge use that project's pipeline and base branch.
- `GET /api/agent/pipeline` takes `?project=`; `harness.py` asks for the
  pipeline of the ticket it has taken.
- `GET /api/harness` now lists the steps of the current project.
- UI: a section "Only for the project ..." in the Settings dialog, and a
  switch "These steps are for" in the Pipeline editor.
- API version is now 1.13.0.

Files touched:

- `server.js` (`loadProjectSettings`, `saveProjectSettings`, `loadPipeline`,
  `configFor`, the two routes), `harness.py` (`main`)
- `public/index.html`, `public/app.js`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.12.0

### 2026-11-29 · Pipeline steps can run a command (kind "test")

The request: "implement all of the suggestions". Second of ten.

What changed:

- New step kind `test`: the step has a `command` instead of a `prompt`. The
  harness runs it in the ticket's working copy without using the model. Exit
  code 0 moves the ticket on; a failure sends it back with the output.
- A failing test step sends the ticket to the nearest code step before it,
  and the other kinds skip test steps when they send a ticket back
  (`sendBackTarget` in `server.js`, `send_back_target` in `harness.py`). A
  test step is only accepted after a code step.
- A command that cannot be run (exit code 126 or 127) or runs out of time
  stops the harness with an error instead of sending the ticket back.
- The command gets a reduced environment without the agent token and API
  keys.
- The Pipeline editor offers the kind "Test" with a command field.
- API version is now 1.12.0.

Known limit: the command runs in the harness image, which by default has
Python, git and make but no Node.js. Documented in the README.

Files touched:

- `server.js` (`STEP_KINDS`, `sendBackTarget`, `validatePipeline`, the step
  route), `harness.py` (`run_command`, `send_back_target`, `run_step`,
  `build_prompt`)
- `public/index.html`, `public/app.js`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`,
  `.env.example`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.11.0

### 2026-11-29 · The changes of a ticket are shown on the board

The request: "implement all of the suggestions". First of ten.

What changed:

- New endpoint `GET /api/items/{id}/changes`: the files the ticket's branch
  changes and the diff against the base branch.
- The ticket panel has a "Changes" section with the file list and a "View the
  diff" dialog. It is loaded automatically for a ticket in Review.
- The launcher has a new operation, `POST /diff`, which runs the one-off
  container `botthebuilder-repo-diff` with the repository mounted read-only.
- API version is now 1.11.0.

Files touched:

- `launcher.js` (`DIFF_SCRIPT`, `diffSpec`, `diffTicket`), `server.js`
  (`changes` in `createHarnessControl`, the route)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.10.0

### 2026-11-29 · Tickets belong to a project

The request: "when I change directory, I should see tickets that are relevant
for that specific directory only".

What changed:

- Every item has a `project`: the name of a repository folder in the projects
  folder. The board shows one project at a time; a switcher in the top bar
  changes it and shows each project's number of open tickets. New and
  imported tickets go into the project on screen.
- New endpoint `GET /api/projects`. `GET /api/items` takes `project`;
  `POST /api/items`, the CSV import and `PATCH /api/items/{id}` take
  `project` too. A ticket's project cannot be changed while it is In Progress.
- Card order is kept per project and column.
- The harness no longer works in one "selected repository". The supervisor
  takes the most urgent To Do ticket of any project and starts the container
  in that ticket's project folder, telling it which ticket to do
  (`HARNESS_TICKET`). Tickets of several projects are worked on one after the
  other, and the board can show any project meanwhile.
- `harness_config.repo` now means the current project (what the board
  shows). The rule that the repository could not be changed while a ticket
  was in the pipeline is gone, as it is no longer needed. Harness status has
  `project` instead of `selected_repo`, and `working.project` names the
  project of the ticket being worked on; the board's status line shows it
  when that is not the project on screen.
- UI: "New project" creates a repository folder and switches to it (this was
  in the harness Settings before); the repository choice left the Settings
  dialog; a ticket's panel has a Project field.
- Delivery merges a ticket's branch in the repository of its project.
- Existing databases are upgraded on startup: existing tickets get the
  repository their work was done in, else the one selected at that moment.
- API version is now 1.10.0.

Files touched:

- `db.js` (`project` column and `migrate`, `listItems`, `place`, `insertItem`,
  `projectCounts`), `server.js` (`nextWork`, `launch`, `projects`,
  `assertProject`, `projectFor`, item routes, `GET /api/projects`),
  `harness.py` (`take_ticket`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.9.0

### 2026-11-29 · Done delivers: the ticket's branch is merged

Reported by the human: a ticket was Done, but the project folder still showed
only the README, because the work was on the ticket's branch.

What changed:

- Moving a ticket to Done now merges its branch (`botthebuilder/<id>-...`) into the base
  branch of the repository it was worked on in. With the base branch checked
  out, the files appear in the project folder. The ticket gets `merged_at`, a
  green "merged" badge and a comment by `BotTheBuilder`; the branch is removed.
- If the merge is refused (it would overwrite uncommitted changes, or it
  conflicts), nothing is changed and the ticket is not moved to Done (409
  with the reason).
- New endpoint `POST /api/items/{id}/merge` and a "Merge the ticket's branch
  now" button for tickets in Review or Done. New harness setting
  `merge_on_done` (default on).
- New item fields `work_repo` (noted at review submission) and `merged_at`.
- The launcher gained `POST /merge`: a one-off container `botthebuilder-repo-merge`
  (no network, read-only root, only that repository mounted) running a fixed
  script that finds the branch by ticket number. If the base branch is not
  checked out, only the branch reference is moved, without a checkout.
- The review summary mentions that Done merges the branch.
- API version is now 1.9.0.

Files touched:

- `launcher.js` (`mergeTicket`, `mergeSpec`, `MERGE_SCRIPT`, `runHelper`),
  `server.js` (move handler, `mergeWork`, `deliver`, `merge_on_done`, the
  route), `db.js` (`recordWork`, `markMerged`, two columns, `migrate`),
  `harness.py` (summary text)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-11-29 · Stop looping models; leave sampling to a local server

Reported by the human: a review step looked like it was in a loop. The model
was repeating the same fifteen lines inside its reasoning, about 131,000
tokens in one answer, and the harness was waiting for it.

What changed:

- With a local LLM server, Aider no longer forces temperature 0. The harness
  writes a model settings file with `use_temperature: false`, so the server's
  own sampling settings apply (`HARNESS_SERVER_SAMPLING`, set by `llmEnv`).
  Checked against the human's llama.cpp server: the model ran with
  temperature 0.0 before and 1.0, the server's setting, after.
- Runaway guard in the harness: a step is stopped when the model keeps
  printing the same lines (at most 30 different ones among the last 200
  substantial lines) or when the output exceeds `HARNESS_MAX_OUTPUT_CHARS`
  (default 600000). It fails like any other step, with that reason.
- The default "Review the code" step now asks for at most ten findings that
  can be pointed to in the diff, and report steps are told to be brief and
  not to speculate.

Files touched:

- `harness.py` (`run_aider`, `aider_command`, `build_prompt`), `server.js`
  (`llmEnv`, `DEFAULT_PIPELINE`)
- `.env.example`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

### 2026-11-29 · Creating a repository selects it

Reported by the human: they created a repository and a ticket from the board
and nothing happened, because the new repository was only picked in the
dropdown and still had to be saved.

What changed:

- `POST /api/harness/repos` now also stores the new repository as the one
  Aider works on, so the harness can start right away. While a ticket is
  part-way through the pipeline it is only listed, as before, and the board
  says so.

Files touched:

- `server.js` (`createRepo`), `public/app.js` (`createRepository`)
- `openapi.json`, `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.8.0

### 2026-11-29 · Create repositories from the board

What changed:

- A new repository can be created in the harness settings: type a name and
  press Create. BotTheBuilder makes a new folder in the projects folder, a git
  repository with a README and a first commit on `main`, lists it and picks
  it in the dropdown (it is used once the settings are saved).
- New endpoint `POST /api/harness/repos {name}`. Names: 1 to 64 letters,
  digits, dots, hyphens or underscores. A name that already exists in the
  projects folder is refused; nothing existing is ever changed.
- The launcher does this with a one-off container `botthebuilder-repo-init` (its own
  image, no network, read-only root, no capabilities, the projects folder as
  the only mount) running a fixed script. The launcher's own mount of the
  projects folder stays read-only.
- The image now contains `git`.
- The repository can no longer be changed while a ticket is part-way through
  the pipeline (409), since its remaining steps belong to the repository it
  started in.
- API version is now 1.8.0.

Files touched:

- `launcher.js` (`createRepo`, `repoInitSpec`, `CREATE_REPO_SCRIPT`,
  `selfInfo`), `server.js` (`createRepo` and the guard in `setConfig`, the
  route), `Dockerfile`
- `public/index.html`, `public/app.js` (`createRepository`), `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.7.0

### 2026-11-29 · Steps can send a ticket back a step

What changed:

- Every pipeline step after the first can find its requirements unmet and
  send the ticket back to the step before it. That step runs again (in a
  fresh container, with the reasons as its instructions) and the ticket comes
  forward again, so neighbouring steps loop until the later one is satisfied.
  Only then does the ticket reach Review.
- The harness asks each such step to end with `STEP RESULT: DONE` or `STEP
  RESULT: SEND BACK`; the instructions for that are appended automatically,
  so custom pipelines need no extra wording. No verdict line means done.
- A limit ends the loop: `max_returns` of the pipeline, default 3 send-backs
  per ticket, 0 to 20, 0 switches sending back off. Past the limit a step
  that is still not satisfied lets the ticket move on, and the ticket is
  marked `pipeline_unresolved`.
- New item fields `pipeline_returns` and `pipeline_unresolved`. The step
  endpoint takes `result` (`done` or `send_back`) and answers with
  `sent_back` and `limit_reached`. The pipeline endpoints carry
  `max_returns`.
- The default steps now state their requirement and when to send back.
  "Quality assurance" sends the ticket back to "Fix the review findings" when
  a criterion is not met, instead of only reporting a verdict.
- UI: the send-back limit in the Pipeline editor, "sent back n×" on the step
  badge, and a "not all steps satisfied" badge on cards in Review. The
  review summary says whether the ticket was sent back, and warns if a step
  was left unsatisfied.
- Existing databases are upgraded on startup (two new columns). A pipeline
  saved with 1.6 keeps working and gets the default limit.
- API version is now 1.7.0.

Files touched:

- `server.js` (step route, `DEFAULT_PIPELINE` prompts, `DEFAULT_MAX_RETURNS`,
  `validateMaxReturns`, `loadPipeline`), `db.js` (`completeStep`,
  `claimItem`, `migrate`, two columns), `harness.py` (`wants_send_back`,
  `build_prompt`, `run_step`, `submit_for_review`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CHANGELOG.md`

## 1.6.0

### 2026-11-29 · Pipeline of harness steps per ticket

What changed:

- A ticket is now worked on in a **pipeline** of steps that the human
  defines. Default: Plan, Check the plan against the codebase, Write the
  code, Review the code, Fix the review findings, Quality assurance. A step
  is of kind `analyse` (the model writes an answer; Aider's ask mode, nothing
  is changed) or `code` (the model changes the code and the commits are
  pushed).
- Every step runs in its own fresh harness container. What a step produced is
  posted on the ticket as a comment "Step n/m · name"; the comment history
  and the ticket's branch are all the next step is given.
- New item field `pipeline_step` (the step an agent-claimed item is on), new
  endpoints `GET` and `PUT /api/harness/pipeline` (human), `GET
  /api/agent/pipeline` and `POST /api/agent/items/{id}/step` (agent). Steps
  are completed in order and once each.
- The supervisor now also starts the harness for the next step of the ticket
  it is on (not only for To Do tickets), and no longer repeats a run that
  ended cleanly without progress or a container that could not be started.
- The harness reads a report step's answer from Aider's chat history (keeping
  headings and quotes inside the answer, dropping the model's recorded
  thinking). A step that fails is retried by Start; completed steps are
  kept. The first code step must change something; later ones may not.
- Aider now streams its output, so the Log shows the model writing.
- UI: **Pipeline** button with an editor (add, remove, reorder steps; name,
  kind and instructions per step; reset to default), a step badge on cards,
  and the current step in the harness status. "Time limit per ticket" is now
  "Time limit per step".
- Existing databases are upgraded on startup (`items.pipeline_step`).
- API version is now 1.6.0.

Files touched:

- `harness.py` (rewritten around `run_step`, `submit_for_review`,
  `answers_in`), `server.js` (`DEFAULT_PIPELINE`, `validatePipeline`,
  `loadPipeline`, `workKey` and the no-progress guard in
  `createHarnessControl`, four routes), `db.js` (`completeStep`,
  `pipeline_step`, `migrate`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.5.0

### 2026-11-29 · Detect and use a local LLM server

What changed:

- New harness setting **Local LLM server** (`llm_url`): the address of an LLM
  server on the human's machine or network. BotTheBuilder detects the kind of
  server (Ollama, or OpenAI-compatible such as llama.cpp's `llama-server` or
  LM Studio) and its models, and tells Aider to use it. No model name or API
  key has to be entered. Optional `llm_model` picks one of several models;
  the default is the first one reported.
- The detection result is shown in the settings dialog and in
  `GET /api/harness` (`llm`). It is refreshed at least every 15 seconds and
  right before every ticket.
- If the server does not answer, tickets wait in To Do with the reason shown
  and work resumes by itself when it is back; no ticket is claimed and failed
  because the model was off.
- `localhost` in the address means the human's computer: it is rewritten to
  `host.docker.internal` for the containers (`LOCALHOST_ALIAS`), and both
  `botthebuilder` and the harness container get that host name.
- `LLM_URL` in `.env` sets a default address.
- API version is now 1.5.0.

Files touched:

- `server.js` (`detectLlm`, `llmEnv`, `checkLlm`, `mergeHarnessConfig`,
  `createHarnessControl`), `launcher.js` (`harnessSpec`: extra host)
- `public/index.html`, `public/app.js` (`describeLlm`), `public/style.css`
- `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.4.0

### 2026-11-29 · Harness settings in the board

What changed:

- The harness is now set up in the board: a **Settings** button in the Harness
  box opens a dialog for the repository, model, time limit, base branch,
  read-only context files, extra Aider arguments, and API keys and provider
  settings. No `.env` file is needed any more.
- New endpoints `GET` and `PATCH /api/harness/config`. Settings are stored in
  the database (`harness_config`) and sent to the launcher at every start, so
  they apply from the next ticket.
- The repository is chosen by name from a projects folder
  (`HARNESS_PROJECTS_DIR`, default: the folder containing the BotTheBuilder folder),
  which is mounted read-only into the launcher. The launcher lists the git
  repositories directly inside it and refuses to mount anything else: no
  paths, nested directories or symbolic links. `HARNESS_REPO` in `.env` still
  works as a pinned default.
- API keys can be stored and replaced through the API but are never returned.
- The launcher accepts settings from its caller as environment variables with
  allowed names only. Image, command, user, network and the projects folder
  remain host-side settings in `.env`.
- The state `needs_config` now means "no repository selected, or the launcher
  refused the last start", and is decided by the server. A refused start is
  shown and not retried until the settings change.
- Harness status has new fields `selected_repo`, `default_repo` and
  `env_names`; `repo` is now the path mounted in the current or last
  container.
- API version is now 1.4.0.

Files touched:

- `launcher.js` (`listRepos`, `resolveRepo`, `repos`, `callerEnv`, `Refused`,
  `harnessSpec`, `start`), `server.js` (`mergeHarnessConfig`, `harnessEnv`,
  `createHarnessControl`, `launcherClient`, two routes)
- `public/index.html`, `public/app.js`, `public/style.css`
- `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-11-29 · Say why waiting tickets are not picked up

Reported by the human: a ticket sat in To Do and nothing happened, because the
harness was not set up, and the board only said so in small print.

What changed:

- UI: a yellow line under the top bar now states the reason whenever the
  harness will not pick up waiting tickets by itself (not set up, launcher
  unreachable, stopped with an error, stopped by the human, Auto-start off,
  or a start that failed) and what to do about it.
- The "not set up" message now spells out the steps (create `.env`, set
  `HARNESS_REPO`, model and key, run `docker compose up -d`).

Files touched:

- `public/index.html`, `public/app.js` (`harnessNotice`), `public/style.css`
- `launcher.js` (message text)
- `docs/USER_GUIDE.md`, `docs/CODEMAP.md`, `docs/CHANGELOG.md`

### 2026-11-29 · A fresh harness container for every ticket

What changed:

- A harness container now does exactly one ticket and exits. The supervisor
  starts a new container for the next ticket, so every ticket begins with a
  new filesystem, a new clone and a new Aider process: no files, caches or
  model conversation from earlier tickets. Before, one container worked
  through all of To Do.
- Still one container at a time and tickets in order of urgency. The pause
  between two tickets is a few seconds; the minimum gap between automatic
  starts went from 15 to 5 seconds.
- Pressing Start now does one ticket.
- The harness log covers one ticket and starts over with the next container.
- UI: after a finished ticket the status reads "starting the next ticket…"
  or "idle" instead of "idle (To Do was empty)".

Files touched:

- `harness.py` (`take_ticket`, `main`), `server.js` (`AUTO_START_GAP_MS`)
- `public/app.js`
- `openapi.json`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## 1.3.0

### 2026-11-29 · Aider harness started from the web app

What changed:

- BotTheBuilder can run one Aider harness container (`botthebuilder-harness`). A supervisor in
  the server starts it automatically when To Do has tickets; it works them one
  at a time, most urgent first, and exits when To Do is empty. There is never
  more than one harness container.
- New sidecar service `harness-launcher` (`launcher.js`). It alone holds the
  Docker socket and can only start, stop and inspect that one container, on a
  private network shared with `botthebuilder`. `botthebuilder` itself still has no Docker
  access.
- New `harness.py`, copied into the Aider container at start: clones the
  repository from `HARNESS_REPO`, runs Aider per ticket on a branch
  `botthebuilder/<id>-<title>`, pushes the branch into the repository and submits the
  ticket for review with a summary and a docs checklist derived from the
  diff. The human's checkout is never touched.
- Failure policy: if Aider fails, times out, makes no commit or the branch
  cannot be delivered, the harness comments on the ticket, leaves it In
  Progress and exits with an error. After an error or a manual stop the
  harness is held until Start is pressed.
- New endpoints: `GET /api/harness`, `POST /api/harness/start`, `/stop`,
  `/auto-start`, `GET /api/harness/logs`.
- UI: harness box in the top bar (status, Auto-start, Start, Stop, Log) and a
  log dialog.
- Configuration through `.env`: `HARNESS_REPO` (required to enable it),
  `AIDER_*`, provider keys, and optional `HARNESS_*` settings. `botthebuilder` gets
  `LAUNCHER_URL`.
- Fix: error responses with a 5xx status that the server raises on purpose
  (launcher unreachable) now carry their message instead of "Internal server
  error".
- `npm run codemap` now also lists the functions of Python files.
- API version is now 1.3.0.

Files touched:

- `launcher.js` (new), `harness.py` (new)
- `server.js` (`createHarnessControl`, `launcherClient`, the five routes, the
  error handler)
- `public/index.html`, `public/app.js`, `public/style.css`
- `docker-compose.yml`, `.env.example`
- `openapi.json`, `package.json`, `package-lock.json`, `scripts/codemap.js`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

### 2026-11-29 · Board filters

What changed:

- New filter bar under the top bar: search text, created from/to, updated
  from/to, priority up to, and Show (active tickets, archived tickets, or
  both). Filters combine with AND and apply as you type; "Clear filters"
  resets them. The bar and the column headers show how many tickets match.
- The "Show" filter replaces the "Show archived" checkbox added with
  archiving. Archived tickets are still hidden by default.
- Filters are a view setting in the browser: no API change, nothing stored,
  the agent is unaffected. Every page load starts unfiltered.
- Drag and drop keeps working on a filtered board; the drop position is
  translated to the full column.
- Creating or importing tickets that the current filters hide says so in the
  notice.
- Layout fix: the open side panel no longer covers the right end of the top
  bar; the whole page now makes room for it.

Files touched:

- `public/filters.js` (new: `matchesFilters`, `activeFilterCount`,
  `fullColumnIndex`, `DEFAULT_FILTERS`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `test/server.test.js`
- `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.2.0

### 2026-11-29 · Archiving tickets

What changed:

- Items can be archived and unarchived by the human: new endpoints
  `POST /api/items/{id}/archive` and `POST /api/items/{id}/unarchive`. Archiving
  never deletes anything; the item keeps its column, claim, comments and
  activity. Items have a new field `archived_at` (timestamp or null).
- Archived items are hidden by default: `GET /api/items` leaves them out unless
  `?archived=true` (only archived) or `?archived=all` is given.
- Archived items are frozen: human `move` and `reorder` answer 409. The agent
  never gets them from `next` or its item list, and its `claim`, `comment` and
  `review` requests for them answer 409.
- UI: "Archive" / "Unarchive" button in the side panel; "Show archived"
  checkbox in the top bar (off on every page load) shows archived cards faded
  at the bottom of their column, not draggable.
- Activity log has two new actions, `archived` and `unarchived`.
- Existing databases are upgraded automatically on startup (`migrate` in
  `db.js`): the `archived_at` column is added and the `activity` table is
  rebuilt with its rows to accept the new actions.
- API version is now 1.2.0.

Files touched:

- `db.js` (`migrate`, `archiveItem`, `unarchiveItem`, `listItems`, `nextItem`,
  `place`, `claimItem`, `submitReview`), `server.js` (`assertNotArchived`,
  `archivedFilter`, the two routes)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `AGENT_API.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`,
  `docs/CODEMAP.md`, `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`

## 1.1.0

### 2026-11-29 · Bulk import of items from CSV

What changed:

- New endpoint `POST /api/items/import` with body `{"csv": "<text>"}`: creates
  one Backlog item per CSV row. Header row required; columns `title`
  (required), `description`, `acceptance_criteria`, `priority`; comma,
  semicolon or tab separated; quoted fields supported; at most 1000 rows.
- The import is all or nothing: invalid rows answer 422 with every problem and
  its line number, and nothing is created.
- UI: "Import CSV" button in the top bar opens a dialog to paste CSV text or
  cells copied from a spreadsheet. Errors are shown in the dialog and the text
  is kept for correction. No file upload.
- Only the human API can import; the agent API is unchanged.
- API version is now 1.1.0.

Files touched:

- `server.js` (`parseCsv`, `importRows`, the route), `db.js` (`createItems`,
  `insertItem`)
- `public/index.html`, `public/app.js`, `public/style.css`
- `openapi.json`, `package.json`, `package-lock.json`
- `test/server.test.js`
- `README.md`, `docs/USER_GUIDE.md`, `docs/TECHNICAL.md`, `docs/CODEMAP.md`,
  `docs/CHANGELOG.md`

## The first version

### 2026-11-29 · Initial build

The project predates its own board.

What changed:

- Kanban board with five columns (Backlog, To Do, In Progress, Review, Done)
  and server-enforced workflow: the human may make any move, a rejection
  (Review -> To Do) requires a comment, the agent may only claim (To Do -> In
  Progress) and submit for review (In Progress -> Review). Refused moves
  answer 409.
- Items with title, description, acceptance criteria, status, priority,
  position and `claimed_by`; comments; an activity log of every status change,
  comment, creation and edit.
- Atomic claim through a single conditional UPDATE. `claimed_by` is cleared
  whenever an item leaves In Progress.
- Human API under `/api/items` (CRUD, move, reorder, comments, no auth) and
  agent API under `/api/agent` (next, items, item, claim, comment, review,
  instructions) behind a static bearer token from `AGENT_TOKEN`, generated and
  stored in the database when unset.
- Review submissions must carry a docs checklist (`docs_updated`, `docs_files`,
  `docs_skipped_reason`), validated with 422. The checklist is shown on cards
  in Review, and the review panel has a "Docs checked" reminder checkbox.
- Browser UI: drag and drop, side panel for editing, comments and activity,
  rejection dialog, error toasts, polling every 3 seconds, light and dark
  theme, all text rendered with `textContent`.
- API documentation: hand-maintained `openapi.json` served at `/openapi.json`
  and rendered by a self-contained page at `/docs`.
- `npm run codemap` generates the file tree and symbol table in
  `docs/CODEMAP.md`.
- Docker image and Compose setup: non-root, read-only filesystem, loopback-only
  port, named volume `botthebuilder-data`, network `agent-net`, healthcheck on `/healthz`.
- Tests with `node:test` for transitions per actor, concurrent claims, the
  rejection comment, next-item order, token enforcement and review payload
  validation.

Files touched (all new):

- `server.js`, `db.js`, `package.json`, `package-lock.json`
- `public/index.html`, `public/app.js`, `public/style.css`, `public/docs.html`
- `openapi.json`, `AGENT_API.md`
- `scripts/codemap.js`, `test/server.test.js`
- `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.env.example`, `.gitignore`
- `README.md`, `docs/CODEMAP.md`, `docs/TECHNICAL.md`, `docs/USER_GUIDE.md`,
  `docs/CONVENTIONS.md`, `docs/CHANGELOG.md`
