# Conventions

Read this before changing anything in this repository. It is written to be
loaded as read-only context by a coding agent on every run.

## What this project is

A small, local-only Kanban board between a human programmer and an AI coding
agent. Keep it small. Tickets are grouped by project (a repository folder),
and the board shows one project at a time; beyond that, out of scope: users
and login, labels,
sprints, websockets, migration frameworks,
TypeScript, front-end frameworks, build steps, CDN assets.

## Documentation rules

Documentation is part of every change. A ticket with stale docs has failed.

1. Any change to code, API, data model, configuration or behaviour updates the
   affected docs **in the same change**.
2. Update `docs/CODEMAP.md` whenever a file is added, removed or renamed, or
   its responsibilities change. Run `npm run codemap` for the generated
   section, and edit the prose tables by hand.
3. Write only the prose outside the `<!-- codemap:start -->` /
   `<!-- codemap:end -->` markers. Never edit between them; the script
   overwrites that part.
4. Keep docs accurate and concise. Describe what exists, not plans.
5. Add one entry to `docs/CHANGELOG.md` per completed ticket, newest first.
   An entry is a heading `### <date> · <title>` (with the ticket number
   before the title, as `#12`, if the change came through the board, and
   nothing in its place if the owner asked for it directly), then the
   owner's request in their own words if there is one, what changed, and the
   files touched. Entries stand under a heading `## <version>`: the version
   the change raised `package.json` to. An entry that does not raise the
   version goes under `## Not yet in a version` at the top of the file, and
   that heading is given the number when the version is next raised. Do not
   write "(no ticket id)" or that a change was requested directly: the first
   lines of the changelog say so once.
6. When submitting a ticket for review, report the doc files you changed in
   `docs_files`. If none needed to change, set `docs_updated` to `false` and
   give the reason.

Which doc to update:

| If you change... | Update |
| --- | --- |
| A route, request body, response or status code | `openapi.json`, `docs/TECHNICAL.md` (API design), `AGENT_API.md` if it is an agent route |
| What the agent may do or how it should work | `AGENT_API.md`, `docs/TECHNICAL.md` (workflow) |
| A workflow rule or where it is enforced | `docs/TECHNICAL.md`, `docs/CODEMAP.md` (rule table), `docs/USER_GUIDE.md` if the human notices it |
| A table, column or constraint | `docs/TECHNICAL.md` (data model and the list of upgrade steps), `openapi.json` schemas if exposed |
| An environment variable or default | `README.md` (Configuration: the two tables of variables), `.env.example`, `docker-compose.yml`, `docs/TECHNICAL.md`; `docs/USER_GUIDE.md` where it explains what the variable is for |
| A setting of the board (the Settings window) | `docs/USER_GUIDE.md` (the table under "Setting it up", and the section on its subject), `docs/TECHNICAL.md` |
| The pipeline: default steps, step kinds, how steps hand over | `docs/USER_GUIDE.md` (The pipeline), `docs/TECHNICAL.md` (Pipeline, Harness), `openapi.json` |
| The harness, the launcher or how Aider is invoked | `docs/USER_GUIDE.md` (Letting Aider do the work; What runs, and with which rights), `docs/TECHNICAL.md` (Aider harness, security model) |
| The UI | `docs/USER_GUIDE.md` |
| Installing, upgrading, backup and restore, Dockerfile or Compose setup | `README.md` (Quick start, Keeping a copy of your data), `docs/USER_GUIDE.md` (Upgrading; What runs, and with which rights), `docs/TECHNICAL.md` (deployment) |
| What the product can do, seen as a whole (a new feature) | `README.md` (Features, How it works): a line at most. How it works and how to use it goes in `docs/USER_GUIDE.md` |
| Files or exported functions | `docs/CODEMAP.md` (prose and `npm run codemap`) |
| Anything | `docs/CHANGELOG.md` |

Audiences: `README.md` is the front page: what the product is, how to
install and configure it, and where the other documents are. It does not
describe how to use a feature; that is written once, in the user guide.
`docs/USER_GUIDE.md` is for the human who uses the board and looks after
its installation: it says what the tool does and how to use it, not how the
code does it. `AGENT_API.md` is addressed to the agent.
`docs/TECHNICAL.md` and `docs/CODEMAP.md` are for whoever changes the code.

Two tests guard the docs: one fails if `openapi.json` and the server's routes
differ, one fails if the generated code map section is stale.

## Project layout

```text
server.js             the entry of the board: createApp (security headers, system routes, the lock on the
                      human's side, error answers) and the startup; it passes on what server/ exports
server/               the server's code: constants, validation, csv, workflow, stacking, auth (token and key),
                      pipeline-config, clients (launcher, LLM, GitHub, notifications), routes-human, routes-agent,
                      and the harness control (harness-control puts together harness-supervisor,
                      harness-settings and harness-delivery)
db.js                 opens the database and builds the store from db/; the helpers q, tx, now, logActivity
db/                   schema.js (the schema and its upgrades) and one file per table
openapi.json          hand-maintained API description (served at /openapi.json)
AGENT_API.md          instructions for the agent (served at /api/agent/instructions)
public/               static UI: index.html, style.css, docs.html (/docs), and app.js, the entry of the page's
                      script, which holds everything that runs when the page loads; filters.js, notice.js, diff.js,
                      digest.js, dismiss.js, floating.js, markdown.js, models.js, pipeline.js, shortcuts.js, sidebar.js
                      and ready.js hold logic without DOM access (ready.js and pipeline.js are also imported by the server)
public/app/           the page's DOM code, one module per part of the page (board, inspector, changes, harness, log,
                      pipeline-editor, settings, projects, lists, menus, keys, csv-import); dom.js has the shared
                      helpers (el, api, toast, the alerts), format.js how things are worded, state.js the variables
                      that more than one module changes
launcher.js           sidecar that holds the Docker socket; starts/stops the harness containers
harness.py            the entry script that runs inside the Aider container: one pipeline step of one ticket per run
harness_lib/          its code (Python), one module per concern; config.py has the settings, read as config.NAME
scripts/check.sh      every check in one command (also: npm run check)
scripts/codemap.js    npm run codemap
test/*.test.js        npm test: one file per area (security, items, agent, database, page, supervisor, pipeline,
                      settings, delivery, lessons, launcher, launcher-scripts, harness, harness-steps, docs)
test/helpers.js       what the test files share: the server on a random port, stand-ins for the launcher, constants
Dockerfile, docker-compose.yml, .dockerignore, .env.example
README.md, docs/      documentation
```

A file is about one thing, and small enough to be read in one go: when one
grows past several hundred lines, look for the part that can stand alone.
Put new code where its neighbours are (a route in `server/routes-*.js`, a
query in the file of its table under `db/`, DOM code in the module of its
part of the page under `public/app/`), and add a file when none of them is
the right place. The entry files (`server.js`, `db.js`, `public/app.js`,
`harness.py`) keep what they export and what runs at start; they are not
where new code goes. A variable of the page that more than one module
changes belongs in `public/app/state.js`. See `docs/CODEMAP.md` for details
on each file.

## Code style

- Node.js 26.13.1. Plain JavaScript, ES modules (`import`/`export`), no
  TypeScript, no transpiling.
- One exception to "JavaScript only": `harness.py` is Python, because it runs
  inside the Aider image, which has Python and no Node.js. Keep it to the
  standard library and to syntax that Python 3.8 accepts.
- A harness container does one pipeline step and exits. Keep it that way: do
  not add loops over steps or tickets to `harness.py`, and pass nothing from
  one step to the next except through the ticket (comments) and its branch.
  The download cache (`/cache`, if the human switched it on) is for package
  managers only: never write anything of the harness's own there.
  It must exit with code 0 only after it reported a step or submitted the
  ticket; any other outcome is a non-zero exit, or the supervisor would start
  container after container. The exit code says what kind of failure it was
  (1 the step, 2 the setup, 3 something that may pass), and the supervisor
  acts on that: do not reuse the codes for anything else.
- The server sends nothing to the outside by itself, with two exceptions the
  human sets up: notifications to the address in the harness settings
  (`notify` in `server.js`; they carry ticket ids, titles and reasons, never
  code or credentials), and the GitHub API for projects that deliver by pull
  request or import issues (`githubClient`; it needs the stored token and
  carries ticket titles and text). Do not add another outbound call without
  the same kind of explicit setting.
- Only `launcher.js` may talk to Docker. `server.js` asks the launcher.
- The launcher treats its callers as untrusted. The board's human routes are
  locked with the board key, but the lock can be switched off, and the
  launcher must not depend on it. A caller may supply the agent
  token, a repository name from `listRepos`, the name of a new repository to
  create, a ticket number and base branch for a merge, for a diff also the
  numbers of the tickets a ticket is built on and the id of a commit to
  count from, a ticket number and a
  GitHub token for a push (which goes only to the repository's own `origin`
  on the GitHub the host names), the number of the slot
  a harness container is started in (within `HARNESS_MAX_PARALLEL`), whether
  the container gets its repository's download cache (yes or no; the launcher
  names the volume), and environment
  variables that pass `callerEnv`. Never let a caller supply a host path, an image, a
  command, a user or a network; those are host-side settings in `.env`.
- Every route under `/api` that is not under `/api/agent` is behind the board
  key (the middleware in `createApp`). A new human route needs nothing extra;
  never put a route that changes anything outside `/api`, and never hand the
  board key to the launcher, a harness container or the agent API.
- Never return stored credentials from any route.
- Prefer Node built-ins (`node:sqlite`, `node:test`, `node:crypto`, `fetch`).
  The only runtime dependency is Express; do not add another without a strong
  reason, and never add browser-side packages.
- Two-space indentation, single quotes, semicolons, trailing commas in
  multi-line literals, `const` unless reassigned.
- Small functions with descriptive names. Comments explain why, not what.
- `server.js` handles HTTP and decides whether an action is allowed. `db.js`
  handles storage and performs each state change in one transaction. Do not
  put SQL in `server.js` or HTTP details in `db.js`.
- Workflow rules are enforced on the server. The UI may add convenience checks
  but must never be the only check.
- State changes that depend on the current state use a conditional `UPDATE`
  and check the changed-row count (see `claimItem`).
- A schema change must also upgrade existing databases. Change `SCHEMA` for
  new databases; for a new column add a line to `ADDED_COLUMNS` in `db.js`,
  for anything else a step in `upgradeSteps` that checks the real schema and
  is safe to run repeatedly; raise `SCHEMA_VERSION`; and extend the upgrade
  test in `test/database.test.js`. The whole upgrade runs in one transaction,
  after a copy of the database file was written beside it. Never require the
  human to delete their data.
- Validate every request body field. Answer with `{"error": "..."}` and the
  status codes described in `docs/TECHNICAL.md`: 400, 401, 404, 409 (workflow),
  422 (invalid field).
- Browser logic that can be written without the DOM (such as the board
  filters in `public/filters.js`) goes in a module without DOM access, so
  `npm test` can import and test it. `public/app.js` holds the DOM code.
- A test goes in the file of its area, `test/<area>.test.js` (the areas are
  listed in `docs/CODEMAP.md`). What more than one of these files needs is in
  `test/helpers.js`; a helper for one file stays in that file. `node --test`
  runs the files side by side, each in a process of its own, and the tests
  within a file one after another. So a test must not assume that it is alone
  on the machine: listen on port 0, make folders with `mkdtempSync`, give
  `harness.py` a work folder of its own (`HARNESS_WORK_DIR`), and write
  nothing into the repository.
- In the browser, put text on the page with `textContent` only. Never use
  `innerHTML`, `insertAdjacentHTML` or inline scripts and styles; ticket text
  may come from an agent, and the Content-Security-Policy forbids inline code.
- The UI must work offline: no CDN links, no external fonts or scripts.
- The page looks and behaves like a macOS app (Apple's Human Interface
  Guidelines, macOS 26). When you add to it:
  - Use the tokens on `:root` in `public/style.css` (`--label`, `--well`,
    `--accent`, `--separator` and so on) and the classes that are there
    (`.form-group` with `.form-row`, `label.field`, `.box`, `.badge`,
    `button.primary`, `button.danger`, `.menu`, `.popover`). Do not write a
    colour, a shadow or a font of your own, and never one that only fits
    light or only dark: every token has both.
  - Glass (`--glass`, `--blur`) is for what floats above the content: the
    panel at the left, the toolbar, menus, popovers, sheets. Content
    (columns, tickets, forms) stands on plain surfaces.
  - One marked button (`.primary`) per view: the one the view is about.
  - Ask in the page, never with `confirm()`, `prompt()` or `alert()`: use
    `confirmAlert` (with `danger: true` for what cannot be undone) and
    `askText` in `public/app.js`. Cancel stands before the button that goes
    on.
  - What opens from a toolbar button is a menu or a popover (`floatUnder`);
    what needs an answer or shows much is a sheet (a `<dialog>` opened with
    `showModal()`); a ticket is shown in the inspector, not in a sheet.
  - Symbols come from the `<symbol>` set at the top of `public/index.html`
    (`icon('name')` in `app.js`). Draw a new one in the same style (16 by 16,
    lines of 1.4, round ends) if none fits; do not use symbols of Apple or
    of an icon font.
  - Buttons, menu items, tabs and titles are written in Title Case ("New
    Ticket", "Send Back"); labels of fields and explanations in sentence
    case. A button that opens something that asks for more ends in "…". The
    page says "ticket", not "item".
  - A new shortcut goes into the table in `public/shortcuts.js`, so that the
    list under "?" has it too. Single keys must not work while the human is
    typing.

## Commands

Without Docker:

```sh
npm ci                        # install dependencies
npm start                     # run on http://127.0.0.1:8000, data in ./data.db
npm test                      # run the node:test suite
npm run smoke                 # the click-through of the page on a simulated page (scripts/ui-smoke.mjs)
npm run check                 # everything: the code map, the tests and the click-through
npm run codemap               # regenerate the generated section of docs/CODEMAP.md
npm run codemap -- --check    # exit 1 if that section is stale (also run by npm test)
```

Environment variables: `HOST`, `PORT`, `DB_PATH`, `AGENT_TOKEN` (see the
README).

With Docker:

```sh
docker compose up -d --build  # build and start; UI on http://127.0.0.1:8000
                              # (--build matters: without it code changes are not picked up)
docker compose ps             # shows "healthy" once /healthz answers
docker compose logs botthebuilder   # startup log, including a generated agent token
docker compose restart        # restart; data in the botthebuilder-data volume is kept
docker compose down           # stop and remove the containers and networks; the volume is kept
docker rm -f botthebuilder-harness       # the Aider harness container is created by the launcher, not by compose
```

`docker compose up` starts two services: `botthebuilder` and `harness-launcher`.
`npm test` runs `harness.py` against a stand-in for Aider when `python3` and
`git` are installed, and skips those tests otherwise. `npm run check` fails
when tests were skipped, so that code that was never run is not reported as
passing. Without Node.js on the machine, one command runs every check in the
official image, which has all three (it installs the dependencies there if
they are missing):

```sh
scripts/check.sh
```

The same checks run on GitHub for every push and pull request
(`.github/workflows/check.yml`).

The agent reaches the API at `http://botthebuilder:8000` on the Docker network
`agent-net`.

## Before submitting a change

1. `scripts/check.sh` (or `npm run check`) passes.
2. New behaviour has a test in the file of its area, `test/<area>.test.js`.
3. `npm run codemap` has been run and the prose in `docs/CODEMAP.md` is current.
4. Every affected doc from the table above is updated.
5. `docs/CHANGELOG.md` has an entry for the ticket.
