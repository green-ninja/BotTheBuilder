<img width="1728" height="919" alt="Screenshot 2026-12-15 at 20 26 18" src="https://github.com/user-attachments/assets/4ba9df22-0288-4e53-a9ea-7362b9d95530" />

# BotTheBuilder

A small, local-only Kanban board that sits between a human programmer and an
AI coding agent. The human writes and grooms tickets and reviews the results in
a browser; the agent picks tickets up, works on them and submits them for
review through a small HTTP API. The workflow rules are enforced by the server.

There are no users and no cloud. One board, one SQLite file, and one key
that unlocks the board in your browser.

This page says what the tool is and how to install and configure it. How to
use it is in the [user guide](docs/USER_GUIDE.md), from the
[tour of the screen](docs/USER_GUIDE.md#a-tour-of-the-screen) to
[troubleshooting](docs/USER_GUIDE.md#troubleshooting).

## Features

**Turn a backlog into reviewed code while you do something else.** Write
tickets, drag them to To Do, and come back to finished work waiting in Review:
planned, written, reviewed and checked before it ever reaches you.

- **Start from a goal, not a ticket.** Describe what you want. The agent reads
  your project and proposes the tickets for it, in the order they need doing.
- **A pipeline you design.** Plan, code, review, fix, QA: your steps, your
  instructions, drawn as blocks in a visual editor. A step that is not
  satisfied sends the work back until it is.
- **Built to run overnight.** Several tickets at once if you turn it up. A
  ticket that fails is set aside and the rest carry on, provider hiccups are
  retried, and you get a message when something needs you. Tickets that
  build on each other need not wait for your review: if you allow it, each
  is started on top of the one before.
- **Your models, your budget.** A model on your own machine (llama.cpp,
  Ollama, LM Studio) or a hosted one with your own key, and another one for
  each step if you like. Aider is built in; Claude Code or an agent of your
  own can be plugged in. Every run shows its tokens and cost, and budgets
  per ticket and per day cap them.
- **Checks, not opinions.** Test steps run your own test suite and send
  failures back to the agent; screenshot steps start your app and attach
  pictures of the result to the ticket.
- **Review that respects your time.** Click a line of the diff, say what is
  wrong, reject. When the ticket comes back, see what changed since. Turn a
  rejection into a lesson for every later ticket.
  Replay a ticket with another model and compare time, cost and rework.
- **GitHub, if you want it.** Pull requests opened for you, failing checks and
  review comments handed back to the agent, issues imported as tickets.
- **You stay in charge.** Only you create tickets and approve work. The board
  is locked with a key the agent is never given, every step runs in a fresh
  container, and your working folder is not touched until you approve.

## How it works

Columns: **Backlog -> To Do -> In Progress -> Review -> Done**

- The human may make any move. Rejecting (Review -> To Do) requires a comment.
- The agent may only claim (To Do -> In Progress) and submit (In Progress ->
  Review), and must report which docs it updated when it submits.
- Tickets belong to a project, which is a folder (a git repository). The
  board shows one project at a time.
- BotTheBuilder can run the agent for you: an [Aider](https://aider.chat)
  container that is started automatically while To Do has tickets. Each
  ticket goes through a pipeline of steps that you define (by default: plan,
  check the plan, write the code, review, fix, quality assurance), and every
  step runs in its own brand-new container.
- The work stays on a branch of its own. You read the changes on the board
  and approve or reject; approved work is merged in your folder or, if you
  choose so, delivered as a pull request on GitHub.
- Instead of the built-in harness, or next to it, any agent that follows
  [AGENT_API.md](AGENT_API.md) can work the board.

## Quick start

### With Docker

```sh
cp .env.example .env        # optional: set AGENT_TOKEN, or leave it empty
docker compose up -d
```

The board is locked with a key, so that only you can approve work. The server
prints the key and a link that carries it when it starts:

```sh
docker compose logs botthebuilder | grep "Open the board"
```

Open that link once; the browser remembers the key for a year. Without the
link, <http://127.0.0.1:8000> asks for the key (see
[The board key](docs/USER_GUIDE.md#the-board-key) in the user guide).
Data is kept in the named volume `botthebuilder-data`; `docker compose down`
stops the tool and keeps the volume. The whole startup log, with the board
key and a generated agent token, is shown by `docker compose logs botthebuilder`.

### The first project and model

Everything is done in the board; no file needs editing.

1. Choose your **project** in the list at the left: the git repositories
   directly inside your projects folder, which by default is the folder that
   contains the BotTheBuilder folder. **New Project** creates one.
2. Open **Settings** (the gear at the foot of the left panel), go to the
   **Models** pane and enter either the address of an LLM server on your own
   computer, or the name of a hosted model and the API key of its provider.
3. Press **Save**, create a ticket and move it to To Do. The harness starts
   within a few seconds. It needs the Docker Compose setup.

See [Setting it up](docs/USER_GUIDE.md#setting-it-up) in the user guide.

### Without Docker

With Node.js 26.13.1 or newer (the app uses the built-in `node:sqlite`), run
`npm ci` and then `npm start`, and open the link that `npm start` prints
("Open the board with this link"). Data is kept in `./data.db`.

### Upgrading

Pull the new code and restart: `docker compose up -d --build` (Docker) or
`npm ci && npm start`. A database created by an older version is upgraded in
place on startup; no data is lost and no manual step is needed. Before the
upgrade changes anything, the server writes a copy of the database beside it
(see [Upgrading](docs/USER_GUIDE.md#upgrading) in the user guide).

## Configuration

All configuration is through environment variables. With Docker Compose, put
them in `.env` (see `.env.example`; `.env` is gitignored) and run
`docker compose up -d` after changing them.

| Variable | Default | In the container | Meaning |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | `0.0.0.0` | Address the server binds to |
| `PORT` | `8000` | `8000` | Port the server listens on |
| `DB_PATH` | `./data.db` | `/data/data.db` | SQLite database file |
| `AGENT_TOKEN` | not set | from `.env` | Bearer token for `/api/agent/*`. Unset: generated on first run, stored and printed in the startup log |
| `BOARD_KEY` | not set | from `.env` | The key the human's side of the API asks for. Unset: generated on first run and stored. `off`: no lock |
| `LAUNCHER_URL` | not set | `http://harness-launcher:8001` | Where BotTheBuilder asks for the Aider harness to be started. Unset means no harness control. |

The harness is set up in the board itself (Settings; see the
[user guide](docs/USER_GUIDE.md#setting-it-up)). The variables below decide
what the harness container is and what it can reach, so they cannot be
changed from the board:

| Variable | Default | Meaning |
| --- | --- | --- |
| `HARNESS_PROJECTS_DIR` | the folder containing the BotTheBuilder folder | The projects folder. The board offers the git repositories directly inside it and the harness can never be pointed anywhere else |
| `HARNESS_REPO` | not set | Pins one repository by absolute path (it may lie outside the projects folder). Used while no repository is chosen in the board |
| `HARNESS_IMAGE` | `botthebuilder-harness:local` | Image of the harness container. The default is built by `docker compose` from `Dockerfile.harness`: the Aider image plus Node.js, npm and pytest. Any other image needs `python3`, `git` and `aider` on its PATH and is pulled on first use if missing |
| `HARNESS_BASE_IMAGE` | `paulgauthier/aider-full:v0.86.2` | The Aider image that `botthebuilder-harness:local` is built on: a fixed version, which you change here to move to a newer Aider. Must be Debian-based with a user `appuser`. Takes effect at the next `docker compose up -d --build` |
| `HARNESS_AIDER_CMD` | `aider` | The command run for each ticket. Change it to wrap Aider or to test the setup without a model |
| `HARNESS_GITHUB_URL` | `https://github.com` | The web address of your GitHub, if it is a GitHub Enterprise server. Ticket branches are only ever pushed to repositories there |
| `GITHUB_API_URL` | `https://api.github.com` | The address of its API (for Enterprise: `https://<host>/api/v3`). Read by the board, not the launcher |
| `HARNESS_CLAUDE_CODE` | not set | A version of Claude Code (`latest`, or a number) to add to `botthebuilder-harness:local`. Takes effect at the next `docker compose up -d --build` |
| `HARNESS_SCREENSHOT_CMD` | not set | A command that takes pictures for screenshot steps instead of the built-in browser: it is given an address and a file name and writes a PNG |
| `HARNESS_CLAUDE_CMD` | `claude` | The command run for a step done with Claude Code |
| `HARNESS_AGENT_CMD` | not set | The command behind the coding tool "the agent command of this machine" |
| `HARNESS_USER` | the image's user (uid 1000) | `uid:gid` the harness runs as, and the owner of repositories created from the board. On Linux, set it to the owner of the projects folder if that is not uid 1000 |
| `AGENT_NAME` | `aider` | The name shown on cards the harness has claimed. Letters, digits, dots, underscores and hyphens only; not `human`, `github` or `BotTheBuilder`, which the board keeps for itself |
| `HARNESS_MAX_PARALLEL` | `8` | The most harness containers that may run side by side (1 to 16). It is only the ceiling: how many tickets are worked on at a time is a setting in the board, which starts at 1 |
| `HARNESS_MEMORY` | not set (no limit) | The most memory one harness container may use, written as for `docker run`: `4g`, `512m`. A step that needs more is ended by the system, and fails. With several containers side by side, each may use this much |
| `HARNESS_CPUS` | not set (no limit) | The most processors one harness container may use: `2`, `1.5` |
| `HARNESS_FORWARD_ENV` | | Comma-separated names of further variables in `.env` to pass to Aider |
| `HARNESS_MAX_OUTPUT_CHARS` | `600000` | A step whose output grows beyond this many characters is stopped as a runaway; `0` removes the limit |
| `HARNESS_BOARD_WAIT_SECONDS` | `300` | How long a harness container keeps asking a board that does not answer (it is being restarted) before it gives up and the step is tried again later |
| `LLM_URL` | not set | Default for the address of the **Local Model Server**, used until one is saved in the board |

The board settings can also be given in `.env` as defaults: `AIDER_MODEL` and
other `AIDER_*` options, provider variables, `HARNESS_BASE_BRANCH`,
`HARNESS_READ`, `HARNESS_AIDER_ARGS` and `HARNESS_TIMEOUT_MINUTES`. Whatever
is saved in the board takes precedence. In `.env`, put values that contain a
`$` in single quotes, because Docker Compose expands `$NAME` otherwise.

### Coding tools

Aider is in the harness image. To have steps done by Claude Code, put
`HARNESS_CLAUDE_CODE=latest` (or a version number) into `.env` and run
`docker compose up -d --build`; for an agent of your own, set
`HARNESS_AGENT_CMD`. See [Coding tools](docs/USER_GUIDE.md#coding-tools) in
the user guide, and
[Test steps and the harness image](docs/USER_GUIDE.md#test-steps-and-the-harness-image)
for the programs your test steps call.

## Security

- **The board key.** Everything the board does on your behalf goes through
  routes under `/api` that only answer to the board key. The agent's
  containers can reach the server too, and without the key they cannot
  approve their own work. `BOARD_KEY=off` switches the lock off. The agent
  token opens the `/api/agent` routes only; the agent is never given the key.
- **Nothing is published to your network.** Compose publishes the port on
  `127.0.0.1` only. The board has no Docker socket; a small sidecar,
  `harness-launcher`, holds it, accepts requests only from the board and can
  only start, stop and inspect the harness containers and a few short-lived
  helpers.
- **What the harness gets.** Read-write access to the ticket's repository and
  your model credentials. Ticket text and repository content are sent to the
  model provider you configured (with a local LLM server, they stay on your
  machine). API keys entered in the board are stored unencrypted in the
  tool's database.

The user guide has more: [The board key](docs/USER_GUIDE.md#the-board-key),
[What runs, and with which rights](docs/USER_GUIDE.md#what-runs-and-with-which-rights)
and [Connecting your own agent](docs/USER_GUIDE.md#connecting-your-own-agent).
The full security model is in [docs/TECHNICAL.md](docs/TECHNICAL.md#security-model).

## Keeping a copy of your data

Everything is in one SQLite file: tickets, comments, attachments, the logs of
harness runs and all settings. The board hands you a consistent copy of it,
also while it is in use (**Download Backup** in the More menu of the board,
or):

```sh
curl -fsS -H "X-Board-Key: $BOARD_KEY" -o botthebuilder-backup.db http://127.0.0.1:8000/api/backup
```

(Without `-o`, add `-OJ` to have curl use the name the server proposes,
`botthebuilder-<date>-<time>.db`. With the lock switched off, leave the header
out. In a browser that is unlocked, opening
<http://127.0.0.1:8000/api/backup> downloads the file.) Keep that file like a
password: it holds the API keys and the GitHub token you stored in the
settings, the notification address, the agent token and the board key, all in
plain text.

To go back to a copy, stop the server, put the copy in the place of the
database file, and start again. Without Docker: replace `./data.db` (or what
`DB_PATH` names) and delete `data.db-wal` and `data.db-shm` if they are
there. With Docker, from the folder that holds the copy:

```sh
docker compose stop botthebuilder
docker compose run --rm --no-deps -v "$PWD":/backup:ro botthebuilder \
  sh -c 'rm -f /data/data.db-wal /data/data.db-shm && cp /backup/botthebuilder-backup.db /data/data.db'
docker compose start botthebuilder
```

## Development

```sh
scripts/check.sh  # every check, in a container: needs only Docker
npm run check     # the same with the Node.js on this computer
npm test          # node:test suite alone
npm run smoke     # the click-through of the page alone
npm run codemap   # regenerate the generated section of docs/CODEMAP.md
```

`npm run smoke` (`scripts/ui-smoke.mjs`) runs the page's script on a
simulated page (jsdom, a development dependency) against the real server and
clicks through it (the left panel, the board with its menus, the inspector,
the keyboard shortcuts, Settings and the Pipeline editor). It finds handlers
that throw and clicks that land wrongly, not how the page looks. The checks
also run on GitHub for every push and pull request.

## Documentation

| File | For | Content |
| --- | --- | --- |
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | The human programmer | Using the board, the harness and its settings, reviewing, connecting an agent of your own, troubleshooting |
| [AGENT_API.md](AGENT_API.md) | The coding agent | The loop to follow, curl examples, what is not allowed |
| [docs/TECHNICAL.md](docs/TECHNICAL.md) | Developers | Architecture, data model, workflow, security, deployment |
| [docs/CODEMAP.md](docs/CODEMAP.md) | Developers and agents | What every file does and where each rule is enforced |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | Developers and agents | Documentation rules, code style, commands, layout |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | Everyone | One entry per completed ticket, under the version that carried it |

The API has an interactive reference at <http://127.0.0.1:8000/docs> and an
OpenAPI document at <http://127.0.0.1:8000/openapi.json>
([openapi.json](openapi.json)). `GET /healthz` is the health check.
