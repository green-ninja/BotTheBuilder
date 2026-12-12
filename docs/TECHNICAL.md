# Technical documentation

## Architecture

The board is one Node.js process with one SQLite file and no build step. Two
more pieces exist only to run the agent on demand: a launcher sidecar and the
Aider harness container it starts (see "Aider harness").

```text
  browser (board UI) ----\                         +---------------------+
                          >--- HTTP, port 8000 --->| server.js (Express) |
  coding agent ----------/                         |   routes, rules     |
                                                   +----------+----------+
                                                              |
                                                   +----------v----------+
                                                   | db.js (node:sqlite) |
                                                   +----------+----------+
                                                              |
                                                       DB_PATH (SQLite, WAL)
```

- `server.js` owns HTTP: routing, input validation, the agent token check, the
  workflow rules and error responses. It also serves the static UI.
- `db.js` owns storage: the schema and every read and write. Each state change
  is one function that runs in one transaction.
- `public/` is the UI: static HTML, CSS and vanilla JavaScript. It talks only
  to `/api/items` and learns about agent activity by polling every 3 seconds.
  Filtering what the board shows happens in the browser (see "Board
  filters").
- The agent is any HTTP client that follows `AGENT_API.md`. The built-in
  one is `harness.py`, which drives Aider.
- `launcher.js` is a separate process (the `harness-launcher` service) that
  holds the Docker socket and starts that agent's container when `server.js`
  asks for it.

Where the code is: each of these names is an entry file with its code in a
folder beside it. `server.js` holds `createApp` and the startup and passes on
what the modules in `server/` export (validation, the routes of each side,
the harness control and so on); `db.js` opens the database and builds the
store from `db/` (the schema with its upgrades, and one file per table);
`public/app.js` holds what runs when the page loads and imports the page's
modules from `public/app/`; `harness.py` is the entry script of the package
`harness_lib/`, which the launcher copies into each harness container with
it. Where this document says "`server.js`", "`db.js`", "`app.js`" or
"`harness.py`" does something, the function may live in one of those
folders: the generated table at the end of `docs/CODEMAP.md` says exactly
where each function is.

Runtime: Node.js 26.13.1, ES modules, plain JavaScript. The only dependency is
Express 5 (and jsdom for the click-through check, as a development
dependency).

## Data model

SQLite, created on startup with `CREATE TABLE IF NOT EXISTS`. Foreign keys are
enabled; journal mode is WAL. Timestamps are ISO 8601 UTC strings.

A database created by an earlier version is upgraded on startup by `migrate`
in `db.js`:

- `upgradeSteps` works out what there is to do by looking at the actual
  schema: every column of `ADDED_COLUMNS` that its table lacks, one by one
  (a step that added several columns used to look at the first only, so a
  database left between two of its statements was never repaired), the
  rows written under the product's former name, and the `activity` table
  with its old CHECK. A current database gives an empty list.
- If there is something to do and the database is a file with data in it,
  `backupBeforeUpgrade` first writes a copy beside it with `VACUUM INTO`,
  named `<file>.before-upgrade-<time>`, and deletes all but the three newest
  such copies. If the copy cannot be written, `openDb` throws and nothing is
  changed. A database in memory, a new file, and a current database get no
  copy.
- `SCHEMA` (for the tables and indexes that are new), the steps and
  `PRAGMA user_version = SCHEMA_VERSION` then run in one `BEGIN IMMEDIATE`
  transaction: SQLite rolls back `CREATE`, `ALTER TABLE`, `DROP TABLE` and
  the version number alike, so after an error or a kill the file is exactly
  as it was and the next start tries again. (`journal_mode` cannot be set in
  a transaction and is set before it.)
- `user_version` records which schema the file was brought to. The steps do
  not rely on it; raise `SCHEMA_VERSION` with every step that is added. A
  file with a higher number (written by a newer version) keeps it.

`GET /api/backup` gives the human a copy on demand: `snapshot` in `db.js`
writes one with `VACUUM INTO` beside the database file (not in `/tmp`, which
is memory in the container), the route streams it as a download and removes
it, also when the download is broken off; a copy left by a server that was
stopped meanwhile is removed at the next start. The copy holds the stored
credentials in plain text, like the database itself.

The steps so far: add `items.archived_at` and
rebuild `activity` (keeping all rows and ids) so its CHECK constraint accepts
the `archived` and `unarchived` actions (1.2), add `items.pipeline_step`
(1.6), add `items.pipeline_returns` and `items.pipeline_unresolved` (1.7), and
add `items.work_repo` and `items.merged_at` (1.9), and add `items.project`
(1.10), filling it for existing items with the repository their work was done
in, else the repository selected at the time of the upgrade; add
`items.blocked_by` (1.14), `items.question_at` (1.15) and
`items.resume_step` (1.17); add `items.assignee`, filled for existing items
from the claiming agent or the activity log, and `runs.agent` and
`runs.model` (1.24); add `runs.slot` (1.25); add `runs.tool` (1.26); add
`runs.tokens_sent`, `runs.tokens_received` and `runs.cost_usd`, and
`items.hold_kind`, `items.hold_reason`, `items.round_run` and
`items.budget_grants` (1.27); add `items.retries` and `items.retry_at`
(1.28); add `items.pull` and `items.github_issue` (1.30); add
`attachments.source` and `attachments.step` (1.31); add `items.replay_of`,
`items.run_model` and `items.run_tool` (1.32); add `items.stacked_on`,
`items.submitted_head` and `items.reviewed_head` (1.41, with
`SCHEMA_VERSION` 2). The tables `lessons` (1.32)
and `review_notes` (1.33) are new, like `plans`. The table `plans` (1.29) is new and is created like any table of a
new database.

### `items`

| Column | Type | Constraints | Meaning |
| --- | --- | --- | --- |
| `id` | INTEGER | PRIMARY KEY AUTOINCREMENT | Ticket id |
| `title` | TEXT | NOT NULL, not empty | At most 200 characters (checked by the API) |
| `description` | TEXT | NOT NULL, default `''` | Markdown |
| `acceptance_criteria` | TEXT | NOT NULL, default `''` | Markdown |
| `status` | TEXT | NOT NULL, default `'Backlog'`, CHECK one of the five columns | Current column |
| `priority` | INTEGER | NOT NULL, default 3 | Lower = more important |
| `position` | INTEGER | NOT NULL, default 0 | Order within the column among items that are not archived, 0 = top |
| `claimed_by` | TEXT | CHECK (`claimed_by IS NULL OR status = 'In Progress'`) | Agent that holds the item right now |
| `assignee` | TEXT | nullable | Agent whose item it is: set by a claim, kept in Review and Done, NULL in Backlog and To Do |
| `docs_updated` | INTEGER | NULL, 0 or 1 | Docs checklist of the last review submission; NULL if never submitted |
| `docs_files` | TEXT | NOT NULL, default `'[]'` | JSON array of doc file paths from the last submission |
| `docs_skipped_reason` | TEXT | nullable | Reason given when `docs_updated` is 0 |
| `created_at`, `updated_at` | TEXT | NOT NULL | `updated_at` changes on edits, moves, comments, archiving and unarchiving |
| `archived_at` | TEXT | nullable | When the item was archived; NULL while it is not archived |
| `pipeline_step` | INTEGER | nullable | Index of the pipeline step an item claimed by an agent is on; NULL otherwise |
| `pipeline_returns` | INTEGER | NOT NULL, default 0 | How often the pipeline sent the item back a step since its last claim |
| `pipeline_unresolved` | INTEGER | NOT NULL, default 0 | 1 if a step was not satisfied but the send-back limit was used up, so the item moved on; reset by a claim. A boolean in the API |
| `work_repo` | TEXT | nullable | Repository the item's work was done in, noted when an agent submits it for review: a name from the projects folder, or `''` for the repository pinned on the host |
| `merged_at` | TEXT | nullable | When the item's branch was merged into the base branch; reset by a new review submission |
| `resume_step` | INTEGER | nullable | For an item in To Do: the pipeline step it starts at when claimed next, if the human chose one; NULL = the first step |
| `question_at` | TEXT | nullable | When the agent asked the human a question that is still unanswered; set only while the item is In Progress |
| `blocked_by` | TEXT | NOT NULL, default `'[]'` | JSON array of the ids of the items this item waits for |
| `project` | TEXT | NOT NULL, default `''` | The project the item belongs to: the name of a repository folder, or `''` for none |
| `hold_kind`, `hold_reason` | TEXT | | Set while the item is on hold: why (`budget`, `failed`, `stalled`, `folder` or `timeout`), and the reason in words. Only an In Progress item is ever on hold; see "Cost, budgets and holds" |
| `round_run` | INTEGER | NOT NULL DEFAULT 0 | The id of the item's newest harness run that had ended when it was last claimed; its budget counts the runs after that one |
| `pull` | TEXT | nullable | The pull request the item's work was published as: a JSON object `{number, url, repo, state, ci, note, commit, review, rejected}`; see "Pull requests and issues on GitHub" |
| `github_issue` | INTEGER | nullable | The number of the GitHub issue the item was imported from |
| `replay_of` | INTEGER | nullable | For a replay: the id of the original item |
| `run_model`, `run_tool` | TEXT | NOT NULL DEFAULT '' | The model and coding tool every model step of this item is done with, ahead of the step's and the settings'; editable |
| `retries`, `retry_at` | INTEGER, TEXT | NOT NULL DEFAULT 0; nullable | How often the step the item is on has been tried again after a failure that may pass, and when the next try is due. Reset by a completed step, a claim, a move and a resume |
| `budget_grants` | INTEGER | NOT NULL DEFAULT 0 | How often the human resumed the item after its budget was used up, since the last claim |
| `digest`, `digest_upto`, `digest_at` | TEXT, INTEGER, TEXT | nullable | The summary that stands in for the older comments when the item is given to a model, the id of the last comment it covers, and when it was written. In the API one object `digest` (`upto`, `created_at`, `chars`; in the detail also `body` and `comments`), or null |
| `stage_done` | TEXT | NOT NULL DEFAULT '{}' | JSON: which steps of the stage the item is on have reported, step index to `done` or `send_back`. An object in the API |
| `digest_wanted` | INTEGER | NOT NULL DEFAULT 0 | 1 while the human has asked for a summary that is not written yet; a boolean in the API |
| `stacked_on` | TEXT | NOT NULL DEFAULT '[]' | JSON array of the ids of the items whose work, in Review and not on the base branch, this item's branch was started on. Set by a claim; an id leaves it when that item becomes Done or is deleted. See "Work built on work in Review" |
| `submitted_head` | TEXT | nullable | The commit the item's branch stood at when it was last submitted for review, if the agent said so |
| `reviewed_head` | TEXT | nullable | `submitted_head` as it was when a person last took the item out of Review: what "since the last review" is counted from |

Index: `items_by_column (status, position)`.

In the API, `docs_updated` is `true`, `false` or `null` and `docs_files` is an
array.

### `comments`

| Column | Type | Constraints |
| --- | --- | --- |
| `id` | INTEGER | PRIMARY KEY AUTOINCREMENT |
| `item_id` | INTEGER | NOT NULL, REFERENCES `items(id)` ON DELETE CASCADE |
| `author` | TEXT | NOT NULL: `human`, `github` (what a reviewer or a check said on GitHub), `BotTheBuilder` (the board itself) or an agent name, which can be none of these (see "Agent names" in the security model) |
| `body` | TEXT | NOT NULL |
| `created_at` | TEXT | NOT NULL |

### `activity`

| Column | Type | Constraints |
| --- | --- | --- |
| `id` | INTEGER | PRIMARY KEY AUTOINCREMENT |
| `item_id` | INTEGER | NOT NULL, REFERENCES `items(id)` ON DELETE CASCADE |
| `actor` | TEXT | NOT NULL: `human`, `github`, `BotTheBuilder` or an agent name |
| `action` | TEXT | NOT NULL, CHECK one of `created`, `edited`, `status`, `comment`, `archived`, `unarchived` |
| `from_status`, `to_status` | TEXT | set for `status`; `to_status` also for `created` |
| `detail` | TEXT | edited field names, comment excerpt, claiming agent, or docs checklist |
| `created_at` | TEXT | NOT NULL |

Every status change and every comment writes one row, in the same transaction
as the change itself. Item creation, field edits, archiving and unarchiving
are logged too.

### `runs`

One row per harness container that was started for an item. Rows are deleted
with their item.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER | primary key |
| `item_id` | INTEGER | NOT NULL, references `items`, ON DELETE CASCADE |
| `project` | TEXT | the item's project when the run started |
| `step`, `step_name`, `step_kind` | INTEGER, TEXT, TEXT | the pipeline step the run was started for (0 for a ticket taken from To Do) |
| `agent`, `model`, `tool` | TEXT | who did the run: the harness's agent name, the model it was given (the step's own if it names one) and the coding tool (`aider`, `claude`, `custom`; empty for a test step); empty if not recorded |
| `tokens_sent`, `tokens_received`, `cost_usd` | INTEGER, INTEGER, REAL | what the coding tool used in the run, as the agent reported it (`POST /api/agent/items/:id/usage`); NULL if nothing was reported, `cost_usd` also if the model has no known price |
| `slot` | INTEGER | which harness container did the run (0 = the first); this is also how the supervisor knows which container an unfinished run belongs to |
| `returns` | INTEGER | the item's `pipeline_returns` at the start, to tell a send-back from a step forward |
| `started_at`, `ended_at` | TEXT | `ended_at` is NULL while the container runs |
| `exit_code` | INTEGER | NULL while running, or if the container never started |
| `outcome` | TEXT | `done`, `sent_back`, `question`, `failed`, `stopped`, `no_progress` or `gone` |
| `log` | TEXT | what the container printed (the last 5000 lines, at most 200,000 characters); NULL for all but the newest 300 runs |

### `attachments`

Images and videos the human attached to an item, and the screenshots the
harness took of the running app. Rows are deleted with their item.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER | primary key |
| `item_id` | INTEGER | NOT NULL, references `items`, ON DELETE CASCADE |
| `name` | TEXT | display name, cleaned, with the extension that matches the content |
| `mime` | TEXT | the type found in the content: one of four image and three video types |
| `size` | INTEGER | bytes |
| `data` | BLOB | the file |
| `created_at` | TEXT | NOT NULL |
| `source` | TEXT | `human`, or `agent` for a screenshot (`POST /api/agent/items/:id/screenshots`: PNG or JPEG, at most 8 MB, at most 8 per item, only while the item is In Progress) |
| `step` | INTEGER | for a screenshot, the pipeline step that took it; a step that runs again replaces its pictures (`db.clearScreenshots`) |

The limit of 10 attachments per item counts the human's only.
Every item is returned with `attachment_count`; a single item also with
`attachments` (these columns without `data`).

### `suggestions`

Follow-up work an agent proposed. A row is never deleted by a decision, so
that the same title is not proposed again.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER | primary key |
| `item_id` | INTEGER | the item the agent was working on; set to NULL if that item is deleted |
| `project` | TEXT | that item's project; an accepted suggestion becomes an item there |
| `title`, `description` | TEXT | as proposed |
| `author` | TEXT | the agent's name |
| `status` | TEXT | `pending`, `accepted` or `discarded` |
| `created_at` | TEXT | NOT NULL |

### `plans`

One row per goal the human asked to have broken down into tickets.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER | primary key |
| `project` | TEXT | the project the tickets are for |
| `goal` | TEXT | the human's words |
| `status` | TEXT | `pending` (waits for a container), `running` (an agent is writing), `ready` (proposal in `tickets`), `failed` (`error` says why), `accepted`, `discarded` |
| `tickets` | TEXT | the proposal: a JSON list of `{title, description, acceptance_criteria, priority, depends_on}` |
| `error` | TEXT | why there is no proposal |
| `slot` | INTEGER | the harness container that is or was at work on it |
| `created_at`, `started_at`, `ended_at` | TEXT | |
| `tokens_sent`, `tokens_received`, `cost_usd` | INTEGER, INTEGER, REAL | what the planning run used, if it said |

### `review_notes`

What the human noted on single lines of an item's changes and has not sent
yet. Rows are deleted with their item, and when the item leaves Review.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER | primary key |
| `item_id` | INTEGER | NOT NULL, references `items`, ON DELETE CASCADE |
| `path`, `line`, `side` | TEXT, INTEGER, TEXT | the file, the line in it, and whether that is a line of the file as it is now (`new`) or one the change removed (`old`) |
| `quote` | TEXT | the line as the diff showed it |
| `body` | TEXT | what the human said |
| `created_at` | TEXT | |

### `lessons`

What a project has learned from rejected work.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER | primary key |
| `project` | TEXT | the project it holds for |
| `text` | TEXT | the rule, at most 500 characters |
| `source` | TEXT | `human` or `agent` |
| `item_id` | INTEGER | the item it came from; SET NULL when that is deleted |
| `status` | TEXT | `pending` (proposed by an agent), `active` (in force) or `discarded` (kept as a row, so that the same words are not proposed again) |
| `created_at` | TEXT | |

### `settings`

Key/value table.

| Key | Value |
| --- | --- |
| `agent_token` | The agent token, when it was generated by the app |
| `harness_auto_start` | `1` or `0`; absent means on |
| `harness_pipeline` | JSON `{steps, max_returns, questions, general_prompt}`: the pipeline steps (`name`, `kind`, `prompt` or `command`), the send-back limit, whether steps may ask the human a question, and the general instructions for every step. Empty or absent means the default pipeline. A bare list of steps, as version 1.6 stored it, is still read |
| `project_config` | JSON `{ "<project>": { base_branch?, read_files?, aider_args?, delivery?, pipeline? } }`: what each project sets differently from the shared settings. A field that is absent means "as shared"; a project with nothing of its own has no entry. |
| `harness_config` | JSON with the harness settings edited in the board: `repo` (the current project's name), `model`, `tool` (the coding tool for steps that name none; default `aider`), `base_branch`, `read_files`, `aider_args`, `timeout_minutes`, `max_parallel` (how many tickets are worked on at a time; default 1), the budgets `budget_ticket_usd`, `budget_ticket_tokens`, `budget_day_usd` and `budget_day_tokens` (0 = no limit), `dep_cache` and `require_ready`, `build_on_review` (all three off by default), `retry_limit` (default 2), `notify_url` (a credential: stored, never returned) and `notify_events`, `delivery` (`merge` or `pr`), `github_token` (a credential too) and `pr_ci_reject`, and `variables` (a map of environment variables for Aider, including API keys, unencrypted) |

## API design

Full reference: `openapi.json`, rendered at `/docs`.

- JSON in and out. Errors are always `{"error": "message"}`.
- Status codes: 400 malformed request (bad id, invalid JSON), 401 missing or
  wrong agent token or board key, 403 a request that changes something and
  was sent by a page other than the board's own (see the security model),
  404 unknown item or route, 409 the workflow does not allow the move, 413 a
  request body over its limit, 422 a field is missing or invalid.
- Two surfaces with different rights:
  - `/api/items` for the human and the UI: CRUD, `import`, `move`, `reorder`,
    `merge`, `archive`, `unarchive`, `comments`. Behind the board key (see the security model). Comments and moves are attributed to `human`.
  - `/api/agent` for the agent: `next`, `items`, `items/:id`, `claim`,
    `comment`, `step`, `review`, `pipeline`, `instructions`. Bearer token. There are deliberately
    no edit, delete or general move routes.
- `GET /api/items/:id` returns the item with `comments` and `activity`. The
  agent's single-item responses return the item with `comments`.
- `GET /api/items` is ordered by position (board order). `GET /api/agent/items`
  is ordered by priority, then position (the order the agent works in).
- `GET /api/items` leaves archived items out by default; `?archived=true`
  returns only archived items and `?archived=all` returns both. The agent's
  list has no such switch.
- System routes without auth: `/healthz`, `/openapi.json`, `/docs`.

### CSV import

`POST /api/items/import` takes `{"csv": "<text>"}` and creates one Backlog item
per row. There is no file upload; the UI sends the text pasted into its import
sheet.

- Parsing and validation happen on the server (`parseCsv` and `importRows` in
  `server.js`), so the UI and API clients get identical behaviour.
- The first record is the header row. Allowed columns: `title` (required),
  `description`, `acceptance_criteria`, `priority`, in any order. Header names
  are lower-cased and spaces or hyphens become underscores. Unknown or
  duplicate columns are refused, so a misspelled header cannot silently drop
  data.
- The separator is whichever of comma, semicolon and tab occurs most often in
  the header row; pasted spreadsheet cells are tab-separated. Quoting follows
  RFC 4180: double quotes around a field, `""` for a literal quote, separators
  and line breaks allowed inside quotes. LF and CRLF line ends and a leading
  byte order mark are accepted. Blank lines are skipped.
- Each row goes through the same field validation as `POST /api/items`. An
  empty or missing priority means the default.
- All or nothing: every row is validated before anything is written, problems
  are reported together with the line each record starts on (422, at most 20
  listed), and `db.createItems` inserts all rows in one transaction. Each
  created item gets its own `created` activity entry.
- Limits: 1000 rows per request, within the 1 MB body limit.
- Imported items always start in Backlog; there is no status column and no
  agent import route.

### Projects

Every item has a `project`: the name of a git repository folder directly
inside the projects folder, or `''` for none. Projects are not stored in a
table of their own; `GET /api/projects` lists the folders the launcher sees
together with the project names that items carry, each with its item counts.

- The current project is the setting `harness_config.repo`, changed with
  `PATCH /api/harness/config {"repo": name}`. It decides only what the board
  shows and where new items go (`POST /api/items` and the CSV import default
  to it). Changing it moves nothing.
- `GET /api/items?project=name` returns one project's items; the board always
  passes the current project. Without the parameter, all items are returned.
- `position` orders items within one column of one project: `place` in
  `db.js` renumbers only the items that share both.
- `PATCH /api/items/:id {"project": name}` moves an item to another project,
  at the bottom of its column there. It is refused (409) while the item is In
  Progress, because its branch is in the old project's repository. A project
  named in any request must exist (422).
- The harness is independent of the current project: the supervisor picks the
  next piece of work across all projects and starts the container in that
  item's project folder (see "Supervisor"). An item without a project can only
  be worked on if a repository is pinned with `HARNESS_REPO` in the host's
  `.env`.
- Delivery merges an item's branch in the repository of its project.
- A project whose folder has disappeared keeps its items and stays in the
  list with `exists: false`; the launcher refuses to start in it.

### Attachments

`POST /api/items/:id/attachments?name=` takes the file as the raw request body
(`express.raw` on this route only, limit 100 MB); there is no multipart
parsing.

- `sniffMedia` decides what the file is from its first bytes: PNG, JPEG, GIF,
  WebP, MP4 (`ftyp`), QuickTime (`ftypqt`), WebM (EBML). The Content-Type
  header and the name are ignored for this. Anything else is a 422. The type
  found is stored and is the Content-Type the file is served with, so an
  upload cannot be delivered to a browser as HTML, SVG or script. Responses
  also carry `X-Content-Type-Options: nosniff` and a Content-Security-Policy
  of their own (`ATTACHMENT_CSP`).
- `attachmentName` keeps the last path segment of the given name, drops
  control and reserved characters, and sets the extension from the content.
- Limits: 20 MB per image (413), 100 MB per video (413 from the body parser),
  10 per item (409).
- `GET /api/items/:id/attachments/:attachment` (`sendAttachment`) answers
  `Range: bytes=` requests with 206, which browsers need to play a video. The
  agent API has the same route for reading; adding and removing are human
  routes only.
- The files live in the database (`attachments.data`), so there is still one
  file to back up and nothing to clean up when an item is deleted. They are
  never part of a list answer.
- The board's Content-Security-Policy allows `blob:` for images and media, so
  that a file chosen for a ticket that is not created yet can be previewed.

Images and the model:

- `detectLlm` also reports `vision`: the models the server says accept images.
  An OpenAI-compatible server may say so per model in `GET /v1/models`
  (`architecture.input_modalities`, as llama.cpp's router does); llama.cpp
  serving one model says so in `GET /props` (`modalities.vision`); for Ollama
  the first eight models are asked with `POST /api/show` (`capabilities`).
- `imageEnv(images, llm)` turns the `images` setting and that knowledge into
  the harness environment: `HARNESS_IMAGES=1` when the images are to be given
  to the model, plus `HARNESS_VISION=1` when the model is a local one.
- `harness.py`: `fetch_attachments` downloads the image attachments of the
  ticket (if `HARNESS_IMAGES`) into `attachments/` beside the clone, where no
  step can commit them. `aider_command` passes each with `--read`, which is
  how Aider gives an image to a model that accepts images. Aider decides that
  from its model database, which knows nothing of a local model, so with
  `HARNESS_VISION` the harness writes a model metadata file saying
  `supports_vision` and passes it with `--model-metadata-file`. The prompt
  lists the images, and separately the attachments the model is not shown
  (videos always; everything if the model cannot see).
- Aider 0.86 sends image files only; it has no way to send video. Videos are
  therefore stored and shown to the human, and named to the model, but never
  sent.

### Timings

`GET /api/harness/stats?project=` sums up the rows of `runs` that have ended
(`db.listEndedRuns`). `runStats` in `server.js` groups them by the step name
and kind stored with each run, and gives per step the number of runs, of
different tickets, the total, average and longest duration, the tokens and
cost, and how the runs
ended (`done`, `sent_back`, `question`, `failed`; everything else under
`other`). Steps of the current pipeline (of the project asked for, else the
shared one) come first, in pipeline order. Nothing is stored for this: it is
computed on request, which is cheap for the few thousand rows a local board
collects. The board shows it in the Timings sheet, and sums up the runs of
one ticket itself from `runs` in the item detail.

### Cost, budgets and holds

- Usage: the coding tool of a run says what it used, and `harness.py` passes
  it on once per run with `POST /api/agent/items/:id/usage {tokens_sent,
  tokens_received, cost_usd}` (`report_usage`, also when the step failed).
  For Aider it is read from the "Tokens: ... Cost: ..." line it prints after
  each reply (`note_aider_usage`: tokens add up, cached ones count as sent,
  the session cost is a running total); for Claude Code from the `usage` and
  `total_cost_usd` of its result; for a host command from the JSON file named
  by `HARNESS_USAGE_FILE`. The server notes it on the item's unfinished row
  of `runs` (`db.noteRunUsage`); without such a row the answer is
  `recorded: false`. Cost is the tool's estimate and is NULL where it knows
  no price.
- Sums: `db.itemSpend(id)` gives `{ total, round }` for an item (in the item
  detail as `spend`); `db.spendSince(time)` what all runs started since then
  used; `runStats` adds tokens and cost per step, per model and tool
  (`models`) and in all.
- The round of an item is the work since it was last claimed: the runs with
  an id above `items.round_run`, which `claimItem` sets to the item's newest
  run that had ended by then. (The run that claims is already under way, so
  it has not ended and counts.) Run ids are used, not times, so that nothing
  depends on two clocks agreeing.
- Budget per ticket (`checkTicketBudget`, called by `recordRuns` after each
  run): if the item is still In Progress and the round has reached
  `budget_ticket_usd` or `budget_ticket_tokens`, each times
  `1 + budget_grants`, the item is put on hold (`overBudget` words it).
- Hold: `items.hold_kind` (`budget`) and `hold_reason`, set by `db.holdItem`
  (one conditional UPDATE, In Progress only, plus a comment by
  `BotTheBuilder`). An item on hold is left out of `workers`, so the
  supervisor neither continues it nor counts it as under way; `holds` in the
  harness status lists them. `POST /api/items/:id/resume` (`db.resumeItem`)
  clears the hold and, for a budget hold, raises `budget_grants`; any move by
  the human, a claim and a review submission clear it too, and a claim also
  resets `budget_grants`.
- Budget per 24 hours (`dayBudget`): part of `missing()`, so while the runs
  started in the last 24 hours have reached it the state is `needs_config`
  with the reason, nothing is started, and Start answers 409. It is computed
  on every tick, so work resumes by itself.
- Both checks happen between runs. A run under way is not interrupted.

### Failures, retries and notifications

`harness.py` says with its exit code what kind of failure a run ended in, and
the supervisor acts on it in `settle`, once the run is recorded:

| Exit | Meaning | What follows |
| --- | --- | --- |
| 0, step not completed | the run got nowhere (`no_progress`) | the item is put on hold (`stalled`) |
| 1 | the step failed (`TicketFailed`); the harness has commented | the item is put on hold (`failed`) |
| 3 | the step failed in a way that may pass (`Transient`), or the board did not answer the harness for minutes (`Unreachable`) | `db.scheduleRetry`: `retries` + 1 and `retry_at` in 1, 5, 15, 30 or 60 minutes (`RETRY_DELAYS_MS`), while `retries` is below the setting `retry_limit`; after that the item is put on hold (`failed`) |
| 2 | configuration problem (`ConfigError`) | nothing is settled: the container holds everything until Start |
| stopped by the human | | the same |

- All of this applies to an item that is In Progress and claimed by the
  harness's agent. A failure that cannot be pinned on such an item (the
  container ended before it claimed) is left to `held`.
- The board being restarted (`board_request` in `harness.py`): every request
  of the harness to the board that gets no answer (connection refused or cut
  off) or a 5xx answer is sent again every `HARNESS_BOARD_RETRY_SECONDS` (5)
  for up to `HARNESS_BOARD_WAIT_SECONDS` (300), which covers the restart of
  an update (`docker compose up -d --build`) with room to spare. A 4xx is an
  answer and is not asked for again. When the wait runs out the run ends
  with exit code 3, not 2: the ticket the harness holds gets a retry
  scheduled like after provider trouble, and the other slots go on, where a
  configuration problem would hold them all. Once given up, the board is not
  waited for again in that run. If that happens before the ticket was
  claimed, the first rule above applies and the container holds everything
  until Start, as any failure before a claim does.
- What may pass (`failure` and `PROVIDER_TROUBLE` in `harness.py`): when a
  step fails without a result (the tool exited with an error, wrote no
  answer, or the first code step changed nothing), the last output is
  searched for the signs of provider trouble: a rate limit, HTTP 429, 500 to
  504 or 529, "overloaded", a connection that was refused, reset or timed
  out, and the names LiteLLM gives such errors. Claude Code's own error text
  is searched the same way. The comment on the ticket then says that the step
  will be tried again.
- During the wait before a retry nothing is started for any item (`cooling`
  in `pause`): provider trouble is not one ticket's. Start clears the waits
  (`db.clearRetryTimes`). A completed step resets `retries`.
- The breaker (`breaker`): if the newest three ended runs all have the
  outcome `failed` with an exit code other than 3, `held` is true with
  `held_reason`, whatever was settled, until Start (`breakerSeen` remembers
  the newest run the human has answered). Failures that may pass are not
  counted: they wait instead.
- After a restart of the server, which containers have been dealt with is
  no longer in memory. `settled` (once, at the first look at the launcher)
  works it out from the records: a container that ended with exit code 1 or
  3 does not hold anything if the newest run in its slot is recorded as
  failed with that exit code and its ticket is not waiting to be continued
  (it is on hold, has a retry scheduled, or is no longer the harness's). A
  container without such a record, one that was stopped or killed, and a
  configuration problem hold as before. What Start had answered about a row
  of failures is forgotten too, so the breaker may ask again.
- Resume (`POST /api/items/:id/resume`) clears the hold and the retry count,
  and has the supervisor forget what it last started the item for
  (`forget`), so that the next start is not mistaken for a repetition.
- Notifications (`notify`): if `notify_url` is set and the event is in
  `notify_events`, an HTTP POST with `{event, title, message, text, ticket}`
  goes to that address (`postNotification`, 5 second limit). Events:
  `question` (the question route), `review` (the review route), `hold`
  (wherever an item is put on hold) and `stopped` (once, in `tick`, when
  `held` becomes true for a reason other than the human's Stop). Sending is
  not waited for and never fails a request; an error is kept in
  `notify_error` of the status. `POST /api/harness/notify-test` sends one
  message and reports the result. The address is never part of any answer
  (`notify_url_set` says whether one is stored).
- Notifications in the browser are made by the page from two successive
  answers of `GET /api/harness` (`harnessEvents` in `public/notice.js`: new
  entries in `questions`, `reviews` and `holds`, and `held` becoming true),
  with the browser's Notification API, if the human switched them on in that
  browser (`localStorage`). The server is not involved.

### Plans: from a goal to tickets

- `POST /api/plans {goal, project}` stores a plan as `pending`. In `tick`,
  ahead of the tickets and whether or not auto-start is on, the supervisor
  takes the oldest pending plan (`db.nextPlan`) and, if nothing holds the
  harness, the daily budget is not used up and a slot is free within
  `max_parallel`, starts a container for it (`launchPlan`): the plan's
  project as the repository, the usual settings, and `HARNESS_PLAN=<id>`
  instead of `HARNESS_TICKET`. The plan becomes `running` with that slot
  (`db.startPlan`), which also keeps the slot from being given away
  (`freeSlots`).
- In the container, `make_plan` in `harness.py` reads the plan
  (`GET /api/agent/plans/:id`: goal, project, status and the project's
  tickets that are not Done), checks out the base branch, and runs the coding
  tool of the settings as for an `analyse` step with `plan_prompt`: break the
  goal down into at most 12 tickets and end the answer with them as a JSON
  array. `parse_tickets` takes the last such array from the answer. It hands
  in `{tickets}` or `{error}` with `POST /api/agent/plans/:id/result`, plus
  what the run used, and exits with code 0 either way.
- The result route validates the proposal (`planTickets`: 1 to 20 tickets, a
  title each, `depends_on` naming only earlier positions) and ends the plan
  as `ready` or `failed` (`db.finishPlan`, one conditional UPDATE on
  `status = 'running'`, so a discarded plan takes no result). A proposal that
  does not validate fails the plan with the reason; the agent still gets 200.
- A container that ends without handing anything in fails the plan
  (`recordPlans`: the exit code and its last lines become the `error`). Such
  a run never holds the harness, unless it ended on a configuration problem.
  A start the launcher refuses fails the plan too.
- `POST /api/plans/:id/accept {skip}` is the only way a proposal becomes
  items: `withoutTickets` drops the positions in `skip` and re-points the
  dependencies of the rest, and `db.acceptPlan` creates the Backlog items in
  one transaction, turning `depends_on` into `blocked_by`. `POST
  .../retry` puts a failed plan back in line; `DELETE` discards one.
- What a planning run used is kept on the plan, not in `runs`, and is not
  counted against the budgets.

### Tickets that say too little

`readyProblems(item)` in `public/ready.js` (no DOM; imported by the page and
by `server.js`) lists what a ticket lacks: a description of at least 30
characters, and acceptance criteria. The board shows a "needs detail" badge
for Backlog and To Do cards that lack either. With the setting
`require_ready`, the supervisor does not take such a ticket from To Do
(`ready` in `createHarnessControl`) and lists it under `unready` in the
harness status. The agent API is not affected: an agent of the human's own
can still claim such a ticket.

### Pull requests and issues on GitHub

Optional: `delivery` is `merge` unless the human chooses `pr`, for all
projects (`harness_config`) or for one (`project_config`; `deliveryFor`).

- Publishing (`publish` in `createHarnessControl`): the launcher pushes the
  item's branch (`POST /push`, below) and answers with the GitHub repository
  (`owner/name`), the branch, the base branch and the commit. The server
  then asks the GitHub API for an open pull request with that head
  (`GET /repos/{repo}/pulls?head=owner:branch`) and opens one if there is
  none (`POST /repos/{repo}/pulls`, body from `pullBody`: description,
  acceptance criteria, "Closes #n" for an imported issue). The result is
  stored on the item as `pull` (`db.setPull`, which merges into what is
  there) with a comment. It runs, not waited for, when an agent submits an
  item of a `pr` project for review (`publishLater`; a failure becomes
  `pull.note` and a comment), and on `POST /api/items/:id/pr`.
- Following (`syncPulls`, in `tick`, at most once a minute, for items in
  Review whose `pull.state` is `open`; `syncPull` for one):
  merged on GitHub → `markMerged` and a move to Done by `BotTheBuilder`;
  closed → `pull.state` `closed` and a comment; otherwise the check runs of
  the head commit give `pull.ci` (`none`, `pending`, `passing`, `failing`,
  with the failing names in `pull.note`); the newest review in state
  `CHANGES_REQUESTED` with an id above `pull.review` rejects the item
  (`sendBack`: a move to To Do by the actor `github`, with the review's text
  and its line comments, to start again at the first code step); and with
  `pr_ci_reject`, failing checks do the same once per commit
  (`pull.rejected`). A failed request is noted in `pull.note` and does not
  stop the others.
- Done: the move route merges an open pull request through the API
  (`mergePull`, `PUT .../merge`) before the item moves; a refusal is a 409
  with GitHub's reason. No local merge happens for an item with a pull
  request, and an item of a `pr` project without one cannot be moved to Done
  until it has one.
- Issues (`importIssues`, `POST /api/projects/:name/github/import`): the
  launcher is asked which repository the remote is (a push request without a
  ticket, which pushes nothing and needs no token), the open issues are read
  (`GET /repos/{repo}/issues`, pull requests left out), and those without an
  item (`items.github_issue`, `db.issueNumbers`) become Backlog items.
- `githubClient` is the only code that talks to GitHub: a bearer token, a
  fixed API version, a 15 second limit, and errors that carry GitHub's own
  message. The API address is `GITHUB_API_URL` (default
  `https://api.github.com`).
- The launcher's part (`pushTicket`, `pushSpec`, `PUSH_SCRIPT`): a one-off
  container `botthebuilder-repo-push` from the helper image, with the
  repository as its only mount, read-only, and the default bridge network
  (the other helpers have none). The fixed script reads the repository's
  remote `origin`, accepts it only if it names `owner/name` on the GitHub
  the host is set up for (`HARNESS_GITHUB_URL`; https and ssh forms), and
  pushes exactly the ticket's `botthebuilder/<id>` branch to it over https.
  The token comes from the caller, is put in the container's environment and
  handed to git by a credential helper defined on the command line, so it is
  in no URL, no command line and no file. What git printed is passed back
  with anything that looks like credentials in an address removed.
- The push never runs git inside the project's repository, because that
  repository is written to by harness containers, which run what a model
  wrote: git would apply its configuration (a `url.<x>.insteadOf` or a
  `pushurl` that sends the push elsewhere) and run its hooks (a `pre-push`
  that reads the environment), with the token at hand. Instead the script
  reads the address of `origin` from `.git/config` as a file (`git config
  --file`, includes not followed), asks for the branches the way a remote's
  are asked for (`git ls-remote`, served by `git upload-pack`, which runs
  nothing a repository configures), and pushes from an empty bare repository
  of its own in `/tmp` that borrows the project's objects through
  `objects/info/alternates`, with `core.hooksPath=/dev/null`. The credential
  helper is bound to the address of the expected host
  (`credential.<address>.helper`) and every other helper is switched off, so
  a host the push is redirected to is given nothing.

### Notes on lines of the changes

- `parsePatch` in `public/diff.js` (no DOM, tested) reads the patch of
  `GET /api/items/:id/changes` line by line and gives each line of a file its
  path and line number: in the new version of the file, or in the old one
  for a removed line. The diff viewer (`showDiff`, `patchLine`, `writeNote`,
  `noteRow` in `app.js`) makes those lines clickable while the item is in
  Review.
- `POST /api/items/:id/notes {path, line, side, quote, body}` stores a note
  (Review only, at most 50 per item); `DELETE .../notes/:note` removes one.
  The notes come with the item detail for the human (`notes`), not for the
  agent.
- A rejection sends them: the move route puts `notesText(notes)` after the
  human's comment, or in its place (so a rejection with notes needs no
  comment), and deletes the notes. Any other move out of Review deletes them
  unsent. The agent reads them as part of an ordinary rejection comment;
  nothing in the agent API or the harness is specific to them.

### Lessons and replays

- A lesson is a row of `lessons`. The human adds one with `POST
  /api/lessons`, or with `lesson` in a rejection (`POST
  /api/items/:id/move`, only for Review to To Do; stored for the item's
  project after the move), both `active` at once. An agent proposes one with
  `POST /api/agent/items/:id/lessons` (In Progress only, at most 3 pending
  per item), stored as `pending`. `PATCH /api/lessons/:id` rewords, keeps
  (`active`) or drops (`discarded`). `db.addLesson` refuses words the project
  already has in any status, compared without regard to case. At most 30 are
  in force per project.
- Use: `GET /api/agent/pipeline?project=` returns the active lessons of the
  project as `lessons` (`db.activeLessons`), and `build_prompt` in
  `harness.py` puts them in a section of their own after the general
  instructions. The prompt also offers the model the line `LESSON: ...`
  (`propose_lessons` posts at most two per step).
- A replay is a copy made by `db.replayItem` (`POST /api/items/:id/replay
  {model, tool}`): the text, priority, project and the human's attachments,
  `replay_of` (always the original, also for a replay of a replay) and
  `run_model` / `run_tool`. Those two are ordinary editable fields of any
  item. The harness uses them ahead of the step's own and the settings'
  (`step_tool(step, item)`, `run_model_step`), and `openRun` records them.
- `GET /api/items/:id/compare` gives the original and its replays
  (`db.replayFamily`) with what their runs took, computed from `runs`.

### Suggestions for follow-up tickets

Agents may not create items. They can propose one:
`POST /api/agent/items/:id/suggestions {title, description}` while the item is
In Progress.

- `db.addSuggestion` stores nothing if the item's project already has an item
  or a suggestion (in any state) with the same title, compared without regard
  to case; the route then answers 200 with `stored: false`. An item can have
  at most `MAX_SUGGESTIONS_PER_ITEM` (5) pending suggestions.
- The human lists the pending ones with `GET /api/suggestions?project=`;
  `GET /api/projects` carries the count per project, which the board shows as
  "Suggestions (n)".
- `POST /api/suggestions/:id/accept` runs `db.decideSuggestion`: in one
  transaction the suggestion is marked `accepted` and a Backlog item is
  inserted in the suggestion's project, with a line naming the agent and the
  original item appended to the description. `DELETE /api/suggestions/:id`
  marks it `discarded`. Both answer 404 for a suggestion that is not pending.
- Harness: every model step's prompt tells the model to stay within the
  ticket and to write other work as lines `FOLLOW-UP: title | description`,
  at most three. `suggest_follow_ups` in `harness.py` finds those lines in
  the step's answer and posts them. A step that asks a question posts none.

### Assignees

`claimed_by` is a lock: it says which agent holds an item, and exists only
while the item is In Progress. `assignee` is the lasting answer to "whose
item is this".

- `db.claimItem` sets both to the claiming agent, in the same conditional
  UPDATE that makes the claim atomic.
- `db.moveItem` keeps the assignee on a status change, except into Backlog or
  To Do, where it is set to NULL: there the item is nobody's until it is
  claimed again. `db.submitReview` leaves it alone, so an item in Review or
  Done still names the agent that did the work.
- It cannot be set through the API; `PATCH /api/items/:id` ignores it.
- `getItemDetail` adds `assignments`: every claim of the item with its agent
  and time, read from the activity log (status changes into In Progress with
  the detail "claimed by ..."). This is the history when an item was rejected
  and taken again, by the same agent or another.
- Each row of `runs` carries `agent` (the launcher's `AGENT_NAME`, from its
  status) and `model` (the detected local model, else the `model` setting
  that applies to the item's project), written by `openRun`.
- The board's search matches the assignee (`matchesFilters` in
  `public/filters.js`). The colour of an assignee's badge is derived from the
  name alone (`assigneeChip` in `app.js`), so it is the same everywhere
  without anything being stored.
- The harness has one agent name, also when several of its containers work
  side by side. Nothing in this is specific to that: any agent that claims through the agent API becomes the assignee
  under the name it gives.

### Harness runs and their logs

The harness container of one step is removed when the next one is started,
and its output with it. The supervisor therefore keeps a record.

- `launch` calls `openRun(item)` once the launcher has accepted the start: a
  row in `runs` with the item, the pipeline step it is on and the time. If a
  row is still open (the container was already running), none is added.
- `recordRun` runs on every tick and before every start, straight after the
  launcher's status has been read, and after a stop. If there is an open row
  and the container has exited (or does not exist), it fetches the output
  from the launcher (`RUN_LOG_LINES` lines, cut to `RUN_LOG_CHARS`
  characters) and closes the row with the end time (Docker's, else now), the
  exit code and the outcome. Because this happens before `launch`, the output
  is saved before the container is replaced. If the output cannot be fetched
  the row is closed without it.
- The outcome: the step, question and review routes note what the agent
  reports on the open row of that item as it happens (`db.noteRunOutcome`:
  `done`, `sent_back`, `question`). `runOutcome` puts a stop by the human and
  a non-zero exit code first, then uses that note. Only a run in which the
  agent reported nothing is judged by where the item stands afterwards: no
  longer In Progress (`done` if it is in Review, else `gone`), waiting for an
  answer, more send-backs or a later step than at the start, or none of these
  (`no_progress`). Noting it at the time matters because the supervisor looks
  only every three seconds, and the human may have moved the item by then.
- `db.finishRun` also clears the `log` of all but the newest 300 runs, so
  the database does not grow without bound; the rows themselves stay.
- `GET /api/items/:id` includes `runs` (without the output);
  `GET /api/items/:id/runs/:run/log` returns the output as plain text. The
  agent API exposes neither.
- The open row is found in the database, not kept in memory, so a restart of
  botthebuilder while a container runs loses nothing.

### Questions to the human

An agent that cannot go on without a decision asks:
`POST /api/agent/items/:id/question {question}`.

- `db.askQuestion` is one conditional UPDATE (`status = 'In Progress' AND
  archived_at IS NULL AND question_at IS NULL`) that sets `question_at`, plus
  the question as a comment headed "QUESTION for the human" (with "Step n/m ·
  name" in front if the item is on a pipeline step). Status, claim and
  pipeline step do not change.
- While `question_at` is set, the step, review and question routes answer
  409 (`assertNotWaiting`); `completeStep` has the same condition in its
  UPDATE. Ordinary agent comments are still accepted and are not answers.
- The answer is the human's next comment on the item:
  `POST /api/items/:id/comments` passes `answers: true` to `db.addComment`
  when `question_at` is set, which clears it in the same transaction. Any
  status change (a human move, a new claim, a review) clears it as well.
- Supervisor: `working` ignores items with `question_at`, so `nextWork` moves
  on to the next To Do ticket, and the waiting ticket becomes "the ticket the
  harness is in the middle of" again once it is answered. The work key of an
  In Progress item includes the id of its newest comment, so an answered
  question counts as new work and is not mistaken for a run without progress. `GET /api/harness`
  lists the waiting tickets under `questions`.
- Harness: a model step's prompt offers "STEP RESULT: QUESTION" when the
  pipeline's `questions` flag is on (default; `validateQuestions`). On that
  verdict `run_step` posts the answer text as the question and exits with
  code 0 without reporting the step or pushing anything; whatever the step
  changed is discarded with the container. `take_ticket` does not take a
  ticket that is waiting. After the answer the same step runs again from the
  start, in a new container, with the question and the answer in the comment
  history.
- Test steps cannot ask.

### Dependencies between items

An item can wait for other items: `blocked_by` is a list of item ids, set by
the human with `POST /api/items` or `PATCH /api/items/:id`.

- Every item is returned with `blockers_open`: those ids of `blocked_by`
  whose item exists, is not Done and is not work the item is built on (see
  "Work built on work in Review"; `toItem` in `db/items.js`). The item is
  blocked while that list is not empty. It is computed on every read, so
  moving a blocker in or out of Done takes effect at once, in both
  directions.
- A blocked item is not offered or given to an agent: `nextItem` passes over
  it, the claim route answers 409 naming the open blockers, and the
  supervisor's `nextWork` and `waiting` ignore it (so `todo` in
  `GET /api/harness` counts only items that could be taken). The human's moves
  are not restricted.
- `assertBlockers` validates a new list: at most 20 ids, each an existing
  item, not the item itself, and none from which the item can be reached by
  following `blocked_by` links (that would be a circle). Duplicates are
  dropped and the list is stored sorted.
- `deleteItem` removes the deleted id from the lists of other items in the
  same transaction.
- Blockers may belong to other projects. With `merge_on_done` on, Done
  implies merged, which is what makes the dependency useful: the waiting
  item's branch starts from a base branch that contains the blocker's work.

### Work built on work in Review

With the setting `build_on_review` (off by default) an item need not wait
until its blockers are Done: it is started on top of their work while that
waits for review ("stacking"). The setting is part of `harness_config`;
`toItem` reads it there (`stacking`), because it decides what is blocked.

- **What can be built on** (`canBuildOn` in `db/items.js`): a blocker that
  is in Review, was submitted by an agent (`work_repo` is set), belongs to
  the same project (its branch is in the same repository), has no
  unsatisfied step (`pipeline_unresolved` is 0) and is not archived.
- **`builds_on`**, computed on every read: for an item in Backlog or To Do,
  its open blockers that can be built on, if the setting is on; for any
  other item, the stored `stacked_on`. These ids are left out of
  `blockers_open`, so `nextItem`, the claim route and the supervisor take
  the item without knowing about any of this.
- **The claim** (`claimItem`) stores `builds_on` as `stacked_on` in the same
  UPDATE and says so in the activity log. From then on the list is what the
  item's branch holds of other items' work. `unstack` removes an id from
  every such list when that item becomes Done (in `moveItem`: its work is on
  the base branch then) or is deleted.
- **The harness** merges the branches of the items in `builds_on` into the
  item's branch and counts the item's own changes from there; see "What a
  ticket's branch is started from" under "Harness".
- **Approval in order** (`assertBaseApproved` in `server/stacking.js`): a
  move to Done by the human is refused with 409 while `stacked_on` is not
  empty, whatever the way of delivery. The branch contains the other items'
  commits, so merging it would deliver work nobody approved. The look at
  GitHub is not held to this: a pull request that was merged there is merged.
- **A base that is sent back** (`sendBackBuiltOn`): when an item leaves
  Review for any column but Done (the move route, and `sendBack` in
  `harness-delivery.js` for what happened on GitHub), every item that has it
  in `stacked_on` and is In Progress or in Review is moved to To Do by
  `BotTheBuilder`, with a comment, and `resume_step` at the first code step
  (for an In Progress item that had not reached it: at the step it was on).
  It keeps its `stacked_on`, is blocked until the base is in Review again,
  and is then claimed anew. The same is done for what was built on it, and
  so on. Archived items are left alone. A container that is at work on such
  an item finds its report refused with 409, as when the human takes a
  ticket away.
- A pull request for such an item is opened against the base branch, and its
  text names the items it is built on with their pull requests (`pullBody`).

What it costs: the steps from the code step on are run again for every item
above a rejected one. What it does not do: it never rebases, and it never
changes an item that is in Review except by moving it.

### Settings of one project

A project can override four things: `base_branch`, `read_files`, `aider_args`
and the pipeline (`GET` and `PATCH /api/projects/:name/settings`, stored in
`project_config`). Everything else is shared.

- `loadProjectSettings(db, project)` returns the four values, null where the
  project has none of its own. `saveProjectSettings` validates a PATCH with
  the same rules as the shared settings and pipeline, and stores nothing if
  any part is invalid.
- `configFor(project)` in the supervisor is the shared settings with the
  project's non-null values on top. It is used wherever a setting is applied
  to one ticket: the environment of the harness container (`launch`), the
  base branch of a merge (`deliver`) and of a diff (`changes`).
- `loadPipeline(db, project)` returns the project's own pipeline if it has
  one, else the shared one, else the default. The step route uses the
  pipeline of the item's project, so `pipeline_step` always counts in that
  project's steps. `GET /api/agent/pipeline?project=` gives an agent the same
  answer; `harness.py` asks with the project of the ticket it has taken.
  `GET /api/harness` lists the steps of the current project, for the step
  badges on the board.
- If a project's own pipeline is removed or shortened while a ticket is on a
  later step, the ticket is handed over for review at its next run, as with
  any shortened pipeline.

### Archiving

Archiving hides an item without deleting it. It is a flag on the item
(`archived_at`), independent of the workflow status: an archived item keeps
its column, claim, comments, docs checklist and activity log.

- `POST /api/items/:id/archive` sets `archived_at`; `POST
  /api/items/:id/unarchive` clears it and puts the item at the bottom of its
  column. Both are human-only, allowed in every column, take no body, log an
  activity entry, and are idempotent (repeating them changes and logs
  nothing).
- Hidden by default: `GET /api/items` omits archived items unless asked, and
  the board only requests them when its "Show" filter asks for archived
  tickets.
- Frozen while archived: `move` and `reorder` answer 409. The human can still
  read, edit, comment on and delete the item.
- Invisible to the agent's workflow: `next` and the agent list skip archived
  items, and `claim`, `comment` and `review` answer 409 with a message telling
  the agent to stop. The agent can still read the item by id and sees
  `archived_at`.
- Archiving an In Progress item keeps `claimed_by`, so unarchiving restores
  the item exactly as it was and the agent can resume.
- Ordering ignores archived items: positions are renumbered among the active
  items of a column only.

### Board filters

The search field in the toolbar and the filters in the popover under the
Filters button narrow down which tickets the board shows. They are a view
setting in the browser only: no API was added for them, nothing is stored,
and the agent is unaffected.

- One form (`#filters`, the popover) holds them all. The search field stands
  in the toolbar, outside that form's markup, and belongs to it by name
  (`form="filters"`), so `new FormData(filterForm)` reads every filter in one
  go and `filterForm.reset()` clears them all. Its typing does not bubble
  through the form, so `app.js` listens on the field itself as well.
- Filters in force are never silent: `filterTokens` (in `public/filters.js`,
  tested) words each one, `renderScope` shows them in a line under the
  toolbar with how many tickets are shown, and marks the Filters button.

- The board fetches the item list as before and filters it in the browser with
  `matchesFilters` from `public/filters.js`. That module has no DOM access, so
  the test suite imports and tests it directly.
- Filters, all combined with AND: text (every word must occur in the id as
  `#n`, title, description, acceptance criteria or claiming agent,
  case-insensitive), created from/to, updated from/to, priority up to, and
  archived state (active, archived, all).
- Date filters are whole days in the browser's time zone and include both end
  days: a ticket matches if its timestamp is at or after local midnight of the
  from day and before local midnight after the to day.
- The archived filter also selects what is fetched: `GET /api/items` for
  active, `?archived=true` for archived, `?archived=all` for both. Archived
  tickets are therefore not transferred unless asked for.
- Drag and drop on a filtered board: the drop slot among the visible cards is
  translated into a position in the whole column by `fullColumnIndex`, so the
  card lands directly beside the visible card it was dropped next to.
- The "next" badge is computed from all active To Do items, not the filtered
  ones, so it always matches what the agent will take.
- Filter state lives in memory. A page load starts with the defaults.

### The page

The board is one static page (`public/index.html`, `public/style.css`,
`public/app.js` and its DOM-free modules), with no framework and no build
step. Its look follows Apple's Human Interface Guidelines for macOS 26.

- **Layers.** What the human steers with floats on glass above the content:
  the panel at the left (`.sidebar`, fixed), the toolbar (`.toolbar`, fixed
  across the window), menus, popovers and sheets. Content is plain: columns,
  tickets, forms. The board scrolls under the panel, so its left padding
  comes from `--sidebar-space`, which follows `--sidebar-width`; `app.js`
  sets that one on the root element when the panel is resized or minimised.
  The inspector (`#panel`) is fixed at the right of the window, so the
  board and the end of the toolbar lie under it. Nothing under it moves when
  it comes and goes: a board that made room for it had every column and
  every toolbar item shift with each ticket opened, which the human found
  "too much moving around". The price is that the columns at the right are
  covered while a ticket is open. The toolbar never lies over a pane at the
  right: the inspector covers its end, and the toolbar of the pipeline
  editor ends at the settings of the chosen step, which are always there.
  The toolbar is a query container:
  which words its items drop, and when the search field goes, depends on the
  toolbar's own width (`@container toolbar`), not on the window's. What the
  harness is doing is cut short first.
- **Tokens.** Colours, surfaces, glass, shadows and the two fonts are custom
  properties on `:root`, each given for light and dark with `light-dark()`;
  `color-scheme: light dark` makes the system decide. `--accent` is the
  system's `AccentColor` where the browser knows that keyword (`@supports`),
  else Apple's blue. Tints are mixed from the tokens with `color-mix()`.
  `prefers-reduced-transparency` and `prefers-contrast` replace the glass by
  solid surfaces and strengthen lines; `prefers-reduced-motion` drops the
  animations.
- **No inline styles.** The Content-Security-Policy allows styles and scripts
  of this origin only. Positions that are computed (a menu at the pointer,
  the width of the panel) are set through the style object of an element,
  which the policy does not restrict; nothing writes a `style` attribute.
  Symbols are `<symbol>` elements at the top of `index.html`, drawn for this
  page, and used with `<use href="#i-name">`; `icon(name)` in `app.js` makes
  one. Apple's own symbols may not be used on a web page.
- **Menus and popovers.** One is open at a time (`floating` in `app.js`).
  `showFloating` measures it and asks `public/floating.js` where it goes:
  `placeAt` for a right-click, `placeUnder` for a toolbar button; both keep it
  inside the window and are tested. A press outside, Escape, a resize or the
  start of a drag closes it. A ticket's menu is built for that ticket when it
  is asked for (`showCardMenu`), with only what can be done with it.
- **Sheets and alerts.** Every sheet is a modal `<dialog>`. Questions that
  must be answered first go through `confirmAlert`, which resolves to true or
  false when `#alert-dialog` closes; `askText` does the same for one text.
  The page calls no `confirm()`, `prompt()` or `alert()` of the browser. For
  something that cannot be undone the alert focuses Cancel, so the Return key
  never deletes.
- **Forms across the layout.** A control that stands outside its form's
  markup names the form (`form="…"`): the title field and the Save button of
  the inspector (`item-form`), the search field (`filters`), and inside
  Settings the fields of the project's own settings (`project-settings-form`)
  and of a new API key (`variable-form`). The last two exist because two
  forms cannot be nested and the project's fields carry the same names as the
  shared ones. Settings is one form with a pane per subject; a field that
  fails the browser's validation on a pane that is not shown has that pane
  shown first (`invalid`, listened for in the capture phase), and the same
  goes for the tabs of the inspector.
- **Markdown.** Comments are shown as Markdown. `public/markdown.js` reads
  the text into blocks and spans (`parseMarkdown`, `parseInline`; tested),
  and `renderMarkdown` in `app.js` builds elements from that structure with
  `textContent`, so nothing in a comment is ever parsed as HTML. A link is
  only made for an `http` or `https` address and opens in a new tab with
  `rel="noopener noreferrer"`.
- **Unsaved text.** `panelUnsaved` compares the fields of the inspector with
  what was loaded (`open.loaded`), and counts a new ticket that was begun or
  a comment that was not sent. Every way out the human can take
  (`leavePanel`, `openItem` for another ticket, `openNewItem`,
  `switchProject`, `openPipeline`) asks through `mayLeaveTicket` first, and
  `beforeunload` covers closing the page. `closePanel` itself does not ask:
  it is also what runs after a ticket was deleted or archived.
- **The inspector's width** is a preference of the browser
  (`botthebuilder.inspector-width`), set on the root element as
  `--inspector-width` and kept within `INSPECTOR` in `public/sidebar.js`.
- **Keys.** `public/shortcuts.js` decides what a key press means
  (`shortcutFor`) from what `app.js` tells it about the page, and which
  ticket an arrow key leads to (`nextCard`); both are tested. The list under
  "?" is rendered from the same table (`SHORTCUTS`).
- **The live log.** While the sheet of the harness log is open on the live
  log, a timer in `app.js` asks for it again every `LOG_REFRESH_MS` (1.5
  seconds) through `showHarnessLog({ auto: true })`: `GET /api/harness` for
  what is running, then `GET /api/harness/logs?tail=500`. There is no
  stream; the log is short and the server is on this computer. A tick is
  skipped while the last request is still under way or the page is hidden,
  and the timer ends with the `close` event of the sheet. `showLogText`
  keeps the reader's place, and nothing is replaced while text in the log
  is selected.
- **How it is checked.** `scripts/ui-smoke.mjs` runs `app.js` on a simulated
  page (jsdom) against the real server and clicks and types through the panel
  at the left, the pipeline editor, the board, its menus and popovers, the
  inspector, the shortcuts and Settings. It does not see layout. For that,
  the page has been photographed in a headless Chromium on a copy of the
  server with made-up tickets and no network.

## Aider harness

BotTheBuilder can run the agent itself with Aider: a new container for every
pipeline step of a ticket, one ticket at a time unless the setting
`max_parallel` allows several side by side. Three parts cooperate.

```text
  botthebuilder (server.js)                harness-launcher (launcher.js)        botthebuilder-harness (harness.py + aider)
  supervisor: every 3 s      HTTP    holds /var/run/docker.sock    Docker  image HARNESS_IMAGE
  "To Do has tickets and   -------->  start / stop / status / logs ------> /repo = HARNESS_REPO
   there is room for it?"   control-  of the harness containers    API     network agent-net
           ^                  net                                                  |
           +-------------------- agent API, bearer token, http://botthebuilder:8000 -----+
```

### Supervisor (in `server.js`)

`createHarnessControl` asks the launcher for the harness state every 3 seconds
and decides whether to start a container, and for which ticket.

- One thing at a time (`inTurn`): a tick, `POST /api/harness/start`, `POST
  /api/harness/stop` and the look at GitHub after a pull request was opened
  all ask the launcher, record the runs that ended and start containers,
  and wait for the launcher or GitHub in between. They never run
  interleaved: each begins when the one before it is through, whether that
  one succeeded or not. Otherwise two of them would see the same ended run
  and settle it twice (a retry counted twice), and overwrite each other's
  picture of the containers. A tick that comes due while any of them is
  under way is left out and answers with the status as it is known, so slow
  answers from the launcher cannot pile ticks up.
- Slots: the launcher has a fixed number of harness containers it can run
  (`max_slots`, from `HARNESS_MAX_PARALLEL`), each in a numbered slot, and
  reports them under `slots`. A slot is free when its container is not
  running or starting and the run it did has been recorded.
- How many tickets at a time: the setting `max_parallel` (default 1, at most
  `max_slots`). It limits both the tickets under way (In Progress and claimed
  by the harness's agent name, not counting those that wait for an answer)
  and the containers running. Lowering it stops nothing.
- Auto-start condition: auto-start is on (setting `harness_auto_start`,
  default on), there is work, no container is held (see below), and there is
  room. The work (`queue`) is, in this order: the tickets the harness is in
  the middle of, then the most urgent To Do items of any project that are not
  archived, not blocked and have a folder to be worked on in, as many as
  `max_parallel` leaves room for. Tickets a container is at work on are left
  out. `assignments` pairs the front of that queue with free slots; a slot is
  not used again within 5 seconds of the last start in it.
- A container is started for one item: the launcher is given the item's
  project as the repository to mount and the slot, and the harness is told
  the item in `HARNESS_TICKET`. So tickets of different projects are worked
  on in turn, or side by side, each in its own folder.
- Which container is doing what is kept in `runs`: an unfinished run names
  its item and its slot. That survives a restart of the server.
- A harness container does one pipeline step and exits with code 0, so this
  same rule is what walks a ticket through the pipeline and then on to the
  next ticket: each tick that finds a container finished and work
  waiting starts the next one. Between two steps there is a pause of a few
  seconds (one tick).
- No-progress guard: every automatic start remembers, per ticket, what it
  was for (`workKey`: the ticket and its step, or the To Do ticket and its
  last change). If the container then ends cleanly, or cannot be started at all,
  and the work is still exactly the same, nothing is started again; the state
  becomes `needs_config` with the reason until the human presses Start. A run
  that achieves nothing can therefore happen once, not in a loop. This is
  what catches a To Do ticket whose container never claims it and a
  container that cannot be started; a ticket the harness already holds is put
  on hold instead (below).
- What a run's end means (`settle`, called by `recordRuns` for every run that
  ended): see "Failures, retries and notifications". In short, a failure of a
  ticket the harness holds puts that ticket on hold or schedules a retry, and
  its container is then no reason to hold anything (`acknowledged`).
- Watchdog (`watchdog`, each tick): the time limit of a step is kept by
  `harness.py` inside the container, which ends a call of the coding tool
  or a command that takes too long. If the script itself hangs, nothing in
  there ends it. So a run or a planning run whose container is still up
  after `WATCHDOG_LIMITS` (3) times `timeout_minutes` plus 10 minutes (a
  step can take several calls) is dealt with from outside: the item is put
  on hold (`hold_kind` `timeout`) with a comment and a notification, the
  container is stopped through the launcher, the run is recorded as
  `stopped` with its output, and its slot holds up nothing (`acknowledged`).
  A plan is failed with the reason. If the container had not taken its
  ticket yet, the ticket stays in To Do and the state becomes
  `needs_config` until Start, so that no second container is sent after
  the first. Only the container that hangs is stopped (the launcher's
  `POST /stop` takes a slot); what the others are working on goes on. The limit is the setting as it is now, not as
  it was when the run started.
- Hold of everything (`held`): while a harness container has `exited` with a
  non-zero code that was not settled on a ticket (a configuration problem,
  exit code 2; a manual stop; a failure before the ticket was claimed), or
  while the `breaker` says so, nothing is started automatically, in any slot;
  containers that are running finish their step. Only `POST
  /api/harness/start` goes on: it takes every such container as seen and
  starts what there is room for.
- Waiting (`pause`): the budget for 24 hours is used up, or a retry is not
  due yet (`cooling`). Nothing is started; the state is `waiting` with the
  reason, and it passes by itself.
- What the status says about "the" harness (`state`, `exit_code`, ...) is
  said about one container (`focus`): one that is running, else one that is
  starting, else one that holds, else the one that finished last. `workers`
  lists every ticket under way with its slot.
- Tickets without a folder (`runnable`): a ticket is worked on in its
  project's folder, so each tick asks the launcher which repositories there
  are (`checkFolders`). A To Do ticket whose project is not among them, or
  that has no project while nothing is pinned in `.env`, is left out of the
  queue and of `todo` and listed in the status under `no_folder` with the
  reason; the others go on, and it is taken by itself once its folder is
  there. A ticket the harness is in the middle of when its folder goes is
  put on hold (`holdStranded`, `hold_kind` `folder`), which frees its place
  under `max_parallel`. If the launcher refuses a start and the look at the
  folders right after shows that the ticket's folder has just gone, that
  refusal holds up nothing. Before this check, such a start was refused by
  the launcher, which stopped everything, and the same ticket was tried
  again after every Start. An empty list rules nothing out: then the
  projects folder itself is missing, and the launcher's refusal says so.
- Readiness: if tickets wait in To Do but none of them has a folder
  (`homeless`), or after the launcher refused a start for another reason,
  the state is `needs_config` with the reason and nothing is started.
  Saving settings or pressing Start clears a refusal.
- New projects: `POST /api/harness/repos {name}` validates the name, asks the
  launcher to create the repository and makes it the current project.
- Settings: `GET` and `PATCH /api/harness/config` read and change
  `harness_config`. Values of variables whose name contains KEY, TOKEN, SECRET
  or PASSWORD are never returned. A change applies from the next start.
- Local LLM server: if `llm_url` is set, `detectLlm` asks that server for its
  models, `GET /api/tags` (Ollama) and otherwise `GET /v1/models`
  (OpenAI-compatible: llama.cpp, LM Studio, vLLM). The result is reused for
  15 seconds and refreshed right before a start and whenever the settings are
  read or saved. The model is `llm_model`, or the first one reported.
  `llmEnv` turns it into Aider's environment, overriding `model`:
  `AIDER_MODEL=openai/<id>`, `OPENAI_API_BASE=<address>/v1` and a placeholder
  `OPENAI_API_KEY` (or a stored one), or `AIDER_MODEL=ollama_chat/<name>` and
  `OLLAMA_API_BASE=<address>`, plus `HARNESS_SERVER_SAMPLING=1` in both
  cases. An address on `localhost` is rewritten to
  `LOCALHOST_ALIAS` (`host.docker.internal` under Compose) for both the probe
  and the harness, since both run in containers.
- If that server does not answer, offers no model or lacks the chosen one,
  the state is `needs_config` with the reason and nothing is started. Unlike a
  launcher refusal this is re-checked on later ticks, so work resumes by
  itself when the server is back. A ticket is therefore never claimed, failed
  and held merely because the model was switched off.
- At each start the supervisor sends the launcher the agent token, the name
  of the item's project as the repository, and the settings as environment
  variables (`harnessEnv`:
  the stored variables plus `AIDER_MODEL`, `HARNESS_BASE_BRANCH`,
  `HARNESS_READ`, `HARNESS_AIDER_ARGS`, `HARNESS_TIMEOUT_MINUTES`, then the
  local LLM variables if one is configured, and `HARNESS_TICKET`).
- Without `LAUNCHER_URL` there is no supervisor; the status is
  `not_configured` and the actions answer 409.

### Launcher (`launcher.js`, service `harness-launcher`)

The only component with Docker access. It speaks the Docker Engine API over
the unix socket with `node:http` and offers a fixed set of internal routes:
`GET /status`, `GET /repos`, `POST /repos`, `POST /merge`, `POST /diff`,
`POST /push`, `POST /start`, `POST /stop`, `GET /logs`, `GET /healthz`.

- A fixed set of containers: it only ever addresses the harness containers
  of its slots, `botthebuilder-harness` (slot 0), `botthebuilder-harness-2`
  (slot 1) and so on, `HARNESS_MAX_PARALLEL` of them at most (default 8, never
  more than 16; `containerName`). Docker's unique names make "at most one per
  slot" a guarantee, and `start` is a no-op while the container of that slot
  is running or being started. A caller chooses the slot by number; one
  outside the range is refused. Every container carries the label
  `botthebuilder.ticket`, and a start for a ticket that another running
  container carries is refused, so one ticket is never worked on twice at
  once. `POST /stop` stops all of them, or with `{"slot": n}` only that
  one; `GET /logs?slot=n` reads one.
  `GET /status` answers with the first slot's state at the top level, as when
  there was only one, and every slot under `slots`.
- Download cache: with `cache: true` in a start request (the board's setting
  `dep_cache`), `harnessSpec` adds a second mount, the Docker volume
  `botthebuilder-cache-<repository name>` (`cacheVolume`; `pinned` for the
  repository of `HARNESS_REPO`) at `/cache`. Docker creates the volume on
  first use and gives it the owner of `/cache` in the image, which
  `Dockerfile.harness` creates for the harness's user. In the container,
  `use_cache` in `harness.py` sets `npm_config_cache`, `YARN_CACHE_FOLDER`,
  `npm_config_store_dir`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `GOMODCACHE` and
  `CARGO_HOME` to folders below it, for the coding tool and (through
  `command_env`) for the commands of test and screenshot steps. The harness
  learns of the cache from `HARNESS_CACHE_DIR=/cache`, which the launcher
  puts into the container's environment together with the volume; without
  it, or if the folder is not writable, nothing is set. A caller can only say yes or
  no; the volume's name follows from the repository, so one project's cache
  is never mounted for another.
- Fixed shape: `harnessSpec` builds the container from the launcher's own
  configuration: image `HARNESS_IMAGE`, one bind mount (the
  repository, at `/repo`), network `agent-net`, all capabilities dropped,
  `no-new-privileges`, not privileged, no restart policy, an init process so
  that stop is prompt.
- Limits: every harness container gets `PidsLimit` 4096 (`HARNESS_PIDS_LIMIT`),
  far above what a build needs and low enough to stop a fork bomb. Memory
  and processors are limited only if the host says so: `HARNESS_MEMORY`
  (`memoryLimit`: a size as `docker run --memory` takes it, at least 6m;
  sets `Memory`, and `MemorySwap` to the same value, so no swap comes on
  top) and `HARNESS_CPUS` (`cpuLimit`: a number of processors; sets
  `NanoCpus`). They are per container. Both are settings of the launcher
  only: not forwarded to the harness, and refused from a caller. A value
  that is not a limit refuses every start (HTTP 400, which the board shows
  as the reason nothing starts) and is printed in the launcher's log at
  startup; the launcher itself keeps running.
- What a caller may choose, and nothing more:
  - The repository, by name. The projects folder (`HARNESS_PROJECTS_DIR` on
    the host) is mounted read-only into the launcher at `/projects`.
    `listRepos` offers the entries directly inside it that are real
    directories (symbolic links and hidden entries are skipped) and contain a
    `.git` directory. `resolveRepo` accepts only a name from that list and
    builds the host path as the projects folder's host path plus that name.
    A path, a nested directory, `..` or a link can therefore never be
    mounted. The folder's host path is read once from the launcher's own
    container definition through the Docker API. With no name, a repository
    pinned with `HARNESS_REPO` in the launcher's configuration is used.
  - Environment variables for Aider and the harness script (`callerEnv`):
    names must be `AIDER_*`, `HARNESS_*` or end in `_API_KEY`, `_API_BASE`
    or `_API_VERSION`. `HARNESS_AIDER_CMD`, the image, the user, the network
    and the paths the script works in can only come from the launcher's own
    environment. Caller values override same-named values from `.env`.
  - A new repository, by name (`createRepo`, `POST /repos`). The name must
    match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and must not exist in the
    projects folder in any form. The launcher's own mount of that folder is
    read-only, and the new files should belong to the user the harness runs
    as, so the work is done by a one-off container, `botthebuilder-repo-init`
    (`repoInitSpec`): the launcher's own image (which contains git), the
    projects folder as its only mount, no network, read-only root filesystem,
    no capabilities, `HARNESS_USER` if set. It runs the fixed
    `CREATE_REPO_SCRIPT`: `mkdir` (which fails if the name exists, so nothing
    existing can be touched), `git init` on branch `main`, a `README.md` and
    one commit by "BotTheBuilder". The name reaches the script as an environment
    variable, never as script text. The launcher waits for the container,
    passes on its output if it failed, and removes it. One creation at a time.
  - One-off containers in general (`runHelper`; they create a repository,
    merge, read a diff, push): each kind has one fixed container name, so one
    of a kind runs at a time and a second request of that kind is refused
    ("busy") until the first is over. Different kinds do not wait for each
    other. Each kind has a time limit (`HELPER_TIMEOUT_MS`: one minute to
    create a repository, two to merge and to read a diff, ten to push). A
    container that is not done by then is removed with force, which kills
    it, and the request is refused with a message that says so; what it had
    printed is not passed on. So a helper that stalls, such as a push on a
    connection that went dead, ends by itself and blocks nothing after it.
    The push also gives up on its own when the connection carries less than
    1000 bytes a second for a minute (`http.lowSpeedLimit`,
    `http.lowSpeedTime`).
  - A request that breaks these rules is refused with HTTP 400 before Docker
    is contacted.
- Start sequence: remove the previous `botthebuilder-harness` (kept until then for its
  exit code and log), create, copy `harness.py` into it as a tar archive,
  start. If the image is missing it is pulled first. The start runs in the
  background; meanwhile the state is `starting`. Since every start removes
  the previous container, its log is available only until the next ticket
  starts.
- Environment handed to the harness: `AIDER_*`, `HARNESS_*`, `*_API_KEY`,
  `*_API_BASE`, `*_API_VERSION` and names listed in `HARNESS_FORWARD_ENV`
  from the launcher's environment (which Compose fills from `.env`), overlaid
  with the caller's settings, plus `BOTTHEBUILDER_URL`, `AGENT_NAME` and `AGENT_TOKEN`.
- Because the script is copied in at start, the harness always matches the
  running BotTheBuilder version; there is no separate harness image to rebuild.

### Long conversations and long diffs

Two bounds on what a prompt carries, both in `harness.py`, both applied in
`run_model_step` before the step's prompt is built. The settings
(`history_chars`, `diff_chars`, `diff_parts` in `harness_config`; validated
in `mergeHarnessConfig`: 0 or 4000 to 400000, 4000 to 400000, 0 to 40) reach the
harness as `HARNESS_HISTORY_CHARS`, `HARNESS_DIFF_CHARS` and
`HARNESS_DIFF_PARTS` (`harnessEnv`).

**Summary of the conversation** (`summarise_conversation`).

- What a prompt would carry of the conversation is measured by
  `conversation_size`: the summary there is, the comments by `human` and
  `github` it covers (each up to `KEPT_CHARS`, 2000), and the comments after
  it.
- If that exceeds `HARNESS_HISTORY_CHARS`, or the item has `digest_wanted`,
  the newest comments are set aside to stay as they are: as many as fit into
  half the limit, the newest one always; only the newest one when the human
  asked. The ones before them are summarised.
- `summary_batches` packs them into batches of at most the limit (a longer
  comment is cut into pieces), and for each batch the step's coding tool and
  model are asked with `summary_prompt`, which carries the summary so far, so
  the result is one rolling summary. Aider is run "bare" for this
  (`aider_command(..., bare=True)`: `--no-git --map-tokens 0`, no `--read`
  files, in an empty directory), since a summary needs no code and file names
  in it must not pull files into the chat.
- The result is handed in with `POST /api/agent/items/{id}/digest`
  (`summary`, `upto`: the id of the last comment covered), which stores it on
  the item and clears `digest_wanted` (`db.setDigest`; `upto` must be a
  comment of the item and may not lie before the summary there is; the item
  must be In Progress). It is cut to 20000 characters.
- `build_prompt` (via `conversation`) then writes the conversation as: the
  summary; "What human and github wrote in those comments, word for word";
  the comments after `upto` in full. Without a summary it is the full
  history as before.
- Nothing is lost on failure: if the tool is stopped, exits with an error or
  writes nothing, or the summary is no shorter than what it replaces, the log
  says so and the step gets the conversation as it is.
- The human's side: `POST /api/items/{id}/digest` sets `digest_wanted` (409
  for an archived or Done item, or one with fewer than two comments),
  `DELETE` removes summary and request (`db.requestDigest`,
  `db.clearDigest`). Comments are never changed or removed. The board's item
  list carries `digest` without its text; `public/digest.js` (`digestNote`)
  words what the Comments tab of the inspector says.

**A long diff in parts** (`branch_changes`, `split_diff`, `diff_index`,
`changes_section`).

- `branch_changes` takes the full diff of the branch against the base
  branch. Up to `HARNESS_DIFF_CHARS` it is used whole. Beyond that, and with
  `HARNESS_DIFF_PARTS` above 0, `split_diff` breaks it into parts of at most
  that size: whole files where they fit; `split_file` cuts a file that is too
  long between its hunks, and a hunk that is too long between lines. Every
  piece repeats the file's header lines, and a continued hunk gets a header
  `@@ -old +new @@ (the same hunk, continued)` with the line numbers at which
  it goes on, so each piece is a readable diff by itself and line numbers
  stay right.
- `index_part` reads one part: per file its path, lines added and removed and
  the range of new line numbers; definitions on added lines (`FUNCTIONS`,
  `VARIABLES`, `MODULE_VARIABLE`: regular expressions for JavaScript and
  TypeScript, Python, Go, Rust, classes and constants), definitions on
  removed lines, the enclosing function named in each hunk header, every
  identifier and every call (a name in front of a bracket that is not a
  keyword, `NOT_CALLS`) on added lines. `diff_index` relates the parts: for
  each, the names it uses that another part defines (`uses`, with the
  defining part, file, line number and line in `elsewhere`), the calls no
  part defines (`outside`) and the definitions it removes that no part puts
  back. `render_index` writes it as text, at most `INDEX_NAMES` (20) names
  per line and `INDEX_CHARS` (8000) in all.
- What a step is given (`changes_section`):
  - `analyse` with Aider and more than one part: one call per part
    (`build_prompt(..., reading=n, notes=...)`), each with the index (the
    part in front of the reader marked), the defining lines of what the part
    uses from others, the notes on the parts before and the part itself. It
    asks for notes instead of a result (no "Rules", no `STEP RESULT`). Notes
    are cut to `min(3000, HARNESS_DIFF_CHARS / parts)` characters, at least
    600. A last call with the index and all notes, and the usual rules,
    gives the step's result, to which a line is prefixed that says in how
    many parts the diff was read.
  - `analyse` with Claude Code or the agent command: one call, with the
    index file by file (`file_index`) and the `git diff` command.
  - `code`: the index file by file of what earlier steps changed, no diff.
    Aider adds files that a prompt names to the chat, so this also brings
    the changed files in.
  - Parts beyond `HARNESS_DIFF_PARTS` are indexed, marked as not read, and
    the step is told to say which files its result does not cover. With 0,
    the diff is cut off after `HARNESS_DIFF_CHARS` as it was before 1.36.
- Each call of Aider is a conversation of its own: `run_aider` removes the
  chat history file first, so `written_answer` reads this call's answer.
  Tokens add up over the calls of a run; Aider's "session" cost is per call
  and is added to what the calls before it cost (`SESSION`).

### Changes of a ticket

`GET /api/items/:id/changes` returns what the item's branch changes, for the
"Changes" section on the Work tab of the inspector.

- The supervisor's `changes` asks the launcher's `diffTicket` with the item's
  project as the repository, the item's id and `base_branch` from the
  settings, exactly as a merge is asked for; for an item that is built on
  other items' work also their ids (`built_on`: the item's `stacked_on`),
  and with `?since=review` the item's `reviewed_head` (`since`; 409 if there
  is none).
- The launcher runs the one-off container `botthebuilder-repo-diff` (`diffSpec`: like
  the merge container, but the repository is mounted read-only) with the
  fixed `DIFF_SCRIPT`. The branch is found by ticket number, as in a merge,
  and so are the branches of the items in `built_on`. The script prints
  `git diff --numstat` and the patch with `--no-ext-diff --no-textconv`, so
  nothing configured in the repository is run; hooks and the file-system
  monitor are off as in the merge (`NO_HOOKS`). The patch is cut off after
  400,000 bytes (`truncated`).
- **What the diff is against.** The item's own work is what its branch holds
  beyond what it was started from: the base branch and the branches it is
  built on. Of each of those the branch holds everything up to the commits
  the two share (`git merge-base --all`). `git merge-base --independent`
  leaves the ones that no other holds. If that is one commit, the diff is
  against it: for an item built on nothing, exactly `base...branch`. If
  there are several (two items it is built on; a base branch that moved on
  and was merged into the branch), the script merges them with
  `git merge-tree --write-tree` and `git commit-tree` and diffs against the
  result. The objects this makes go to a temporary object directory
  (`GIT_OBJECT_DIRECTORY`, with the repository's own as an alternate):
  nothing is written to the repository. If they do not merge cleanly the
  result says `base-conflict` in `notes` and the diff may show some of that
  work.
- **Since the last review.** With `since`, the diff is counted from that
  commit merged with the commit above ("what the branch held then, brought
  up to date with what it holds of the others now"), so that a base branch
  that was merged in between two rounds does not show as the item's change.
  If that merge has conflicts, the diff is taken from the commit as it
  stood and `notes` has `since-merged`; if the commit is not in the
  repository, everything is shown and `notes` has `since-unknown`. `since`
  in the answer says whether the diff is counted from it.
- `submitted_head` is set by `submitReview` from the `head` of the agent's
  review (the harness sends `git rev-parse HEAD` of the branch).
  `moveItem` copies it to `reviewed_head` when the item leaves Review and
  the move is somebody's verdict (`seen`): a move by the human, or changes
  requested on GitHub; not failed checks, and not a move by the board.
- No branch gives `found: false`, not an error. A refusal by the launcher is
  a 409, an unreachable launcher a 502, no launcher a 409.
- The board renders the patch line by line with `textContent`; the colour of a
  line comes from its first character only.

### Delivery

The harness leaves a ticket's work on the branch `botthebuilder/<id>-<title>`. Approving
the ticket delivers it.

- `POST /api/agent/items/:id/review` notes the item's project on the item as
  `work_repo` (which marks that agent work is waiting) and clears `merged_at`.
- `POST /api/items/:id/move` to Done first merges the item's branch, if
  `work_repo` is set, `merged_at` is not, a launcher is available and the
  setting `merge_on_done` (default on) is not switched off. The merge runs
  before the move: if it is refused the answer is 409 with the reason and the
  item stays where it is. `POST /api/items/:id/merge` does the same merge
  without moving the item (for items already in Done, or with the setting
  off). The repository is always that of the item's project.
- The launcher's `mergeTicket` takes a repository name (resolved like a
  start), a ticket number and an optional base branch. It runs the one-off
  container `botthebuilder-repo-merge` (`mergeSpec`: the launcher's own image, that one
  repository as the only mount, no network, read-only root, no capabilities)
  with the fixed `MERGE_SCRIPT`:
  - The branch is found by ticket number (`botthebuilder/<id>` or `botthebuilder/<id>-*`), so no
    branch name comes from the caller, and nothing but a ticket branch can be
    merged. No such branch means there is nothing to deliver. Two such
    branches are a refusal that names both (`FIND_BRANCH`, exit code 3; the
    diff and the push refuse in the same words): which one holds the work
    cannot be told, and the wrong one would be recorded as delivered.
  - The base branch is the one given (`base_branch` from the settings), else
    the branch checked out in the repository. A ticket's own branch
    (`botthebuilder/...`) is never taken that way: with one checked out and
    no base branch set, the base is `main` if that branch exists, else
    `master`, else the request is refused with a message that says to set
    the base branch in Settings. Otherwise checking a ticket's branch out to
    try it would make it the base: Done would "merge" it into itself, its
    changes would be empty, and new tickets would start from it. The rule is
    one snippet, `FIND_BASE`, in `MERGE_SCRIPT` and `DIFF_SCRIPT`;
    `PUSH_SCRIPT` and `prepare_clone` in `harness.py` apply the same rule in
    their own way, and say the same thing.
  - If the base branch is checked out, `git merge` runs in the working tree,
    so the files appear in the folder. Git refuses if that would overwrite
    uncommitted changes; on any failure the merge is aborted.
  - Otherwise the working tree is left alone: the base branch is fast-forwarded
    with `git update-ref`, or, if it has diverged, a merge commit is built
    with `git merge-tree --write-tree` and `git commit-tree`. A conflict is a
    refusal.
  - The script notes at its start which commits the base branch and the
    ticket's branch stand at, and works with those two. The base branch is
    moved with `git update-ref <ref> <new> <old>`, which git carries out only
    if the branch still stands at `<old>`. If a commit arrived on it
    meanwhile (the human committed, a pull was made), the merge is refused
    with exit code 5 and "The base branch ... was changed by something else
    while the merge was being made", instead of the branch being set to a
    commit that does not contain what arrived. Asking again merges.
  - A conflict has its own exit code, 6, and the last line names the
    conflicting files. `mergeTicket` marks the refusal (`conflict` on the
    `Refused` error and in the launcher's HTTP answer), and the server passes
    it on as `"conflict": true` next to `error` in its 409. The board uses it
    to offer sending the ticket back (`offerConflictFix` in `app.js`: a move
    to To Do with the message as the comment and `restart_step` set to the
    first code step). Every other refusal stays a plain message.
  - After a merge the ticket's branch is deleted (it is fully contained in the
    base branch); if it is the branch checked out, it stays. So it does if a
    harness delivered another commit to it while the merge was made: only a
    branch that still is what was merged is removed.
  - No hook of the repository is run, by the merge or by anything else in
    the script, and the file-system monitor its configuration can name is
    not started: the script begins by setting `core.hooksPath=/dev/null` and
    `core.fsmonitor=false` for all its git commands (`NO_HOOKS`, through
    `GIT_CONFIG_COUNT`, which wins over the repository's own configuration).
    A `post-merge` hook of your own therefore does not run for these merges
    either. See "Security model" for what that does and does not cover.
- On success `merged_at` is set and a comment by `BotTheBuilder` records what was
  merged where.

### Pipeline

A ticket is worked on in steps. The pipeline is an ordered list of 1 to 12
steps, each with a `name`, a `kind` and a `prompt`, and optionally a `tool`
and a `model` of its own (`validatePipeline`; `TOOLS` lists the tools). It is stored as JSON in
the setting `harness_pipeline`; while that is empty, `DEFAULT_PIPELINE` in
`server.js` applies (Plan, Check the plan against the codebase, Write the
code, Review the code, Fix the review findings, Quality assurance). The human
edits it with `GET` and `PUT /api/harness/pipeline`; the agent reads it with
`GET /api/agent/pipeline`.

- General instructions: a pipeline has `general_prompt` (text, at most 8000
  characters, `validateGeneralPrompt`; empty by default). `harness.py` puts it
  into the prompt of every `analyse` and `code` step as the section "General
  instructions", directly before "Your task in this step", which holds the
  step's own `prompt`. It is part of the pipeline object, so a project's own
  pipeline has its own, and replacing a pipeline replaces it too.
- Kinds: `analyse` (the model writes an answer; nothing is changed), `code`
  (the model changes the code), `test` (no model: the step's `command` is
  run; it has no `prompt`) and `screenshot` (no model: the app is started
  with the optional `command` and pictures of the pages in `url` are attached
  to the item; `url` holds 1 to 5 addresses on `localhost`). A `test` or
  `screenshot` step (`CHECK_KINDS`) is only accepted if a `code` step comes
  before it, since that is where it sends the ticket back to; the other kinds
  skip such steps when they send back.
- Position: `items.pipeline_step` is the index of the step the item is on. It
  is set by a claim (to 0, or to the item's `resume_step`: the human can pass
  `restart_step` with a move to To Do, typically a rejection, to have the next
  round begin at a later step; the claim route caps it at the last step of the
  pipeline as it is then, and the claim clears it, as does any other move),
  raised by one by each step that is done, lowered by
  one by a send-back, and cleared whenever the item leaves In Progress
  (review, any human move).
- Reporting a step: `POST /api/agent/items/:id/step {step, output, result}` runs
  `db.completeStep`, one conditional UPDATE (`WHERE status = 'In Progress' AND
  archived_at IS NULL AND COALESCE(pipeline_step, 0) = :step`) plus the
  comment `**Step n/m · name**` with the output. A step can thus be completed
  once and only in order; anything else is a 409. The item stays In Progress
  and claimed.
- Hand-over between steps is the ticket itself. A step is given the ticket
  text, the whole comment history (which contains the outputs of the earlier
  steps) and the ticket's branch. Nothing else survives from one step to the
  next, because each step runs in a new container.
- Send-backs: a step can report `result: "send_back"` instead of `done`. The
  step route then puts the item on the step `sendBackTarget` names (the step
  before it, skipping `test` steps; for a `test` step the nearest `code` step
  before it; `harness.py` has the same rule in `send_back_target`) and
  counts it in `items.pipeline_returns`, as long as that count is below the
  pipeline's `max_returns` (default 3, 0 to 20; 0 disables sending back). The
  comment heading says so ("... · sent back to step n (name), send-back k of
  max"), and the output below it is what the earlier step is told to fix.
  The earlier step then runs again and the item comes forward step by step,
  so two neighbouring steps can go back and forth until the later one is
  satisfied.
- Termination: every send-back raises `pipeline_returns`, which is only reset
  by a new claim, so one round of the pipeline has at most `max_returns`
  send-backs. When the limit is used up, a `send_back` is not carried out:
  the item moves forward instead, the heading reads "NOT SATISFIED, but the
  limit ... is used up: moving on", and `items.pipeline_unresolved` is set.
  The item therefore always reaches Review, where the flag is shown on the
  card and in the harness's summary. The first step cannot send back (409).
- A rejected ticket is claimed again, which starts at step 0 with both
  counters reset and the earlier comments still there.
- Changing the pipeline mid-ticket: the item continues at the same index in
  the new list; if the index is past the end, the harness submits the ticket
  for review.

#### Stages and exits (1.37)

The list of steps can have a shape other than a straight line. The rules are
in one place, `public/pipeline.js`, which `server.js` imports and the editor
uses. The harness does not have them a second time: the board sends what
follows from them with the pipeline (`shape` in `GET /api/agent/pipeline`,
from `pipelineShape`), and `harness_lib/pipeline.py` answers from that
(`stages_of`, `stage_exits`, `send_back_target`). A test holds the two
together, and checks that no rule is written a second time in Python.

- **Stages.** A step with `parallel: true` belongs to the stage of the step
  before it (`stagesOf`). Without that flag every step is a stage, which is
  the pipeline as it always was. Only steps that do not change the code may
  share a stage (`shapeProblems` refuses a `code` step in a stage of
  several, and `parallel` on the first step).
- **Exits.** The first step of a stage may carry `on_done` (the index of a
  step in a later stage, or `"end"`) and `on_send_back` (the index of a step
  in another stage). `stageExits` resolves them per stage to `done` (a stage
  number or `"end"`; default the next stage) and `back` (a stage number or
  -1; default `automaticBack`: a stage with a check or with several steps
  goes to the nearest `code` step before it, a single model step to the
  nearest earlier stage that has a model step). `validatePipeline` stores a
  target as the first step of its stage and drops one that is the default.
  A stage no exit leads to (`reachableStages`) is a warning in the editor,
  not an error.
- **Position.** `items.pipeline_step` is the index of the first step of the
  stage the item is on. `items.stage_done` (JSON, step index to `"done"` or
  `"send_back"`) says which steps of that stage have reported; it is `{}`
  for a stage of one and after every move. `startStep` puts a claim, and a
  `restart_step`, on the first step of a stage.
- **Reporting.** `POST /api/agent/items/:id/step` accepts any step of the
  item's stage that has not reported (409 otherwise) and runs
  `db.reportStep`, one transaction: the step's comment, and either the
  result noted in `stage_done` (answer `stage_waiting: true`) or, when it
  completes the stage, the move. If a step was not satisfied the item goes
  to `back`: a stage before this one is a send-back (counted, limited by
  `max_returns`, and past the limit the item takes `done` instead, marked
  unresolved); a later one is not (`moved_on: true`). A stage of one step
  says the move in the heading of its comment, as before. A stage of several
  gets one more comment by `BotTheBuilder` ("Steps 3 to 4 ran side by side ·
  ...") that names the steps that were not satisfied, so the step the item
  goes to is told once, with everything.
- **Questions.** A step of a stage of several may ask while the others go
  on: the question route takes `step`, the item waits (`question_at`), and
  `reportStep` still accepts reports from the other steps, but not one that
  would complete the stage.
- **The supervisor.** The unit of work is a ticket and a step. `queue` yields,
  for every ticket under way, each step of its stage that has neither
  reported nor a run under way (`stageSteps`), then the To Do tickets there
  is room for. `launch` passes `HARNESS_STEP` when the stage has several
  steps, `openRun` records one run per step, and `noteRunOutcome` and
  `noteRunUsage` are told the step. A ticket with a run of a stage it has
  left that is still ending is left alone until the run is recorded.
  Containers are limited by `max_parallel` as before, so with 1 the steps of
  a stage are done one after the other. A step that fails puts the ticket on
  hold; the others still report, and after Resume only the failed one runs.
- **The launcher** refuses a second container for a ticket unless each has
  its own step: `harnessSpec` labels a container `botthebuilder.step` from
  `HARNESS_STEP`, the status of a slot carries `step`, and `start` refuses
  the same ticket and step twice, and a container without a step beside one
  for the same ticket.
- **The harness** does the step named by `HARNESS_STEP` if it is waiting,
  else (not told) the first step of the stage that has not reported; told a
  step that is not waiting, it does nothing. `build_prompt` words the ways
  to finish by where they lead: "SEND BACK" for an earlier step, "NOT
  SATISFIED" for a later one (`step_verdict` takes both), and what follows
  "DONE" when that is not simply the next step (`after_done`).

#### The Pipeline editor

A section of the page (`#pipeline-view`) that takes the place of the board
(`body.editing-pipeline`), not a sheet. Its draft is a list of columns
(`toColumns`: one per stage, with ids for steps and columns so that targets
survive moving things about); `fromColumns` and `storedStep` turn it back
into the stored list. `renderPipelineFlow` draws blocks, gaps and columns;
`drawPipelineArrows` lays an SVG over them from where the columns actually
are (`arrows`, `arrowPath`); `renderPipelineInspector` shows the settings of
the chosen step, or those of the pipeline. Typing updates the draft and the
blocks but not the inspector, so the cursor stays; a choice from a list
redraws both. Drag and drop is the HTML one (`dragstart` on a block; `drop`
on a gap gives `moveStep(..., { at })`, on a column `{ column }`), and every
move is also a button or a list in the inspector. Nothing is sent before
"Save" (`savePipeline(draftSteps())`); `pipelineChanged` guards leaving,
switching project (`mayDropPipelineChanges` asks in an alert) and unloading
the page. The editor has a toolbar of its own, and both its panes scroll in
the room under it. `scripts/ui-smoke.mjs` clicks through it on a simulated
page against the real server.

### Harness (`harness.py`, inside the Aider image)

A Python script (standard library only, since Python is what every Aider
image has; Node.js is only in the image this project builds) that follows
`AGENT_API.md` and the pipeline. One container run:

1. Read the pipeline, clone `/repo` into a private working copy. The mounted
   repository's working tree and current branch are never touched.
2. Take one ticket. Started by BotTheBuilder, it is told which (`HARNESS_TICKET`):
   it continues that ticket if it holds it, claims it if it is in To Do, and
   otherwise does nothing. Run without that variable, it takes an In Progress
   ticket claimed by its own agent name if there is one, otherwise `GET
   /next` and claims it. If there is nothing to do, it exits with code 0.
3. Run the ticket's current step (`pipeline_step`), report it with `POST
   /items/:id/step`, and, if that was the last step, submit the ticket for
   review. Exit with code 0. It never runs a second step.

One step per container is what keeps steps and tickets from polluting each
other: the container's filesystem (working copy, Aider's chat and input
history, its repository-map cache, anything a command left in `/tmp`) and the
Aider process with its conversation are discarded with the container. The
launcher removes the finished container and creates a new one from the image
for the next step; no volume is attached, so nothing persists. What does carry
over, by design, is in git and on the board: the ticket's branch and its
comments.

Per step:

- Branch `botthebuilder/<id>-<slug of the title>`. The harness first looks
  for a branch the repository already has for the ticket, by its number
  (`ticket_branches`: `botthebuilder/<id>` or `botthebuilder/<id>-*`), and
  continues on it (an earlier step or an earlier, rejected round pushed it);
  the name is worked out from the title only when there is none. So the
  branch keeps the title the ticket had when its work began, and renaming a
  ticket under way does not start a second branch and leave the work behind
  on the first. Two branches for one ticket fail the step with a comment
  that names them. A new branch starts from the base branch (`HARNESS_BASE_BRANCH`, default the
  branch checked out in the repository at harness start; if that is a
  ticket's branch, `main`, else `master`, else a configuration problem: see
  "Delivery").
- The prompt holds the step's number, name and instructions, the ticket's
  title, description and acceptance criteria, the conversation on the ticket
  and what was changed for it so far. The last two are bounded; see "Long
  conversations and long diffs" below.
- The coding tool (`run_model_step`): the step's `tool`, else `HARNESS_TOOL`
  (the setting), else Aider. All three are run by `run_process`, which passes
  the output on to the log and applies the time limit and the runaway guard.
  The step's `model`, if any, replaces the model of the settings (`--model`;
  for Aider with `HARNESS_MODEL_PREFIX` in front, which `llmEnv` sets to the
  provider prefix of a local LLM server). The prompt is the same for all
  tools except for a section "How you work here" and the wording about files
  "in the chat", since Aider is handed files while the others find them
  (`build_prompt(..., tool)`).
  - `claude` (`claude_command`, `run_claude`): `HARNESS_CLAUDE_CMD` (default
    `claude`) with `--print --output-format stream-json --verbose`, the prompt
    on standard input, `--allowedTools Read,Glob,Grep` for an `analyse` step
    and `Read,Glob,Grep,Edit,Write,Bash` plus `--permission-mode acceptEdits`
    for a `code` step, `--model`, and `--add-dir` for attached images.
    `ClaudeStream` turns each JSON line into log text (the model's words,
    `[Tool] input`) and takes the answer from the final `result` object; a
    result with `is_error` fails the step with its `errors`. `CLAUDE_CONFIG_DIR`
    points into the work directory and
    `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set.
  - `custom` (`run_custom`): `HARNESS_AGENT_CMD`, with the prompt on standard
    input and in `HARNESS_PROMPT_FILE`, plus `HARNESS_STEP_KIND` and
    `HARNESS_STEP_MODEL`. The answer is the content of `HARNESS_ANSWER_FILE`
    if the command wrote it, else what it printed. Without the variable the
    run ends as a configuration problem (exit code 2).
  - Tools other than Aider do not commit: after a `code` step
    `commit_changes` commits what they left in the working copy.
  - A tool whose program is not in the image fails the step with a comment
    that names it.
- Aider runs once, non-interactively (`--message-file`, `--yes-always`), with
  streaming output (so the log shows progress), shell-command suggestions and
  URL fetching disabled, its own history files kept out of the repository,
  and the `HARNESS_READ` files as read-only context. An `analyse` step adds
  `--chat-mode ask`, in which Aider edits nothing.
- Verdict: when sending back is possible (not the first step, and
  `max_returns` above 0), the harness appends a fixed section to the prompt
  that asks the model to end with the line `STEP RESULT: DONE` or `STEP RESULT:
  SEND BACK`, naming the previous step and telling it to say above that line
  what must be done differently. `step_verdict` reads the model's answer
  from the chat history and takes the last line that starts with such a
  verdict; no verdict line counts as done, so a model that forgets the line
  cannot cause a loop. The harness only reports the verdict; whether the
  ticket really goes back is decided by the server's limit.
- A step that is being repeated finds, as the latest step comment, the
  heading "sent back to step n" with the reasons, and the prompt tells it to
  do exactly what that comment asks.
- Result of an `analyse` step: the model's answer, read from Aider's chat
  history file (`answers_in`). In that file the prompt is quoted with `####`
  and Aider's notes with `>`; an answer runs from the first other line to the
  `> Tokens:` note Aider writes after each reply, so headings and quotes
  inside the answer are preserved. A reasoning model's thinking, which Aider
  records inside a `thinking-content-...` tag, is removed. When an answer
  names files, Aider adds them and asks the model again, so there can be
  several answers: the last one is used, unless an earlier one is more than
  one and a half times as long (a real answer followed by a brief
  follow-up). No answer at all is a failure.
- A `screenshot` step (`run_screenshots`): the command, if any, is started
  with `sh -c` in the clone in its own process group, with the environment of
  a test step. The harness waits until the first address answers (any HTTP
  answer counts; `HARNESS_SHOT_WAIT_SECONDS`, default 90), then
  `take_pictures` opens each address in headless Chromium through Playwright
  (which the Aider image contains; imported only here, so `harness.py` stays
  standard library otherwise), at 1280 by 800, waits for the network to be
  idle (30 seconds at most) and saves a picture of the whole page, collecting
  console errors and script errors. `--no-sandbox` is passed: the container
  has no privileges for the browser's own sandbox, and is one itself. The app
  is killed, the pictures are uploaded with `POST
  /api/agent/items/:id/screenshots` (`fresh=1` on the first, so a repeated
  step replaces its pictures), and the step is reported as done with the list
  and the page errors. If the command ends, or nothing answers in time, the
  step reports `send_back` with what the app printed. A missing browser, an
  upload that fails, and exit codes 126 and 127 fail the run instead.
  `HARNESS_SCREENSHOT_CMD` (host only) replaces the browser with a command
  that is given an address and a file name. It runs in a process group of
  its own with a limit of two minutes a page, or what the step has left if
  that is less; one that does not finish in time, or cannot be started,
  fails the step with a comment that says so.
- Screenshots reach later steps like any attached image (`fetch_attachments`;
  the prompt says which pictures the harness took, and in which step).
- A `test` step (`run_command`): the command runs with `sh -c` in the clone,
  on the ticket's branch, in its own process group, with the step's time
  limit. Its environment is a short allow-list (`COMMAND_ENV`: `PATH`, `HOME`
  and a few more) plus `CI=1`; the agent token and provider keys are not
  passed on. That keeps them out of the way of the project's code; it is not a
  security boundary, since that code runs as the same user in the same
  container. Exit code 0 reports the step as done; any other code reports
  `send_back` with the last output, whatever the send-back limit (the server
  applies the limit); 126 and 127 (the program cannot be run) and a timeout
  are failures of the run instead (exit code 1, the ticket is put on hold), because
  repeating the code step cannot fix them.
- What a ticket's branch is started from (`STARTED_FROM` in
  `harness_lib/gitrepo.py`, set by `checkout_ticket_branch`): the base
  branch, and for a ticket that is built on work in Review (`builds_on` of
  the item) the branches of those tickets, found by ticket number. A ticket
  of that list without a branch is left out.
- Keeping the branch current (`merge_started_from`): before a `code` step
  runs the model, the harness merges into the ticket's branch whatever of
  these has commits the branch lacks: `origin/<base branch>`, then each
  branch it is built on. A clean merge is just recorded in the step's
  comment. With conflicts, the merge is committed with
  the conflict markers in place, the conflicted files are added to Aider's
  chat (`--file`) and the prompt gets a section "Merge conflicts to resolve
  first". Afterwards `unresolved_conflicts` looks for lines starting with
  `<<<<<<< ` or `>>>>>>> ` in those files; if any are left the step fails and
  nothing is pushed (the commit with the markers exists only in the
  container's clone). Otherwise the branch, which now contains the base
  branch, is pushed, so the merge at Done is clean. Every other kind of step
  leaves the base branch as the branch has it and pushes nothing; it only
  merges the branches the ticket is built on into its working copy, so that
  a plan or a test made before the first `code` step sees that work. A merge
  that conflicts there is given up (`git merge --abort`), the prompt says
  that this work is not in the working copy, and the next `code` step deals
  with it.
- What counts as the ticket's own (`own_base`, `own_diff`, `own_commits`):
  the diff a step is shown, the files and commits of the summary, the docs
  checklist and the count of commits behind "the first code step must leave
  work" are all taken against what the branch was started from, not against
  the base branch alone. For a ticket built on nothing that is
  `origin/<base>...HEAD`, as before. Otherwise `own_base` finds the commit
  to compare with by the rule of `DIFF_SCRIPT` (see "Changes of a ticket");
  the two are written twice, in Python and in shell, and must agree. The
  prompt of such a ticket has a section "Work this ticket is built on" that
  names the tickets and branches and says that their work is not to be
  redone or reported.
- The hand-over (`submit_for_review`) sends the commit the branch stands at
  as `head`, which the board keeps for "since the last review".
- Result of a `code` step: the commits Aider made, pushed into the mounted
  repository (a local push; nothing goes to a remote), reported as the list
  of commits and changed files. The first `code` step of the pipeline must
  leave work on the ticket's branch, otherwise it fails (unless it sends the ticket
  back, in which case what the model wrote is reported as the reason); later `code` steps may
  find nothing to do ("fix the review findings" after a clean review). "No
  commit" is treated as failure on purpose: Aider 0.86 exits with code 0 even
  when the model provider rejects the API key. What is counted is what the
  branch holds against the base branch (`git rev-list --count
  origin/<base>..HEAD`), not what this run added: a run that pushed its
  commits and then could not report the step (the board was away for longer
  than the harness waits) is done again, finds nothing more to do, and must
  not fail for it. The same holds for the first code step of a later round
  after a rejection, whose branch holds the earlier round's work: it may
  find nothing to do, and its result says how many commits the branch
  already holds.
- Runaway guard: while Aider runs, the harness reads its output line by line.
  If the last 200 substantial lines (20 characters or more) contain at most
  30 different ones, the model is repeating itself and Aider is stopped; so
  is a step whose output exceeds `HARNESS_MAX_OUTPUT_CHARS` (default
  600000). Both are step failures with that reason, minutes instead of the
  full time limit later.
- Sampling: when the model comes from a local LLM server
  (`HARNESS_SERVER_SAMPLING=1`, set by `llmEnv`), the harness writes an Aider
  model settings file with `use_temperature: false` for that model and
  passes it with `--model-settings-file`. Aider then sends no temperature
  and the server's own sampling settings apply.
- Failure (non-zero exit, timeout, runaway, no answer, no commit where one is
  required, failed push): the harness comments on the ticket with the step, the reason
  and Aider's last output, leaves the ticket In Progress at that step and
  exits with code 1. Starting again retries the same step; completed steps
  are kept.
- Every failure of a step leaves that comment (`failed_on_ticket`), not only
  the ones the harness has a message for. `run_step` catches whatever is
  raised between checking out the branch and reporting the step, except a
  configuration problem and an unreachable board. An error nobody foresaw (a
  fault of the harness itself, a file it cannot write, output of a tool in a
  form it does not know) is reported as such with its type and text, its
  traceback goes to the log of the run, and the run ends like any failed
  step, with exit code 1. The same holds when the board does not take the
  step's report (anything but 200 and 409) and when the hand-over for review
  fails. A planning run reports such an error as the plan's error.
- What git prints is decoded with `errors="replace"` (`git`): a diff shows
  the bytes of the files, which need not be UTF-8.
- After the last step: the summary says whether the ticket was sent back on
  the way and, if `pipeline_unresolved` is set, carries a warning that not
  every step was satisfied. It names the branch, its commits and changed
  files (against the base branch) and how to test. The docs checklist is
  derived from those changed files: paths under `docs/`, Markdown and similar,
  or OpenAPI files count as documentation; if there are none, `docs_updated`
  is false with that as the reason.
- `HARNESS_TIMEOUT_MINUTES` applies to each step, as one deadline for
  everything the step runs (`start_clock`, `time_left`). A step can call its
  coding tool many times (a summary of the conversation first, a long diff
  part by part, then the step itself): each call gets what is left of the
  limit, and a call for which nothing is left is not started. The command of
  a test step has the same deadline.
- Stopping (`run_process`, `run_command`): the tool or command is started in
  a session of its own, so it heads a process group, and stopping it kills
  the group (`kill_group`): the tool and what it started. The group is also
  killed when the tool ends by itself, so nothing it left running outlives
  its call. Its output is read by `read_output`, straight from the pipe with
  `select` and never waited on for longer than half a second: once the tool
  itself is gone, reading goes on for 3 seconds (`PIPE_GRACE_SECONDS`) and
  then stops, even if something the tool started (a server in the
  background, a process that moved to another session and escaped the kill)
  still holds the pipe open. A plain line-by-line read would wait for that
  process to end.

Exit codes: 0 the step was completed or there was nothing to do, 1 the step
failed, 2 configuration problem (no token or a wrong one, no pipeline,
`/repo` not a git repository, no base branch), 3 the step failed because the
model provider had trouble, or the board did not answer for
`HARNESS_BOARD_WAIT_SECONDS`, so it may work later.

## Workflow state machine

Columns in order: Backlog, To Do, In Progress, Review, Done.

```text
            human                 agent (claim)          agent (review)           human
  Backlog --------> To Do ------------------> In Progress -------------> Review --------> Done
          <--------   ^                                                    |
            human     |               human, comment required              |
                      +----------------------------------------------------+
```

| Actor | Allowed |
| --- | --- |
| Agent | To Do -> In Progress (claim), In Progress -> Review (submit). Nothing else. |
| Human | Every move between any two columns. Review -> To Do (rejection) requires a non-empty comment. |

`checkTransition(actor, from, to, { comment })` in `server.js` is the single
definition of these rules. A refused move answers 409 with a message that
names the problem. See `docs/CODEMAP.md` for where each rule is enforced.

Side effects of moves:

- Any move out of In Progress sets `claimed_by` to NULL. A table CHECK
  constraint guarantees `claimed_by` is only ever set while In Progress.
- The agent's review submission stores the docs checklist on the item and the
  summary as a comment by the agent that held the claim.
- A comment passed with a human move is stored as a comment by `human`.
- Agent moves place the item at the bottom of the target column. Human moves
  place it at the given `position`, or at the bottom.

Review payload rules (`reviewPayload`, 422 on failure): `summary` is a
non-empty string; `docs_updated` is a boolean; if it is `true`, `docs_files`
must be a non-empty array of path strings; if it is `false`,
`docs_skipped_reason` must be a non-empty string. `head`, if given, is the
full id of a commit (40 or 64 hexadecimal digits): where the item's branch
stands, kept as `submitted_head`.

Agents may read items in every column but may comment only on items in To Do,
In Progress or Review.

## Concurrency and claim logic

`node:sqlite` is synchronous and Node runs one request handler at a time, so a
handler's database work is never interleaved with another request. The claim
does not rely on that:

```sql
UPDATE items
   SET status = 'In Progress', claimed_by = ?, updated_at = ?, position = (...)
 WHERE id = ? AND status = 'To Do' AND claimed_by IS NULL AND archived_at IS NULL
```

The changed-row count decides: 1 means this caller holds the claim, 0 means
someone else was first (409). Submitting for review uses the same pattern with
`WHERE id = ? AND status = 'In Progress' AND archived_at IS NULL`. Both stay correct even if a second
process were to share the database file. Multi-statement changes run inside
`BEGIN IMMEDIATE` transactions, and `busy_timeout` is 5 seconds.

The handlers also check the current status first, only to produce a precise
error message.

A handler is only uninterrupted until its first `await`. Two places read an
item, wait for the launcher or for GitHub, and then move the item: the move
route on the way to Done (it merges first), and `syncPull`, which moves an
item in Review to Done when its pull request was merged and back to To Do
when changes were requested or its checks failed. Both pass the status they
saw to `db.moveItem` as `from`, which makes the move a conditional `UPDATE`
(`WHERE id = ? AND status = ?`) and answers `false` if the item has been
moved since. The route then answers 409 and says where the item is, unless it
is where it was to go anyway (the look at GitHub saw the merge first), which
counts as done. `syncPull` leaves the item where the human put it; what a
reviewer said is added as a comment by `github` for whoever works on it next.

The supervisor's own work (`tick`, Start, Stop) is kept from overlapping
with itself by `inTurn`: see "Supervisor".

## Security model

This is a single-user tool for a trusted machine. The protections are:

- **Binding.** Outside Docker the server binds to `127.0.0.1` by default. In
  Docker it binds to `0.0.0.0` inside the container, and Compose publishes the
  port on the host's loopback interface only. Nothing is reachable from the
  LAN in either setup.
- **Agent token.** `/api/agent/*` requires `Authorization: Bearer <token>`.
  The token is `AGENT_TOKEN`, or a 256-bit random value generated on first
  run and stored in the `settings` table. Comparison is constant-time. A
  stored token is printed in the startup log on every start, because the log
  is the documented place to find it and container logs do not survive
  `docker compose down`.
- **Agent names.** An agent says who it is (`agent` in a claim, and
  optionally in a comment, a question, a suggestion, a summary and a step
  report), and that name becomes the author of what it posts. `harness.py`
  hands comments by `human` and `github` to every later step as
  instructions, and `BotTheBuilder` is the board's own voice, so `agentName`
  in `server.js` accepts only letters `A-Z` and `a-z`, digits, dots,
  underscores and hyphens (no letter of another alphabet that merely looks
  the same) and refuses the names the server itself writes under, in any
  case: `human`, `github`, `botthebuilder` and the board's former name
  (`FORMER_AUTHOR` in `db.js`: the upgrade step of 1.21 renames what was
  written under it to `BotTheBuilder` at every start, so a comment signed
  with it would become the board's own). Code in an agent container can
  therefore not plant a comment under a trusted name.
- **Escaping.** Ticket text can come from an agent, so the UI inserts all text
  with `textContent` and never with `innerHTML`. Markdown is shown as plain
  text, not rendered. A Content-Security-Policy (`default-src 'self'`, no
  inline script) backs this up. `/docs` has its own policy that allows its
  inline script and style, and it only renders `openapi.json`.
- **Input limits.** JSON bodies up to 1 MB (a larger one is answered with 413
  and a message that names this limit, as an attachment and a screenshot
  that are too large are answered with theirs); titles up to 200 characters; text
  fields up to 100,000 characters; 1000 rows per CSV import.
- **Requests from other pages.** Only the board's own page may change
  anything through the human's side of the API. A middleware in `createApp`,
  in front of the board key, refuses every request to `/api` (other than
  `/api/agent/...`) whose method is not `GET`, `HEAD` or `OPTIONS` with 403
  when the browser says another page sent it: `Sec-Fetch-Site` is present
  and neither `same-origin` nor `none`, or `Origin` is present and its host
  and port differ from the request's `Host`. The cookie alone would not do:
  `SameSite` looks at the site, which ignores the port, so a page served
  from another port of the same computer (an app an agent built, previewed
  in the same browser) sends its requests with the cookie, and several
  routes that change something need no JSON body (merge, archive, resume,
  replay, harness start and stop, the upload of an attachment), so no
  preflight stands in the way either. The check does not depend on the board
  key and holds with `BOARD_KEY=off` too. A request with neither header is
  not a browser's (curl, a script, the tests) and is let through to the key
  check. Reading is not refused here: the server sends no CORS headers, so
  another page cannot read an answer. A reverse proxy in front of the board
  has to pass `Host` on unchanged.
- **Container.** Non-root user, read-only root filesystem, all capabilities
  dropped, `no-new-privileges`, no Docker socket, not privileged.

Aider harness:

- **Docker socket.** Access to the Docker socket is equivalent to root on the
  host. Only `harness-launcher` has it. That container publishes no port, sits
  on an internal network (`control-net`) shared only with `botthebuilder`, runs with
  a read-only filesystem and no capabilities, and exposes a fixed set of routes.
  Containers on `agent-net`, including the harness itself, cannot reach the
  launcher.
- **Reading a ticket's changes.** For a diff, a caller names a repository of
  the projects folder, a ticket by number, optionally a base branch, the
  numbers of the tickets it is built on (at most 50 positive integers; their
  branches are found by number, as the ticket's own is) and a commit to
  count from (40 or 64 hexadecimal digits, nothing else). None of these can
  be read by git as an option or a path. The helper has the repository
  read-only and no network, and what it has to create to compare with goes
  to its own temporary folder.
- **Pushing.** Delivery by pull request is the one case in which code
  leaves the machine, and only if the human switched it on and stored a
  token. The launcher pushes nothing but a ticket's own `botthebuilder/`
  branch, to nothing but the repository's own `origin`, and only if that is
  on the GitHub named in the launcher's configuration. A caller cannot name
  a remote, an address or a branch. The helper that pushes is the only
  helper with a network; it has the repository read-only and no other mount.
  The token is stored unencrypted in the database like the provider keys, is
  never returned by any route, and is not given to the harness container.
  Anyone who can reach the board's API can publish a ticket's branch to its
  repository that way, which is what the feature is.
- **The token and what is in the repository.** The repository the push
  reads is one a harness container could write to, hooks and configuration
  included, and code a model wrote runs there. The push helper is therefore
  built so that nothing in the repository is executed or obeyed while the
  token is in reach: no git command runs inside it, its hooks are never
  looked at, its configuration is read only for the one value
  `remote.origin.url` (as a file), and the credential helper answers for the
  expected GitHub address alone. What is protected: the token cannot be
  read by a planted hook, sent to an address a planted setting names, or
  handed to a host the push is redirected to. What is not: the content of
  the pushed branch is whatever the harness left on it, and the token is in
  the helper container's environment, where anyone with access to Docker on
  the machine can read it while the push runs.
- **The helpers without a network** (merge, diff, creating a repository)
  hold no secret and reach nothing but the one repository (the diff
  read-only). Hooks and the file-system monitor are switched off in the merge
  and the diff all the same, so that approving a ticket does not run a
  planted `post-merge`. Still obeyed there, because git has no single switch
  for them: clean/smudge filters and merge drivers that the repository's
  configuration defines, which the merge into a checked-out base branch can
  run. Such a program would run in the helper container, without network,
  without credentials, as the harness's user, with write access to that one
  repository only: nothing the code that planted it did not already have.
  The helper that creates a repository works in a folder that did not exist
  before, so there is nothing planted for it to meet.
- **The board key.** Every route under `/api` except `/api/agent/...` and
  `/api/unlock` is answered only with the board key (the middleware in
  `createApp`; `resolveBoardKey`): `BOARD_KEY`, else a 192-bit random value
  generated on first run and stored in `settings` (`board_key`), printed in
  the startup log on every start together with a link `/?key=...`. It is
  accepted in the header `X-Board-Key` or as a bearer token, and a browser
  shows it has been given the key with the cookie `btb_key` (set by `POST
  /api/unlock` and by the link; `HttpOnly`, `SameSite=Strict`, one year).
  The cookie does not hold the key but an HMAC-SHA-256 of a fixed label
  under the key, so that reading the cookie gives away no key that works in
  a header; a cookie that still holds the key itself, as earlier
  versions set it, is accepted and replaced by the new one in the same answer.
  All of them are compared in constant time. A key may contain any
  characters: a cookie is split at its first `=` only (`cookieValue`),
  a bearer token is everything after `Bearer `, and the link in the log
  carries the key percent-encoded (`unlockLink`). A
  request without it gets 401 with `locked: true`, which makes the board ask
  for the key. Static files, `/healthz`, `/docs` and `/openapi.json` need no
  key; they hold nothing secret. The key is never sent to the launcher or
  put into a harness container, so code running there, which can reach the
  server by its name on `agent-net` and through the host, cannot use the
  human routes: it cannot approve its own work, change settings, read the
  board's data or publish to GitHub. `BOARD_KEY=off` removes the lock, and
  with it this guarantee.
- **What the board can decide.** The harness settings are changed through
  the human routes. They are behind the board key, but the lock can be
  switched off, so the launcher keeps to the rule: whatever the board may
  set, a misbehaving agent may set. The
  launcher therefore limits callers to (a) a repository chosen by name among
  the git repositories directly inside the projects folder, (b) environment
  variables with allowed names, (c) creating a new, empty repository under a
  new name inside the projects folder and (d) merging the `botthebuilder/` branch of a
  given ticket number into the base branch of such a repository. The image, the command, the
  user, the network and the mount root are host-side configuration. The
  worst a fully compromised `botthebuilder` can do is start, stop and read the log
  of the harness, point it at another repository inside the projects folder,
  add new empty repositories there (never altering an existing folder), and
  change Aider's options and credentials. It cannot mount an arbitrary
  host path or run a different image.
- **Approval now changes code.** Moving a ticket to Done merges its branch
  into the base branch and, if that branch is checked out, into the working
  folder. The move is a human route, behind the board key. With the lock
  switched off (`BOARD_KEY=off`) the known limit below carries this weight:
  an agent that ignored its instructions and called the human API could
  approve its own ticket and thereby put its work on the base branch
  without review. The merge stays
  local (nothing is pushed), is refused when it would overwrite uncommitted
  changes, and can be switched off with `merge_on_done`; with it off, Done is
  only a label again and merging is a deliberate act.
- **The projects folder is the boundary.** Every git repository directly
  inside it can be given to the harness read-write. Keep it to the folder
  that holds the projects you want Aider to work on; do not point it at your
  home directory.
- **Probing the LLM address.** BotTheBuilder itself sends requests to the
  configured `llm_url`, and that address can be set through the human's
  routes (by anyone, if the lock is switched off). The probe is limited to two fixed `GET` paths
  (`/api/tags`, `/v1/models`), a 4-second timeout, and returns only model
  names (single-line strings, at most 100) or a short error, so it cannot be
  used to read arbitrary content from another service. The address must be
  plain `http` or `https` without credentials. Whoever can change it decides
  where Aider sends ticket text and code, which matters no more than their
  ability to change the provider settings already does.
- **Stored credentials.** API keys entered in the board are stored
  unencrypted in the SQLite database in the `botthebuilder-data` volume. The API lets
  anyone who can reach it replace or remove them, but never returns them.
  They are handed to the harness container as environment variables, where
  code running in that container can read them.
- **What the harness can use up.** A harness container may have at most
  4096 processes. Its memory and processors are limited only if
  `HARNESS_MEMORY` and `HARNESS_CPUS` are set in `.env`; without them, code
  running there can use as much of both as Docker itself has. Disk is not
  limited: the container writes to its own filesystem, to the repository
  and, if switched on, to the download cache.
- **What the harness can reach.** The `botthebuilder-harness` container has no Docker
  socket, no capabilities and no published ports. It has read-write access to
  the selected repository (it must push branches into it), the model
  credentials, the agent token, and outbound network access to call the model
  provider. It can reach BotTheBuilder's server like any container on
  `agent-net`, but has only the agent token, which opens the agent routes
  and not the human ones.
- **What leaves the machine.** Ticket text and repository content are sent to
  the model provider configured for Aider.
- **Unattended execution.** Aider is run with shell-command suggestions and
  URL fetching disabled. If you add `--test-cmd`, `--lint-cmd` or similar
  through `HARNESS_AIDER_ARGS`, those commands run inside the harness
  container against code the model wrote.
- **Repository write access.** Because `/repo` is writable, code running in
  the harness container could in principle alter the repository beyond adding
  branches, including its git hooks and its configuration. The harness
  script itself only clones from it and pushes ticket branches. BotTheBuilder's
  own helpers do not run such hooks (above), but nothing protects your own
  use of the folder: a hook planted in `.git/hooks` runs when you commit,
  merge or check out there yourself, with your rights. This is the price of
  letting an agent write to a repository you also work in; a model that is
  merely wrong does not do it, one that was talked into it by what it read
  could.

Known limits, accepted for a local tool:

- **One key, no users.** Whoever has the board key is the human. It is
  printed in the server's log and kept unencrypted in the database, so
  anyone who can read either (anyone with access to Docker on the machine)
  has it. That is the same trust as before, minus the agent's containers.
- **With `BOARD_KEY=off`** the human endpoints have no auth: anything that
  can reach port 8000 can use them, including a container on `agent-net`,
  and the usual DNS-rebinding caveat for unauthenticated localhost services
  applies (a page that is made to resolve to this server is, to the browser,
  the server's own page; the check of where a request comes from cannot
  tell, only the key does). The agent-side workflow rules are then a guarantee only for
  requests made through `/api/agent`.
- The token is static and shared by all agents; agent names are self-declared,
  so one agent can sign as another. It cannot sign as the human or the board:
  see "Agent names" above.

## Deployment and network model

`docker compose up -d` builds one image and runs two services from it:
`botthebuilder` (described first) and `harness-launcher`.

- Image: `node:26.13.1-slim`. `npm ci --omit=dev` runs before the source is
  copied, so the dependency layer is cached. `NODE_ENV=production`,
  `HOST=0.0.0.0`, `PORT=8000`, `DB_PATH=/data/data.db`. Runs as user `node`.
- Data: `/data` is a volume owned by `node`; Compose mounts the named volume
  `botthebuilder-data` there. The database (and its WAL files) is the only thing written
  to disk. The root filesystem is read-only, with a tmpfs at `/tmp`.
- Health: the image's HEALTHCHECK calls `GET /healthz` with `node` itself.
- Host access: `127.0.0.1:8000:8000`, loopback only.
- Agent access: the service joins the user-defined network `agent-net` (fixed
  name, no project prefix). Containers on it reach `http://botthebuilder:8000`
  through Docker's DNS. Other compose projects attach with `external: true`.
- Token: `AGENT_TOKEN` is read from `.env` by Compose. Empty means the app
  generates and stores one in the volume.
- Shutdown: the process handles SIGTERM and SIGINT, closes the HTTP server and
  the database, and exits, so `docker compose restart` is fast.

The `harness-launcher` service runs `node launcher.js` from the same image:

- Networks: `botthebuilder` is on `agent-net` and `control-net`; the launcher only
  on `control-net`, which is `internal` (no route outside) and has no fixed
  name. `botthebuilder` reaches it as `http://harness-launcher:8001`
  (`LAUNCHER_URL`).
- The image contains `git` (installed in the Dockerfile), which only the
  one-off `botthebuilder-repo-init` container uses.
- It mounts the projects folder read-only at `/projects`
  (`${HARNESS_PROJECTS_DIR:-..}`, by default the folder that contains the
  compose file's folder).
- It mounts `/var/run/docker.sock` and runs as uid 0 with all capabilities
  dropped, a read-only root filesystem and `no-new-privileges`. Uid 0 is what
  lets it open the root-owned socket on both Docker Desktop and Linux without
  knowing the host's docker group id.
- The harness image: the compose service `harness-image` exists only to
  build `botthebuilder-harness:local` from `Dockerfile.harness`; its container runs
  `true` and exits (no network, read-only, no capabilities). The Dockerfile
  takes the Aider image (`HARNESS_BASE_IMAGE`, default
  `paulgauthier/aider-full:v0.86.2`: a version and not `latest`, because
  `harness.py` reads Aider's chat history file and its "Tokens:" lines, and
  a rebuild must not change their form unnoticed; the same default stands in
  `Dockerfile.harness` and `docker-compose.yml`, and a test keeps them
  equal) and copies the `node` binary and npm from
  `node:26.13.1-slim` into it (both are Debian 12), then installs pytest at
  a fixed version with pip, as the image's unprivileged user, into the Python
  environment Aider and `python3` use. At that version pytest adds three
  packages and changes none of Aider's; the build ends with `aider --version`
  so that it fails if Aider no longer starts. pytest is the one thing the
  build downloads (from PyPI). The launcher is given `HARNESS_IMAGE=botthebuilder-harness:local`
  unless `.env` names another image, and uses that same name if it is given
  none at all (`readConfig`). If that local image is missing, the
  launcher does not try to pull it (it exists on no registry): the start fails
  with a message that says to build it.
- Its environment is `.env` (optional, and where `HARNESS_MEMORY` and
  `HARNESS_CPUS` come from) plus `HARNESS_REPO`, `HARNESS_IMAGE`,
  `HARNESS_NETWORK`, `BOTTHEBUILDER_URL`, `AGENT_NAME` and `PORT=8001`. The image's
  healthcheck works for it unchanged, because it calls `/healthz` on `PORT`.
- The `botthebuilder-harness` container is created through the Docker API, not by
  Compose. It joins `agent-net` and reaches BotTheBuilder at `http://botthebuilder:8000`.
  It is given the host name `host.docker.internal` for the Docker host, as is
  `botthebuilder`, so that both can reach an LLM server running on the host.
  `docker compose down` does not remove it; a running harness keeps
  `agent-net` in use until it is stopped or removed (`docker rm -f
  botthebuilder-harness`).
- The projects folder and `HARNESS_REPO` are paths on the Docker host. With
  Docker Desktop they must be inside a shared directory.

Without Docker, `npm start` runs the same process with the defaults from the
README.

## Design decisions

| Decision | Reason |
| --- | --- |
| `node:sqlite` instead of `better-sqlite3` | Built into Node 26 and available without a flag; no native module to compile in the image. |
| Express instead of `node:http` | Forty-nine routes, most with path parameters, JSON bodies and static files; hand-rolling that would be more code than the dependency saves. |
| Rules in `server.js`, atomic operations in `db.js` | The state machine is readable in one place, while each state change is still a single guarded UPDATE. |
| Separate agent endpoints per action (`claim`, `review`) instead of a general move | The agent cannot even express a forbidden move. |
| Rejection without a comment answers 409, not 422 | Whether a comment is needed depends on the item's current column, so it is a workflow conflict like any other refused move. |
| Docs checklist stored on the item | The card in Review shows the latest submission without reading comments. Earlier submissions remain visible in the activity log. |
| Stored token printed on every start | Otherwise it would be unrecoverable once the first-run log is gone. |
| CSV import as pasted text in a JSON body, parsed on the server | No upload handling or multipart parsing is needed, the endpoint is easy to call from scripts, and the parser is covered by the test suite. It is also a body that no HTML form of another page can send. |
| CSV import is all or nothing | A partial import would leave the human guessing which rows to paste again; fixing the reported lines and re-importing can never create duplicates. |
| A launcher sidecar holds the Docker socket, not BotTheBuilder | Starting containers needs the socket, and the socket is root on the host. BotTheBuilder has an unauthenticated API that agent containers can reach, so it must not hold it. The launcher offers only start, stop, status and log of one fixed container. |
| The repository is chosen by name from one projects folder | The board has no login and agents can reach it, so a free path field would let an agent have any host directory mounted read-write. A name checked against a directory listing inside the launcher cannot express a path, and skipping symbolic links closes the indirect route. |
| Image, command, user and mount root stay in `.env` | They define what the container is and reaches. Keeping them on the host preserves the reason the launcher exists. Model, keys and Aider options only matter inside the sandbox, so the board may set them. |
| API keys can be written but not read through the API | The human needs to enter them without editing files; nobody needs to read them back. Not returning them keeps a second copy out of browsers, logs and anything else that can call the API. |
| With a local LLM server, Aider does not set the temperature | Aider's default of temperature 0 is greedy decoding, under which a reasoning model looped for over 130,000 tokens in one review step. The person running the server has chosen sampling settings for that model; those should apply. |
| A model that repeats itself is stopped by the harness | No sampling setting rules out loops, and waiting for the time limit wastes up to an hour of compute per occurrence. Low diversity among recent output lines is a cheap, model-independent signal. |
| The local model is detected, not typed | The server knows what it is serving; asking it removes the two things people get wrong (the model id and the API dialect) and follows a model change without a settings change. |
| An unreachable local LLM makes tickets wait instead of fail | Starting a container that can only fail would put the ticket In Progress, hold the harness and require a manual Start. A model server that is simply off is the normal state on a personal machine. |
| BotTheBuilder probes the LLM, not the launcher or the harness | The launcher has no route to anything but Docker and botthebuilder, and the harness exists only while a ticket runs. The probe is confined to fixed paths and returns names only. |
| Done merges the ticket's branch | A ticket that is "done" while its files exist only on a branch nobody is looking at is not done from the human's point of view. Approval is the human's decision, so that is the moment the work may enter the base branch. |
| A failed merge blocks the move to Done | Done has to mean delivered. Refusing the move, with the reason, is clearer than a Done column that contains undelivered work. |
| The merge finds the branch by ticket number | The caller then supplies only a number; no branch name from outside reaches git, and nothing but a ticket branch can be merged. It also survives a ticket being renamed. |
| Merge in the working tree only when the base branch is checked out | That is when the human expects files to appear. Otherwise only the branch reference moves, built without a checkout, so whatever the human is doing in their folder is not disturbed. |
| New repositories are created by a one-off container, not by the launcher itself | The launcher keeps its read-only view of the projects folder, and the files get the same owner as everything the harness writes. On Linux the launcher (uid 0 without capabilities) could not write there anyway. |
| Creating a project makes it the current one | Someone who creates a project wants to add tickets to it; requiring a separate switch left the board on the old project with no visible reason. |
| A ticket carries its project, and the harness goes where the ticket says | One global "selected repository" meant every ticket was worked on wherever the board happened to point, and switching mid-ticket had to be forbidden. With the project on the ticket, the board's project is only a view: it can change freely while work continues elsewhere, and tickets of several projects queue up naturally. |
| Settings are sent with every start, not stored in the launcher | The launcher stays stateless, and a change takes effect at the next ticket without restarting anything. |
| Harness containers have fixed names, one per slot | "At most one per slot, and at most `HARNESS_MAX_PARALLEL` in all" then rests on Docker's unique names, not on bookkeeping that could drift. With the default setting there is one harness and one ticket at a time, as before. |
| Coding tools are a fixed list chosen by name; the commands behind them are host settings | Letting the board (which has no login) name a command would let any caller run anything in the harness container with the model's credentials. So a caller picks `aider`, `claude` or `custom`, and what `custom` runs, like `HARNESS_AIDER_CMD` and `HARNESS_CLAUDE_CMD`, comes from `.env` only (`HOST_ONLY` in `launcher.js`). |
| Claude Code runs with a list of allowed tools, not with permissions switched off | `--dangerously-skip-permissions` would also allow web access, sub-agents and whatever tools are added later. Naming the tools keeps a report step read-only and a code step to files and the shell, which is what a step needs. In print mode a tool that is not allowed is refused and the run goes on. |
| Claude Code is not in the harness image unless asked for | It is a second large download, tied to one provider, and useless with a local model. `HARNESS_CLAUDE_CODE` in `.env` adds it at build time. |
| A step's tool and model are part of the pipeline, not of the ticket | Which model plans and which one reviews is a decision about the process. It is made once, where the steps are defined, and a project can decide differently through its own pipeline. |
| Budgets are enforced between runs, never inside one | What a run costs is only known when the coding tool reports it. Cutting a run off half-way would throw away what was already paid for; the time limit per step bounds a single run. So a budget can be overshot by one step, and the documentation says so. |
| A ticket over budget is put on hold, not failed or stopped | Other tickets have nothing to do with it and go on. The ticket keeps its step, its branch and its comments, and one press of Resume continues it with the same allowance again. |
| The budget of a ticket is per round | A rejection is the human asking for more work, with new guidance. Counting the earlier round against it would put the ticket on hold after its first step. |
| "Per day" means any 24 hours | It needs no time zone and has no midnight at which a paused queue suddenly starts. |
| An agent proposes tickets; only the human creates them | Breaking a goal down is work a model does well and a human does slowly, but what gets built is the human's decision. So the proposal is stored on the plan, shown for review, and turned into Backlog items only by an explicit accept. "Only the human creates items" still holds, and the items start in Backlog like any other. |
| A plan is written by a harness container, like a step | Proposing tickets that fit means reading the repository, which only the harness can. Reusing the container, the coding tool and the launcher's rules means there is no second way for a model to get at a project. |
| The proposed order becomes `blocked_by` | The agent takes tickets by priority, not in the order a human reads them, and with several at a time it would start two that build on each other. The dependency the planner names is exactly what `blocked_by` exists for. |
| Readiness is a rule without a model, and enforcing it is optional | "Is there a description and something to check against" is cheap, predictable and right often enough to be a badge. Whether a ticket is truly clear is what the plan step and its questions are for. Refusing thin tickets outright would annoy on small, obvious jobs, so that is a setting. |
| Pull requests are opened by the board, and pushed by the launcher | Pushing needs the repository, which only the launcher's containers get; talking to the GitHub API needs neither Docker nor the repository. Splitting it this way keeps the token out of the harness container and the launcher out of the API. |
| The push goes to the repository's own `origin`, and only on GitHub | "Push the ticket's branch to where this repository comes from" needs no input from a caller, so there is nothing a caller could redirect. Restricting it to the GitHub of the host's configuration keeps a repository with some other remote from being pushed anywhere with a GitHub token. |
| GitHub is polled, not listened to | Webhooks would need the board to be reachable from the internet, which it deliberately is not. A request a minute for each open pull request is far inside the API's limits. |
| A review or a failed check on GitHub rejects as the actor `github` | It is not the human at the board, and saying "human" in the activity log would be untrue. The harness treats comments by `github` like the human's rejection comments. |
| Failing checks only send a ticket back if asked to, and once per commit | A flaky check would otherwise bounce a ticket for ever. The human decides whether checks are a gate for the agent, and an agent that changes nothing is not sent round again. |
| Screenshots are a step without a model, and attachments | What a change looks like is evidence, like a test result: it should not depend on a model's willingness to look. As attachments the pictures are where the human reviews, and the existing path for images shows them to later steps. |
| Only pages on `localhost` can be photographed | The step is for the app the ticket changes, running in the container. An address elsewhere would turn the harness into something that fetches arbitrary pages with a browser. |
| The agent can attach screenshots and nothing else | Attachments were the human's alone. The exception is narrow on purpose: images only, only while the item is In Progress, a small number, marked as the harness's. |
| Lessons are sentences the human keeps, not something a model distils by itself | What the next hundred prompts contain should be decided by the person who rejects the work. An agent may propose, since it knows what it had to correct, but a proposal has no effect until it is kept, and a discarded one stays discarded. |
| Lessons go into the prompt whole, and are limited | Retrieval would need embeddings and guesswork about relevance. Thirty sentences cost little and are always there; the limit keeps them from crowding out the ticket. Longer rules belong in the project's conventions file. |
| A replay is an ordinary item with its own branch | Comparing two approaches needs nothing new if the second attempt is simply another ticket: the board, the pipeline, the runs and the diff all work as they are. Only the link (`replay_of`) and the override (`run_model`, `run_tool`) are added. |
| Notes on lines travel inside the rejection comment | The comment history is already how a rejection reaches every later step, with any agent. Putting file, line and the quoted line into that text gives the agent the precision of an inline review without a second channel to implement, and the human can read back exactly what was sent. |
| Notes are drafts until the rejection | A reviewer reads the whole change before deciding. Sending each note as it is written would start the agent on half a review. |
| The human's side is locked with one key, in a cookie | The agent's containers can reach the server, by its name on their network and through the host, and no property of a request tells them from the human's browser. Only a secret they are not given does. One key, shown in the log and remembered by the browser, keeps "no users, no login" in every way that matters to one person at one machine: there is nothing to create or to type more than once. |
| Static files are served without the key | The page has to load before it can ask for the key, and holds nothing that is not in the repository. Everything that is data or an action is under `/api`. |
| The download cache is the one thing that outlives a container, it is per project, and it is off unless asked for | Fresh containers are what keeps steps and tickets from influencing each other, and a shared folder is a hole in that: code a ticket runs can write to it. Limiting it to what package managers cache (which they verify against lock files, npm strictly, pip less so), to one project, and to people who chose it keeps the hole small and known. The gain is real: without it every test step downloads every dependency again. |
| Several tickets at a time is a setting, and it starts at 1 | Working side by side multiplies what is asked of the model at any moment: a local server may not manage it, and a hosted one bills for it. Sequential work is also easier to follow. So the human opts in, to a number they choose. The ceiling is set on the host, because it bounds what the launcher will do for any caller. |
| Parallel tickets need no locking of the repository | Each container works in its own clone and pushes only its ticket's branch into the mounted repository; git serialises the pushes (the harness retries one that finds the repository locked for a moment). The base branch changes only when the human approves a ticket. What two tickets do to the same lines shows up as a merge conflict then, which the existing hand-back deals with; work that builds on other work is ordered with `blocked_by`. |
| A failed step puts its ticket on hold; it does not stop the harness | A ticket that cannot be done should not keep the others from being done, which matters most when nobody is watching. It is still never retried without the human: the hold lasts until Resume. |
| Three failed runs in a row stop everything | A failure may also mean something is wrong for all tickets (a rejected key, a model that is gone). Then every ticket in To Do would be claimed, fail once and be set aside. A row of failures across tickets is the sign of that, and the point at which to stop spending and ask the human. |
| Provider trouble is waited out, for all tickets at once | A rate limit or an overloaded service is not the ticket's fault and usually passes, so trying again later is right, with growing waits and a limit. Starting another ticket meanwhile would run into the same wall and burn its own tries. |
| The harness reports the kind of failure as an exit code | The exit code is the one thing the supervisor learns from a container that has ended, without parsing logs. Three kinds are enough: the ticket, the setup, and "may pass". |
| Notifications are a POST to an address the human enters | It is the one mechanism every notification service understands, needs no account or dependency here, and keeps the choice of service out of the tool. The address is treated like a key. Nothing is sent unless the human set it up, and what is sent names tickets, never code. |
| Projects are folders, not rows | The folders already exist and are what the human thinks in. A project table would have to be kept in step with the disk; listing the folders, plus the names tickets carry, cannot drift. |
| The harness is told which ticket to take | The container is started in one project's folder, so it must take a ticket of that project. Naming the ticket removes the gap between the supervisor choosing the folder and the harness choosing the work. |
| A test step runs its command in the harness container, not in an image of its own | A container per toolchain would mean the launcher starting images and commands chosen by a caller, which is exactly what it refuses to do. The cost: the tools have to be in the harness image (`HARNESS_IMAGE`); the default image has Python with pytest and Node.js with npm, and anything else has to be added to it. A human-chosen command in that container is not new either: `aider_args` already allows `--test-cmd`. |
| A failing command sends the ticket to the nearest code step | Only a code step can make it pass. Sending it one step back, as the other kinds do, would land on a report step or another command and loop without changing anything. |
| Attachments are stored in the database, uploaded as the raw request body | One file to back up and no directory to keep in step with the items. A raw body needs no multipart parser, so no new dependency. The price is that a file is held in memory while it is stored or sent, which a size limit keeps bounded. |
| An attachment's type is taken from its content | The human API has no login, and file names and Content-Type headers are whatever the sender says. Storing only what is recognisably one of seven image and video formats, and serving it as exactly that, means an upload can never run in the board's origin. |
| Images are given to Aider read-only, from outside the working copy | Read-only files are what Aider sends to a vision model without ever committing them, and a place outside the clone cannot be swept up by a `git add`. |
| The agent proposes tickets but cannot create them | The human decides what gets done; that is the first rule of this board. A list the human accepts from keeps that rule and still captures what the agent noticed, which would otherwise be lost in a comment. Decided suggestions are kept so that a discarded idea does not come back with every step. |
| Conflicts are resolved by merging the base branch into the ticket's branch, in a code step | The alternative, resolving at delivery time in the user's repository, would mean a model editing the working tree of the mounted repository. This way everything happens in the container's clone, the result goes through the remaining pipeline steps and the human's review, and delivery stays a merge that cannot conflict. |
| The human chooses where a rejected ticket starts again | Only the human knows whether the plan or just the code was wrong. Restarting at the first step every time repeats model runs whose results were fine; a fixed "restart at the code step" would be wrong when the plan was the problem. |
| A question parks one ticket, not the harness | The human may answer in a minute or tomorrow. Holding the harness for that would stop all work, so the ticket is set aside and the next one is taken; the price is that the harness's agent can hold more than one In Progress ticket at a time. |
| Any comment by the human answers a pending question | A separate "answer" action would be one more thing to learn, and a human commenting on a ticket that waits for them is answering it in every case that matters. |
| A dependency is released by Done, not by Review | The point of a dependency is that the later ticket's branch starts from code that contains the earlier work, and that is only so once it is merged, which happens on Done. |
| Starting on work in Review is a setting, and it merges that work in instead of waiting | With dependencies released only by Done, a chain of tickets moves one ticket per review, which defeats leaving the harness alone. The earlier work exists, on a branch: merging that branch gives the later ticket the same starting point as waiting would. It is off by default because it spends model runs on work that may be rejected. |
| A ticket built on unapproved work cannot be approved before it | Its branch contains that work. Merging it would put changes on the base branch that the human has not approved, which is the one thing the board exists to prevent. |
| Rejecting a ticket sends back what was built on it | Work built on something that is about to change may no longer fit, and the human would otherwise review it twice or approve it stale. Moving it back to wait costs the steps from the code step on, once, and needs no rebase: the changed branch is merged in like a base branch that moved on. |
| Work with an unsatisfied step is not built on | Such a ticket reaches Review marked as suspect. Putting further tickets on top of it would multiply what has to be redone. |
| A ticket's own changes are counted from what it was started from | The branch of a ticket built on other work holds that work too. A diff against the base branch alone would show the human, and the reviewing model, changes that belong to another ticket. |
| What a ticket was started from is worked out from the branches, not stored | The commits a branch shares with the base branch and with the branches it is built on say exactly what it took in from each, also after later merges. A stored starting point would have to be kept in step with every merge. |
| "Since the last review" counts from a commit the agent reports | The board has no repository. The harness knows where the branch stands when it hands the ticket over; the launcher only ever uses the value as a commit id in a read-only helper. |
| The diff since the last review leaves out what was merged in | Between two rounds the base branch often moves on and is merged into the ticket's branch. Showing that as the ticket's change would bury the few lines the human asked for. |
| Only four settings can differ per project | Base branch, context files, Aider arguments and the pipeline are properties of a codebase. Model, keys and time limit are properties of the machine and the user. Keeping the second group shared means there is one place to change a key or a model. |
| General instructions are a field of the pipeline, placed before each step's own | Role, style and ground rules were being repeated in every step's instructions, or forgotten in some. One field that every step gets, in front of what is specific to the step, keeps them in one place; putting it first lets the step's instructions refine or narrow it. |
| The assignee is a field of its own, next to `claimed_by` | `claimed_by` has to disappear when the agent lets go, or a stale claim would lock the item; that is exactly when the human wants to know who did the work. Deriving the assignee from the activity log on every read would work for one item but not for a board of cards. So it is stored, set by the claim, and cleared only where the item really is nobody's. |
| A pipeline of steps, each in its own container | Planning, checking, coding, reviewing, fixing and QA are different jobs. Separate runs give each a focused prompt and a clean context, and a reviewer that has not seen the author's reasoning. One container per step extends the "nothing carries over" guarantee from tickets to steps. |
| Steps hand over through ticket comments | The human can read exactly what each step was given and produced, it survives restarts, and it needs no extra storage or files in the repository. |
| Two step kinds, report and code | Aider's ask mode cannot change files and its code mode commits, so the kind is enforced by the tool, not by hoping the model obeys "do not write code". |
| A step sends the ticket back exactly one step | The step before is the one whose output the unsatisfied step consumed, so it is the one that can put things right; a problem that lies further back travels back one step at a time, each step judging for itself. One rule instead of a routing table per step. |
| Send-backs are limited, and past the limit the ticket moves on marked unresolved | A loop driven by a model's judgement must end. Stopping the harness at the limit would block every other ticket until a human came by; moving on delivers the ticket to Review, where rejecting with guidance is the natural next move, and the "not all steps satisfied" mark keeps it from being mistaken for finished work. |
| The verdict is a fixed last line appended by the harness, and no verdict means done | The human's step instructions stay about the job, any custom pipeline gets loops without extra wording, and a model that ignores the convention degrades to the plain linear pipeline instead of looping. |
| The server, not the harness, decides whether a send-back happens | The count and the limit live with the item; each container is new and could not keep them. One conditional UPDATE moves the step and counts the send-back together. |
| Step progress is stored on the item and advanced by a conditional UPDATE | Each container is new and knows nothing, so the position must live on the server; the conditional update makes "once and in order" a property of the database. |
| A run that changes nothing is not repeated | With steps, a clean exit is the normal signal to start the next container. If it could not be told apart from "did nothing", a bug or a moved ticket would become an endless loop of model runs. |
| One step per harness container | Each step starts from a new container: no files, caches or model conversation from an earlier ticket can influence it, and that follows from the container being new, not from cleanup code that could miss something. The cost is a few seconds of start-up per ticket and that the log covers one ticket. No idle container holds credentials while there is nothing to do. |
| A failed step is not tried again until the human says so | Retrying a ticket that cannot be completed would spend model credits in a loop. One attempt, then a comment and a hold. The exception is a failure that is recognisably the provider's, and that has a limit too. |
| "Aider made no commit" counts as failure | Aider exits with code 0 on provider errors such as a rejected API key. Submitting empty work for review would silently push every ticket to Review. |
| The harness works in a clone and delivers branches | The human's working tree and current branch are never touched while they keep working; review is `git checkout` of a branch. Pushing to the checked-out branch is refused by git, which protects it as well. |
| The harness script is Python and is copied into the container at start | Every Aider image ships Python, whichever one `HARNESS_IMAGE` names. Copying the script means it always matches the server, even with an image that was built long ago. |
| The harness image is built locally: the Aider image plus Node.js | A test step is only worth having if it can run the project's tests, and many projects here are JavaScript. Copying the official Node.js binary into the Aider image adds one toolchain without maintaining an Aider installation of our own, and uses only images that are already needed. |
| Docs checklist derived from the diff | The harness cannot trust a model's claim about what it documented; the list of changed doc files is a fact. |
| Polling instead of websockets | Simple, and a few seconds of delay is fine for this use. The board only re-renders when the response changed. |
| Markdown shown as plain text | Rendering it safely needs a sanitising renderer; plain text with `textContent` is safe by construction. |
| `position` renumbered per column on every human move | Columns are small; dense positions keep ordering simple and predictable. |
| Fixed network name `agent-net` | Agent containers and other compose projects can attach by a stable name. |
| Archive is a timestamp flag, not a sixth column | The item keeps its real status, so unarchiving restores it exactly, and the five-column state machine is untouched. |
| Archived items are frozen and hidden from the agent | An archive that the agent could still claim from or submit into would not be an archive. Refusing the agent's requests with 409 also gives it a clear signal to stop. |
| Board filters run in the browser, not in the API | The board already holds every ticket it shows, so filtering locally is instant and adds no API surface. The logic sits in a DOM-free module so it is still covered by tests. |
| Filters are not remembered | The requirement is that archived tickets are hidden by default; every page load starts unfiltered with archived tickets hidden, so a forgotten filter can never hide work for long. |
| No migration framework, one `migrate` function | Out of scope as a framework, but existing databases must survive upgrades. `migrate` holds a few idempotent steps that check the real schema, and a test upgrades a database in the old layout. |
