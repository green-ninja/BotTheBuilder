<img width="1445" height="535" alt="Screenshot 2026-12-03 at 22 40 44" src="https://github.com/user-attachments/assets/6b77ea41-b3c6-4f8c-b62e-0df523b41d4a" />

# BotTheBuilder

A small, local-only Kanban board that sits between a human programmer and an
AI coding agent. The human writes and grooms tickets and reviews the results in
a browser; the agent picks tickets up, works on them and submits them for
review through a small HTTP API. The workflow rules are enforced by the server.

There are no users and no cloud. One board, one SQLite file, and one key
that unlocks the board in your browser.

## Features

**Turn a backlog into reviewed code while you do something else.** Write
tickets, drag them to To Do, and come back to finished work waiting in Review:
planned, written, reviewed and checked before it ever reaches you.

### Hands-off, from idea to review

- **Start from a goal, not a ticket.** Describe what you want. The agent reads
  your project and proposes the tickets for it, in the order they need doing.
- **A pipeline you design.** Plan, code, review, fix, QA: your steps, your
  instructions. A step that is not satisfied sends the work back until it is.
- **Several tickets at once.** One at a time by default. Turn it up and
  tickets are worked on side by side, each in its own container and branch.
- **Built to run overnight.** A ticket that fails is set aside and the rest
  carry on. Provider hiccups are retried by themselves. You get a message
  when something needs you, and not before.

### Your models, your budget

- **Local or hosted, your choice.** Point it at llama.cpp, Ollama or LM Studio
  and your code stays on your machine, or use a hosted model with your own
  key.
- **The right model for each step.** Plan with a cheap one, write the code
  with a strong one, have a third review it. Aider is built in; Claude Code or
  an agent of your own can be plugged in per step.
- **Draw your own pipeline.** A visual editor shows the steps as blocks from
  left to right. Drag them into order, stack checks side by side so that a
  review and your test suite run at the same time, and say where a ticket
  goes when a step is satisfied and when it is not.
- **Long tickets still fit the model.** A conversation that has outgrown the
  model is summarised for it, and a change too large to read at once is
  reviewed part by part, with an index of the functions and variables each
  part defines and uses.
- **Know what it costs, and cap it.** Tokens and cost for every run, step and
  model, with budgets per ticket and per day that stop the spending instead
  of just reporting it.

### Review that respects your time

- **See the change, not only the diff.** Screenshot steps start your app and
  attach pictures of the result to the ticket.
- **Checks, not opinions.** Test steps run your own test suite and send
  failures back to the agent until they pass.
- **Point at the line.** Click a line of the diff, say what is wrong, reject.
  The agent gets the file, the line and your note.
- **It learns from you.** Turn a rejection into a lesson, and every later
  ticket of that project is done with it in mind.
- **Compare models on real work.** Replay a ticket with another model or tool
  and see time, cost and rework side by side.
- **GitHub, if you want it.** Pull requests opened for you, failing checks and
  review comments handed back to the agent, issues imported as tickets.

### You stay in charge

- **Nothing ships without you.** Only you create tickets and approve work.
  The board is locked with a key the agent is never given.
- **A fresh container for every step.** Nothing carries over from one step or
  ticket to the next, and your working folder is not touched until you
  approve.
- **Local first.** One `docker compose up`, one SQLite file, no accounts, no
  cloud service in between.

## How it works

Columns: **Backlog -> To Do -> In Progress -> Review -> Done**

- The human may make any move. Rejecting (Review -> To Do) requires a comment.
- The agent may only claim (To Do -> In Progress) and submit (In Progress ->
  Review), and must report which docs it updated when it submits.
- BotTheBuilder can run the agent for you: an Aider container that is started
  automatically while To Do has tickets. Each ticket goes through a pipeline
  of steps that you define (by default: plan, check the plan, write the code,
  review, fix, quality assurance), and every step runs in its own brand-new
  container. By default one ticket is worked on at a time; a setting lets
  several be worked on side by side. A step that is not
  satisfied sends the ticket back a step, so work loops until every step is
  satisfied before it reaches you.
- Tickets belong to a project, which is a folder (a git repository). The
  board shows one project at a time, and each ticket is worked on in its own
  project's folder.
- The output of every harness run is kept with its ticket: for each pipeline
  step you can see when it ran, how long, how it ended, and open its log, also
  after later steps have run.
- A ticket's changes can be read on the board: the files its branch changes
  and the diff, so a ticket in Review can be reviewed without leaving the
  board. Click a line of the diff to note what should change there; when you
  reject the ticket, the agent gets your notes with the file, the line and
  the line's text.
- A ticket can be marked as blocked by other tickets. The agent does not
  take it until those are Done, so work that builds on other work starts from
  a main branch that already contains it.
- Every ticket shows its assignee: the agent that took it. The assignee stays
  on the ticket through Review and Done, and each harness run records which
  agent and which model did it, so you can trace who did what.
- The agent can suggest follow-up tickets for work it notices outside its
  ticket. Suggestions wait in a list; you add one to the Backlog or discard
  it. The agent never creates tickets itself.
- What you reject for can be kept as a **lesson** of the project: a short
  rule that the model is given at every step of every later ticket, so the
  same mistake is not made twice.
- A ticket can be **replayed** with another model or coding tool, and the
  two results compared: time, tokens, cost, send-backs.
- You can give the agent a goal instead of tickets: it reads the project and
  proposes the tickets for it, in order, with what each needs done first. You
  untick what you do not want and add the rest to the Backlog.
- Images and videos can be attached to a ticket: a screenshot of the bug, a
  mock-up of what you want. A model that accepts images is shown the images.
- Tickets can be archived: hidden from the board and from the agent, but never
  deleted, and they can be brought back at any time.
- The board looks and behaves like a Mac app: a panel with your projects at
  the left, a toolbar across the top, the ticket you opened in an inspector
  beside the board, menus on a right-click, and single keys for what you do
  often (press **?** for the list). Light and dark follow your system. See
  [the user guide](docs/USER_GUIDE.md#a-tour-of-the-screen).

## Quick start with Docker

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
link, <http://127.0.0.1:8000> asks for the key (see [The board key](#the-board-key)).
Data is kept in the named volume `botthebuilder-data`.

```sh
docker compose logs botthebuilder   # startup log, including the board key and a generated agent token
docker compose down           # stop (the volume and its data are kept)
```

## Quick start without Docker

Requires Node.js 26.13.1 or newer (the app uses the built-in `node:sqlite`).

```sh
npm ci
npm start
```

Open the link that `npm start` prints ("Open the board with this link"). Data
is kept in `./data.db`.

## Upgrading

Pull the new code and restart: `docker compose up -d --build` (Docker) or
`npm ci && npm start`. A database created by an older version is upgraded in
place on startup; no data is lost and no manual step is needed.

The upgrade happens whole or not at all: if it is interrupted, the database
is as it was and the next start tries again. Before it changes anything, the
server writes a copy of the database beside it, named after the moment
(`data.db.before-upgrade-2026-12-05T10-15-00-000Z`), and keeps the three
newest of these copies. With Docker they are in the data volume, next to
`/data/data.db`. If the copy cannot be written, the server does not start
and says so, with the database untouched.

## Backing up

Everything is in one SQLite file: tickets, comments, attachments, the logs of
harness runs and all settings. The board hands you a consistent copy of it,
also while it is in use:

```sh
curl -fsS -H "X-Board-Key: $BOARD_KEY" -o botthebuilder-backup.db http://127.0.0.1:8000/api/backup
```

(Without `-o`, add `-OJ` to have curl use the name the server proposes,
`botthebuilder-<date>-<time>.db`. With the lock switched off, leave the header
out. In a browser that is unlocked, opening
<http://127.0.0.1:8000/api/backup> downloads the file.)

Keep that file like a password: it holds the API keys and the GitHub token
you stored in the settings, the notification address, the agent token and
the board key, all in plain text.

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

## Configuration

All configuration is through environment variables.

| Variable | Default | In the container | Meaning |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | `0.0.0.0` | Address the server binds to |
| `PORT` | `8000` | `8000` | Port the server listens on |
| `DB_PATH` | `./data.db` | `/data/data.db` | SQLite database file |
| `AGENT_TOKEN` | not set | from `.env` | Bearer token for `/api/agent/*` |
| `BOARD_KEY` | not set | from `.env` | The key the human's side of the API asks for. Unset: generated on first run and stored. `off`: no lock |
| `LAUNCHER_URL` | not set | `http://harness-launcher:8001` | Where BotTheBuilder asks for the Aider harness to be started. Unset means no harness control. |

The Aider harness is set up in the board itself; its settings, and the few
that live in `.env`, are listed under [The Aider harness](#the-aider-harness).

With Docker Compose, put `AGENT_TOKEN` in `.env` (see `.env.example`; `.env` is
gitignored). Compose publishes the port on `127.0.0.1` only.

## The board key

Everything the board does on your behalf (creating and moving tickets,
approving work, changing settings) goes through routes under `/api` that only
answer to the board key. The reason is that you are not the only one who can
reach the server: the agent's containers can too, and an agent that could
call those routes could approve its own work.

- If `BOARD_KEY` is set, that value is the key. It may contain any
  characters (a base64 value that ends in `=`, for example); the link in the
  log carries it encoded.
- If it is not set, the app generates a key on first run, stores it in the
  database and prints it in the startup log on every start, with a link:

  ```text
  Board key (stored in the database): 5d0e...
  Open the board with this link once per browser: http://127.0.0.1:8000/?key=5d0e...
  ```

- Opening the link unlocks that browser with a cookie (for a year, not
  readable by scripts, not sent from other sites; it holds a value made from
  the key, not the key) and removes the key from the address. A browser
  without it is shown a sheet that asks for the key.
- Only the board's own page may change anything from a browser. A request
  that another page sends, also one served from another port of this
  computer such as an app you are previewing, is refused with 403, with the
  lock on or off.
- Scripts send it in a header: `curl -H "X-Board-Key: $BOARD_KEY" ...`
  (`Authorization: Bearer <key>` works too).
- `BOARD_KEY=off` switches the lock off. Then anything that can reach the
  server, including every agent container, can act as you.

The agent token and the board key are different things and do not open each
other's routes. The agent is given the token and never the key; the key is
not passed to the launcher or to any harness container.

## The agent token

The agent endpoints need `Authorization: Bearer <token>`.

- If `AGENT_TOKEN` is set, that value is the token.
- If it is not set, the app generates a token on first run, stores it in the
  database and prints it in the startup log on every start:

  ```text
  Agent token (stored in the database): 3f1c...
  ```

  Find it with `docker compose logs botthebuilder` (Docker) or in the terminal where
  `npm start` runs.

Setting `AGENT_TOKEN` later overrides the stored token. Check that a token
works:

```sh
curl -i -H "Authorization: Bearer $AGENT_TOKEN" http://127.0.0.1:8000/api/agent/next
```

## The Aider harness

BotTheBuilder can start an [Aider](https://aider.chat) container itself, so tickets
you move to To Do get worked on without you starting anything. This needs the
Docker Compose setup.

### Setting it up

Everything is done in the board; no file needs editing.

1. Open the board and choose your **project** in the list at the left. The
   list shows the git repositories that sit directly inside your projects
   folder, which by default is the folder that contains the BotTheBuilder folder.
   For a new project press **New Project** at the foot of the list and type a
   name: BotTheBuilder makes the folder there, with a README and a first
   commit on `main`, and switches to it.
2. Open **Settings** (the gear at the foot of the left panel, or the comma
   key), go to the **Models** pane and say which model to use, one of:
   - **A model on your own computer:** enter the address of your LLM server
     under **Local Model Server**, for example `http://localhost:8080`. BotTheBuilder
     detects the server and its model by itself; no model name or key is
     needed. See [Using a local model](#using-a-local-model).
   - **A hosted model:** enter the **Model** (for example `sonnet`) under
     "Other Models" and, under "API Keys and Provider Settings", add the key
     for your provider (for example `ANTHROPIC_API_KEY`).
3. Press **Save**. Create a ticket, move it to To Do, and the harness
   starts within a few seconds.

If your repository is not in the project list, it is not directly inside the
projects folder. Point the projects folder at the right place with
`HARNESS_PROJECTS_DIR` in `.env` (see below) and run `docker compose up -d`.

### Projects

Tickets belong to a project, and a project is a folder: one of the git
repositories in your projects folder.

- The board shows the tickets of **one project at a time**. Switch by
  clicking a project in the **Projects** list at the left; the number beside
  each says how many open tickets it has. Drag the list's right edge to make
  it wider or narrower, and minimise it with the button at its top, the key
  **[** or by dragging the edge far to the left: it then shows only the
  initials of each project. Width and state are remembered in your browser.
  In a window narrower than 900 pixels only the initials are shown.
- A new ticket, and tickets imported from CSV, go into the project that is on
  screen. A ticket's project can be changed later when you open the ticket.
- The harness works through the To Do tickets of **all** projects, most urgent
  first, and does each ticket in that ticket's own folder. Which project the
  board happens to show makes no difference to it.
- The settings (model, keys, time limit) are shared by all projects.
  A project can have its own **base branch**, **read-only context files**,
  **extra Aider arguments**, its own way of **delivery** and its own
  **pipeline**: open Settings (pane "This Project") or the Pipeline editor
  (the list "All Projects / Only ..." in its toolbar) while that project is
  on screen. What a project does not set, it takes from the shared settings.

### Using a local model

Aider can use an LLM that runs on your own machine instead of a hosted one.
Enter the server's address under **Local Model Server** in Settings (pane
"Models"), exactly as you would open it on this computer
(`http://localhost:<port>`), and press **Save**. Settings stays open on that
pane to show what was found.

- BotTheBuilder asks the server which models it has and shows what it found:
  "Detected an OpenAI-compatible server ... Aider will use: <model>". It
  recognises Ollama and anything with an OpenAI-compatible API (llama.cpp's
  `llama-server`, LM Studio, vLLM and others).
- If the server offers several models you can pick one; otherwise the first
  one it reports is used.
- The model is looked up again before every ticket, so if you load a
  different model the next ticket uses it.
- If the server is not running, tickets simply wait in To Do. The board says
  why, and work continues by itself once the server answers again. No ticket
  fails because the model was off.
- While a local LLM server is set, the **Model** field is ignored. Clear the
  address to go back to a hosted model.
- Sampling is left to your server. Aider normally forces temperature 0, which
  makes some reasoning models repeat themselves endlessly; with a local LLM
  server the harness tells Aider not to, so the temperature and other
  sampling settings you configured for the model on the server apply.
- Local models can be slow and may think at length: a single pipeline step
  can take several minutes. The **Log** shows the model writing as it goes,
  and refreshes by itself every 1.5 seconds while it is open.

`localhost` in the address means your computer; BotTheBuilder translates it for the
containers. On Docker Desktop (macOS, Windows) this works with a server that
listens on `127.0.0.1`. On Linux the server must also listen on the Docker
bridge address (for example start it with `--host 0.0.0.0`), because
containers cannot reach the host's loopback interface there.

### The pipeline

A ticket is not done in one go. It passes through a **pipeline** of steps, and
you define the steps. The built-in default is:

| # | Step | Kind | What it does |
| --- | --- | --- | --- |
| 1 | Plan | report | Reads the ticket and writes an implementation plan |
| 2 | Check the plan against the codebase | report | Checks that the plan fits the real code and conventions, and outputs the corrected final plan |
| 3 | Write the code | code | Implements the ticket following the plan |
| 4 | Review the code | report | Reviews the changes like a strict reviewer and lists findings |
| 5 | Fix the review findings | code | Fixes what the review found |
| 6 | Quality assurance | report | Checks every acceptance criterion; sends the ticket back to step 5 if one is not met |

- A **report** step asks the model for a written answer and changes nothing.
  A **code** step lets the model change the code.
- A **test** step uses no model: it runs a command you give it, for example
  your test suite, in the ticket's working copy. If the command fails, the
  ticket goes back to the last code step together with the command's output,
  and comes forward again once that step has fixed it. This puts a hard check
  into the loop instead of the model's opinion. The default pipeline has no
  test step, because the command depends on your project: add one after
  "Write the code" or "Fix the review findings" in the Pipeline editor. The
  command runs inside the harness container, so the tools it calls must be in
  that image; see "Test steps and the harness image" below.
- A **screenshot** step uses no model either: it starts your app in the
  ticket's working copy, opens the pages you name in a headless browser and
  attaches a picture of each to the ticket. You see what the change looks
  like without checking anything out, and the steps after it (quality
  assurance, say) are shown the pictures if the model accepts images. If the
  app does not come up, the ticket goes back to the last code step with what
  the app printed. See "Screenshot steps" below.
- **Every step runs in its own brand-new container** with no memory of the
  other steps. What a step produced is posted on the ticket as a comment
  ("Step 3/6 · Write the code ..."), and those comments plus the ticket's
  branch are all the next step is given. So the reviewer in step 4 really is a
  fresh pair of eyes, and you can read on the ticket what every step did.
- **A step can have its own model and its own coding tool.** In the Pipeline
  editor every report and code step has "Coding tool for this step" and
  "Model for this step". Both are lists: the first entry, "As in Settings",
  says what that currently is; below it are the models that can be meant
  (those your local LLM server offers, or the short names the step's coding
  tool knows for the providers you have a key for), and "Another model…"
  opens a field for any other name. A line under the lists explains the
  choice and warns if it cannot work, for example when a key is missing.
  Choose something else than "As in Settings" to plan with a cheap model and write the code with a strong one, or
  to have the review done by a different model than the one that wrote the
  code. See [Coding tools](#coding-tools).
- **General instructions** (under "Start" in the Pipeline editor) apply to every
  step: the model is given them first, then the step's own instructions. Write
  there what always holds (the role to take, the style to follow, the language
  to answer in) and keep each step's instructions for what only that step
  does.
- To change the steps, press **Pipeline** in the toolbar (or the key **P**):
  rename, reorder, add or remove steps, choose each step's kind and write its
  instructions. **Reset** brings the six above back. A single code step
  gives you the simple "just write it" behaviour.
- **A step can send the ticket back.** Every step after the first has
  requirements. If a step finds them unmet in a way it cannot fix itself, it
  sends the ticket back to the step before it, saying what must be done
  differently; that step runs again (fresh, as always) and the ticket comes
  forward again. For example, quality assurance finds an acceptance criterion
  unmet, sends the ticket back to "Fix the review findings", and checks again
  afterwards. This repeats until every step is satisfied, and only then does
  the ticket reach Review.
- **A step can ask you a question.** When a step cannot go on without a
  decision that neither the ticket nor the earlier steps contain, it asks
  instead of guessing. The question appears as a comment, the card says
  "needs your answer", and a line under the toolbar names the ticket.
  The harness sets that ticket aside and works on the next one. Reply with a
  comment and the same step runs again, with your answer. If your model asks
  too readily, switch this off in the Pipeline editor ("Steps may ask me a
  question", under "Start").
- **A rejection can name the step to start again from.** When you reject a
  ticket in Review you choose where the next round begins: the first step
  (plan and all), or a later one such as "Write the code" when only the code
  needs a fix.
- **There is a limit**, so a ticket cannot loop forever: by default a ticket
  may be sent back 3 times in total (set it in the Pipeline editor; 0 switches
  sending back off). When the limit is used up, a step that is still not
  satisfied lets the ticket move on, and it arrives in Review with a warning
  and a "not all steps satisfied" badge, so you see at once that it needs a
  closer look.
- More steps mean more model runs per ticket: six with the default pipeline,
  plus two or so for every send-back. **Timings** in the Pipeline editor shows
  what that costs you in practice: per step, how often it ran, how long it
  took, how many tokens and how much money it used, and how often it sent a
  ticket back, asked or failed. A step that
  takes long and never changes the outcome is a candidate for removal.
  With a slow local model, expect a ticket to take correspondingly longer.

#### The Pipeline editor, and pipelines that are not a straight line

**Pipeline** in the toolbar, or the key **P**, opens the editor in place of
the board; **Board** at its top left leads back. It shows the pipeline as it
runs: a block per step, from "Start" on the left to "Your Review" on the
right, with arrows for where a ticket goes. A block carries a symbol for the
kind of step, its number and name, and what does it.

- **Click a block** and its settings appear beside the blocks: name, kind,
  instructions or command, coding tool and model. Click "Start" for what
  applies to every step (general instructions, the limit of send-backs,
  whether steps may ask you).
- **Drag a block** onto a gap between two others to move it, or use "Move
  Left" and "Move Right" in its settings. A **+** in every gap adds a step
  there; it shows when the pointer is on the gap.
- **Steps side by side.** Drag a block onto another one, or press "+ Beside"
  under a column, and the two stand in one column: they run at the same time on the same
  code, each in a harness container of its own, and the ticket moves on when
  all of them are done. Use it for checks that do not depend on each other:
  a code review, a security review and the test suite, say. Only steps that
  do not change the code can share a column (report, test, screenshot); a
  code step always runs by itself.
- **Where a ticket goes next** is set per column, under "Where the Ticket
  Goes from Here":
  - *When satisfied* it goes to the next column, unless you choose a later
    one (the columns between are skipped) or the end.
  - *When not satisfied* it goes back to an earlier column chosen by rule
    (see below), unless you choose one yourself, earlier or later. A later one
    is how you say "if the review finds something, go on to the step that
    fixes it; if not, skip that step".
  - If one or more of the steps side by side are not satisfied, the ticket
    takes the "not satisfied" way once, when all of them have finished, with
    what each of them found.
- Solid arrows show the "satisfied" way and dashed red ones the "not
  satisfied" way; faint arrows are what happens anyway, strong ones what you
  chose. Blocks that still lack something are highlighted, and the list
  under the blocks says what.
- **Nothing changes for the harness until you press Save** (or Command-S;
  Control-S on other systems). While there are changes that are not saved,
  the toolbar says "Edited", and leaving the editor asks first.

Things to know:

- Going back to an earlier step is a send-back and counts against the limit;
  going on to a later step is not.
- Steps side by side need a harness container each, and share the setting
  "Tickets worked on at the same time". With that at 1 they are done one
  after the other; the editor says so. Raise it to have them overlap.
- With a local model on one machine, two model steps side by side share that
  model server and are not twice as fast. A test suite beside a review is
  where it pays.
- A pipeline has 1 to 12 steps. In the API a pipeline is still a list of
  steps: `parallel: true` puts a step beside the one before it, and
  `on_done` and `on_send_back` on the first step of a column say where the
  ticket goes (see `PipelineStep` in `/openapi.json`).

### Long tickets

Every step is given the ticket, the whole conversation on it and, for a report
step, the changes made so far. After a few rounds, or with a large change,
that is more than a model can take in, a local model with a small context
window first. Two things keep it in reach. Both are on by default and are set
under **Settings**, in the pane "Long Tickets".

**A summary of the conversation.** When the comments on a ticket would take
more than 30,000 characters in a prompt, the step's own model first writes a
summary of the older ones: the plan in force, what was done (files, functions
and variables by name), what was found wrong and whether it was fixed, and
what you asked for. From then on steps are given:

- the summary, in place of the older comments;
- what you (and GitHub) wrote in those comments, word for word, up to 2,000
  characters each: your instructions are never left to a summary alone;
- the newest comments in full, as many as fit into half the limit, the newest
  one always.

The summary is kept with the ticket and brought up to date when the
conversation has grown past the limit again. You still see every comment; the
ticket shows which of them the model now gets as a summary, lets you read the
summary, and has two buttons: **Summarise for the Model** asks for one at the
ticket's next step, however short the conversation, and **Discard the
summary** gives the model everything again. If the summary cannot be written
(the model fails, or writes one no shorter than what it stands for), the step
is done with the whole conversation.

**A long diff in parts, with an index.** A report step is shown up to 20,000
characters of the ticket's diff at once. A longer one used to be cut off
there. Now it is broken into parts of that size: at the borders between files
where possible, between the hunks of a file that is too long, inside a hunk
that is too long (the next piece says at which line it goes on). With it goes
an index that says for every part:

- which files and lines it holds;
- which functions, classes and variables it defines, changes inside of, or
  removes;
- which names it uses that another part defines, with that part's number and
  the defining line itself;
- which functions it calls that the ticket does not change.

Aider reads the parts one after the other, each together with the index and
its notes on the parts before, and writes notes on it; after the last part it
writes the step's result from the notes. The result says how many parts were
read. Claude Code and an agent command of your own read files themselves, so
they are given the index and the command for the diff instead. A code step is
given the index of what was changed so far (not the diff: it works in the
files), which also makes Aider open those files.

Things to know:

- It costs model calls: one per part and one for the result, and one or more
  for a summary. A review of a diff in three parts takes about four times as
  long as one of a short diff.
- At most 8 parts are read. What lies beyond is indexed but not read, and the
  result names the files it does not cover. Raise the number of parts, or
  have smaller tickets.
- The index is made by recognising definitions and calls on the changed lines
  (JavaScript and TypeScript, Python, Go, Rust, and constants and classes in
  most languages). It is a guide to what is where, not an analysis of the
  code: it can miss a definition written in an unusual way, and it counts as
  a call whatever stands in front of a bracket.
- The limits are in characters, about four to a token. For a local model with
  a small context window, lower them (4,000 is the least).
- With "parts" set to 0 a long diff is cut off as before; with the summary
  limit set to 0 nothing is summarised unless you ask for it on a ticket.

### Coding tools

A report or code step is done by a coding tool, which talks to the model.
Which one is set in Settings (**Coding tool**, pane "General") and can be different for a
single step (Pipeline editor, "Coding tool for this step").

| Tool | How it works | What it needs |
| --- | --- | --- |
| **Aider** (default) | The model is given the ticket and answers once: a report, or the changes, which Aider applies and commits. Works with every model Aider supports, including a local LLM server | Nothing: it is in the harness image |
| **Claude Code** | An agent: it reads the files it needs by itself, changes them, runs commands such as your tests and tries again until it is done. Usually better at getting a change right the first time, and slower and more expensive per step | Claude Code in the harness image (below) and `ANTHROPIC_API_KEY` under "API Keys and Provider Settings" |
| **The agent command of this machine** | Any other agent you can start with a command | `HARNESS_AGENT_CMD` in `.env` (below) |

- **Adding Claude Code to the harness image:** put `HARNESS_CLAUDE_CODE=latest`
  (or a version number) into `.env` and run `docker compose up -d --build`.
  The image is then built with `npm install -g @anthropic-ai/claude-code`.
  A step that names Claude Code while it is not in the image fails with a
  comment that says so.
- **What Claude Code may do:** it runs with `--print` (no questions, the
  prompt on standard input) and an explicit list of tools: a report step may
  only read (`Read`, `Glob`, `Grep`); a code step may also edit files and run
  shell commands (`Edit`, `Write`, `Bash`, with `--permission-mode
  acceptEdits`). It is never started with `--dangerously-skip-permissions`.
  What it changed is committed by the harness. Its log shows what it wrote and
  which tools it used.
- **The model:** the **Model** of the settings, or of the step, is passed to
  whichever tool does the step (`--model`). Names differ between tools: for
  Claude Code use Anthropic's names or aliases (`sonnet`, `opus`). A local LLM
  server is used by Aider only; with one configured, a step's own model is the
  name of a model of that server, and a step done with Claude Code that names
  no model runs with Claude Code's own default. The Pipeline editor lists the
  names that fit each case. `ANTHROPIC_...` and `CLAUDE_CODE_...`
  variables can be stored with the API keys, for example `ANTHROPIC_BASE_URL`
  for a gateway.
- **Your own agent command:** `HARNESS_AGENT_CMD` is run in the ticket's
  working copy (the program must be in the harness image). It gets the prompt
  on standard input and in the file `$HARNESS_PROMPT_FILE`, the kind of step
  in `$HARNESS_STEP_KIND` (`analyse` or `code`) and the model in
  `$HARNESS_STEP_MODEL`. Its answer is what it writes to
  `$HARNESS_ANSWER_FILE`, or everything it prints if it writes no such file.
  Changes it leaves in the working copy are committed by the harness; exit
  code 0 means it finished.
- Whatever the tool, the rules of the pipeline are the same: one step per
  fresh container, the same instructions, verdict lines, questions and
  follow-up suggestions, and the same time limit and runaway guard.

### Cost and budgets

Every harness run notes what it used: the tokens sent to the model and
received from it, and what that cost.

- **Where you see it:** in a ticket on the tab "Work" under "Harness Runs"
  (per run, and summed up for the ticket), and under **Pipeline**,
  **Timings** (per step, per model, and in all).
- **Where the numbers come from:** Aider prints them after each reply of the
  model, and Claude Code reports them at the end of its run; the harness
  passes them on. The cost is the coding tool's own estimate from the model's
  list price. A model on your own computer has no price, so it shows tokens
  only. A command of your own (`HARNESS_AGENT_CMD`) can report its usage by
  writing `{"tokens_sent": n, "tokens_received": n, "cost_usd": x}` to the
  file `$HARNESS_USAGE_FILE`.
- **Budget per ticket** (Settings, pane "Budgets", in US dollars and/or tokens; 0 = no
  limit): what the work on one ticket may use from the moment the harness
  takes it until it hands it over. When a run ends and the ticket has reached
  its budget, the ticket is put **on hold**: it stays In Progress with an "on
  hold" badge and a comment that says why, and the harness goes on with other
  tickets. Open it and press **Resume** to allow the same amount once more,
  or move it yourself. A ticket you reject starts with a fresh budget when it
  is taken again.
- **Budget per 24 hours:** what all tickets together may use. Once the runs
  started in the last 24 hours have used that much, nothing new is started,
  not even with Start; the board says so. Work goes on by itself when enough
  of those runs are older than 24 hours, or when you raise the budget.
- Budgets are checked between runs, when the numbers are in. A run that is
  under way is never cut off, so a budget can be overshot by one step.

### From a goal to tickets

Writing good tickets is most of the work of using an agent. **Plan
Tickets…** in the More menu (**···**) of the toolbar does the first draft:

1. Describe the goal in your own words: a feature, a specification, a list of
   wishes.
2. BotTheBuilder starts a harness container in the project's folder, ahead of
   waiting tickets and also with "Start automatically" off. The coding tool
   from the settings reads the repository and writes up to 12 tickets, each with a
   description that names the files concerned, acceptance criteria, a
   priority, and which of the other tickets have to be done first. It changes
   nothing.
3. The proposal appears in the same sheet. Untick the tickets you do not
   want and press **Create the Ticked Tickets**: they become Backlog tickets of
   the project, and "Blocked by" is filled in from the proposed order, so the
   agent later takes them in a sensible sequence (and, with several tickets
   at a time, only works side by side on tickets that do not build on each
   other).

Nothing is a ticket until you create it, and Backlog is where they land: you
still read, edit and release them. If no usable proposal comes of a goal (the
model wrote no list, the run failed), the sheet says why and offers to try
again.

**Tickets that say too little.** An agent knows nothing but the ticket. A
card in Backlog or To Do gets a "needs detail" badge when its description is
shorter than a sentence or it has no acceptance criteria. With the setting
"Only take tickets that say enough", the harness leaves such
tickets in To Do until you have filled them in, and the yellow line names
them.

### Pull requests on GitHub

By default everything stays on your machine: work is merged in your folder
when you approve it. If the project lives on GitHub and you would rather
review there, switch **Delivery of approved work** to "Open a pull
request", for all projects in the pane "GitHub" of Settings or for one
project in the pane "This Project", and store a **GitHub token** in the pane
"GitHub".

- **When a ticket is ready for review**, its branch is pushed to the
  repository's remote `origin` and a pull request is opened against the base
  branch, with the ticket's description and acceptance criteria. The card
  shows `PR #12`, and the ticket links to it.
- **Checks.** About once a minute BotTheBuilder asks GitHub how the pull
  request's checks stand and shows it on the card: running, passing, failing
  (with the names of the failing ones). With "Send failed checks back to
  the agent" switched on, failing checks
  reject the ticket by themselves, once per commit, with what failed as the
  comment; the agent fixes the code and the same pull request gets the new
  commits.
- **Review on GitHub.** A review that requests changes rejects the ticket:
  the reviewer's text and their comments on lines become the rejection
  comment, and the agent works on them. You can also reject on the board as
  before.
- **Merging.** Move the ticket to Done and the pull request is merged on
  GitHub; if GitHub refuses (conflicts, required checks), the ticket stays in
  Review and you are told why. Or merge on GitHub, and the ticket moves to
  Done by itself. Either way your folder is not touched: pull the base branch
  to get the work.
- **Issues.** "Import Issues" in the pane "This Project" of Settings creates a
  Backlog ticket for every open issue that has none yet. A pull request
  opened for such a ticket closes the issue when it is merged.
- **The token** needs to read and write the code and the pull requests of the
  repositories concerned, and to read issues for the import: a fine-grained
  personal access token with "Contents" and "Pull requests" set to read and
  write and "Issues" to read is enough. It is stored unencrypted in the
  tool's database like the API keys, is never shown again, and is handed only
  to the short-lived container that pushes; the agent never gets it. That
  container runs no hook of the repository and follows none of its git
  settings, so nothing the agent's code left in the repository can pick the
  token up or send the push elsewhere.
- **What leaves your machine:** the ticket's branch (to your own repository),
  and the ticket's title, description and acceptance criteria as the pull
  request's text. Only the ticket's own `botthebuilder/` branch is ever
  pushed, and only to the repository's own `origin`, which must be on
  GitHub.
- If the push or the pull request fails (no remote, a token without rights,
  a connection that stalls: the push is given up after ten minutes at the
  latest), the ticket says why in a comment, and "Open Pull Request" in the ticket
  (tab "Work") tries again. That button also publishes a ticket of a project that
  otherwise merges locally.
- For a GitHub Enterprise server, set `HARNESS_GITHUB_URL` and
  `GITHUB_API_URL` in `.env`.

### Lessons and replays

**Lessons.** A rejection comment is read once, by the steps of that one
ticket. A lesson stays. When you reject a ticket you can fill in "A lesson
for later tickets": the rule behind the rejection, in a sentence ("Every new
route has a test"). It is kept for the ticket's project and put into the
prompt of every report and code step of every ticket of that project from
then on, right after your general instructions.

- **Lessons** in the More menu (**···**) of the toolbar lists them for the
  project on screen: add, reword and remove them there.
- The agent can propose lessons too. When it had to correct something
  because its work was rejected or sent back, and thinks the correction is a
  general rule, it says so; the proposal shows up under **Lessons** (the
  menu item then says how many are new, and the More button carries a dot)
  and counts for nothing until you press **Keep**. What you discard is not proposed again.
- A project can have 30 lessons in force. All of them are read at every
  step, so a few sharp ones do more than many vague ones; fold repeating
  ones into your conventions file.

**Replays.** To find out whether another model, another coding tool or a
changed pipeline does a ticket better, open a ticket that is in Review or
Done and use **Replay This Ticket** on its tab "Work": choose a tool and a model (or neither,
to replay with the pipeline as it is now) and a copy appears in Backlog. It
has the same text and attached files, and is done with the tool and model
you chose in every step, whatever the pipeline says. Move it to To Do like
any ticket. Both tickets then show a table that puts them side by side:
which models did the work, the number of runs, the time, how often a step
sent the ticket back, tokens and cost. The work itself you compare by
reading the two tickets' changes.

- A replay has its own branch, started from the base branch. Replay before
  you move the original to Done, or the copy starts from the original's
  result; and approve only one of the two.
- "Model for this ticket" works on any ticket, not only replays: the fields
  `run_model` and `run_tool` can be set through the API.

### Running unattended

The harness is meant to be left alone, overnight for example. What it does
when something goes wrong:

| What happened | What the harness does |
| --- | --- |
| A step failed for the ticket's own reasons | Comments on the ticket, puts it on hold, goes on with other tickets. **Resume** in the ticket tries the step again |
| A run ended without an error but did not complete its step | The same: the ticket is on hold, the others go on |
| A harness container hangs: it is still running after three times the time limit per step plus ten minutes | Stops the container and puts the ticket on hold, with the reason; the others go on. With several containers at work, the ticket is put on hold at once and the container is stopped when the others are through |
| The model provider had trouble (too many requests, overloaded, no connection, a 5xx answer) | Waits and tries the step again by itself: after 1 minute, then 5, 15, 30 and 60, as often as **Settings** (pane "Notifications") allows (default 2). Nothing else is started during the wait, since the provider is the same for every ticket. **Start** tries at once. When the tries are used up, the ticket is put on hold |
| A ticket used up its budget | Puts it on hold; see [Cost and budgets](#cost-and-budgets) |
| The budget for 24 hours is used up | Starts nothing until earlier runs are older than 24 hours |
| Three runs in a row failed | Stops everything until you press **Start**: that many failures on different tickets mean the setup is wrong (the model, a key), not the tickets |
| The board is restarted while a step runs (an update with `docker compose up -d --build`) | The harness waits for it: for up to five minutes it asks again every few seconds, then carries on as if nothing had happened. Only if the board stays away longer does the run end, and the step is tried again later like after trouble at the model provider |
| The setup is wrong for certain (no repository, base branch missing, a wrong agent token) | Stops everything until you press **Start** |
| You pressed **Stop** | Stays stopped until you press **Start** |
| A step asks you a question | Sets the ticket aside until you answer in a comment |

- **Notifications.** In the pane "Notifications" of Settings, enter an
  address under "Send a message to" and switch on what you want to hear about:
  a question, a ticket ready for review, a ticket put on hold, the harness
  having stopped. BotTheBuilder then sends an HTTP POST with a JSON body to
  that address: `{"event": "hold", "title": "BotTheBuilder", "message":
  "Ticket #7 is on hold. ...", "text": "BotTheBuilder: Ticket #7 ...",
  "ticket": {"id": 7, "title": "...", "project": "..."}}`. Any service that
  accepts such a request works; chat services that take "incoming webhooks"
  read the `text` field. **Send a Test Message** checks the address. The
  address is stored like a key: it is never shown again. This is the one
  place where the tool sends something to the outside by itself, and it sends
  ticket titles and the reason, never code.
- **Notifications in the browser.** "Notify Me in This Browser" in the same
  place shows a notification on your computer, as long as the board is open
  in a tab. Nothing leaves the machine for it.

### Attachments and models that can see

You can attach images (PNG, JPEG, GIF, WebP) and videos (MP4, MOV, WebM) to a
ticket: open the ticket and press **Add…** under "Attachments", paste a
screenshot, or drop files onto the inspector.

- **Images reach the model.** Every pipeline step of the ticket is given the
  attached images along with the ticket text, if the model accepts images.
  The files are placed next to the harness's working copy, not in it, so they
  never end up in your repository.
- **Whether a model accepts images is found out for you.** For a local LLM
  server, BotTheBuilder asks the server (llama.cpp and Ollama both say so);
  Settings shows the answer. For a hosted model, Aider knows. The setting
  **Images attached to tickets** lets you override this: "Always show to the
  model" for a local server that does not report it, "Never show to the
  model" to keep images away from it.
- **A model that cannot see is told so.** Its instructions name the
  attachments it is not shown and tell it not to guess what they contain.
- **Videos are for you, not for the model.** They are stored and play in the
  ticket, but Aider has no way to pass a video to a model, whatever the model
  supports.
- Limits: 20 MB per image, 100 MB per video, 10 attachments per ticket. The
  files are kept in the database, so the data volume is still the one thing
  to back up.

### Test steps and the harness image

A test step's command runs inside the harness container, in a fresh clone of
the project on the ticket's branch.

The harness image is built on your machine by `docker compose up -d --build`,
as `botthebuilder-harness:local` (see `Dockerfile.harness`). It is the Aider image
(`paulgauthier/aider-full`: Python 3, git, make, Aider) with **Node.js 26.13.1,
npm and pytest** added. So `npm test`, `node --test`, `pytest`,
`python3 -m unittest` and `make test` all work as commands of a test step.

- The first build copies Node.js into the Aider image and downloads pytest
  from PyPI, so it needs internet access and takes a moment; after that it is
  cached.
- A project's own packages are not in the image. A command such as
  `npm ci && npm test` or `pip install -q -r requirements.txt && pytest`
  installs them each time, which needs network access and time; a project
  without dependencies needs neither.
- **A download cache makes that fast.** Every step starts in a fresh
  container, so by default every `npm ci` fetches every package again. Switch
  on "Keep a download cache per project" in Settings and each project gets a
  Docker volume (`botthebuilder-cache-<project>`) that is mounted into its
  harness containers at `/cache`; npm, yarn, pnpm, pip, uv, Go and Cargo are
  pointed at it. The packages are still installed into the fresh working copy
  each time, only not downloaded again. The cache holds nothing but what
  those tools put there, is separate for every project, and is the one thing
  a harness container shares with the next; that is why it is a setting.
  Empty it with `docker volume rm botthebuilder-cache-<project>` while no
  harness runs. It needs the harness image built by this version (`docker
  compose up -d --build`); with an image of your own, create `/cache` there
  and give it to the user the harness runs as.
- If your command needs something else, write a Dockerfile that starts
  `FROM botthebuilder-harness:local` and adds it, build it, and set `HARNESS_IMAGE` in
  `.env` to its name.
- To build on another Aider image, set `HARNESS_BASE_IMAGE` in `.env`. To use
  the plain Aider image without Node.js, set
  `HARNESS_IMAGE=paulgauthier/aider-full:v0.86.2` (a version, not `latest`: see below).
- The Aider image is a fixed version (`paulgauthier/aider-full:v0.86.2`), so that a rebuild does not
  change Aider under the harness, which reads what Aider prints and writes.
  To move to a newer Aider, set `HARNESS_BASE_IMAGE` in `.env` to a newer
  version tag, run `docker compose up -d --build` and let one ticket run
  through all its steps; `.env.example` has the details, and how to name the
  image by digest.
- A command that cannot be started at all (exit code 126 or 127, "not found")
  does not send the ticket back: the harness stops with an error that says so,
  because repeating the code step would not help.
- A command that fails for any other reason sends the ticket back, as often as
  the send-back limit allows; after that the ticket moves on marked "not all
  steps satisfied".
- The command is one line, run with `sh -c`. It gets a minimal environment
  (`PATH`, `HOME`, `CI=1`, ...) without the agent token or your API keys, and
  has the time limit of a step.

### Screenshot steps

Add a step of kind **Screenshot** after a code step in the Pipeline editor
and give it:

- **the command that starts the app**, for example `npm start` or
  `python3 -m http.server 8000`. It runs in the ticket's working copy inside
  the harness container, with the same reduced environment as a test step,
  and is stopped as soon as the pictures are taken. Leave it empty if nothing
  has to be started.
- **the pages to show**: up to five addresses, each starting with
  `http://localhost` (the app runs inside the container).

The step waits up to 90 seconds for the first address to answer, then takes a
picture of each whole page at a width of 1280 pixels. The pictures appear in
the ticket's Attachments, marked as screenshots of that step, and the step's
comment lists them together with any errors the page logged in the browser's
console. A step that runs again replaces its own pictures; a ticket holds at
most eight.

- The browser is the Chromium that the Aider image brings along for
  Playwright, so the default harness image needs nothing added. With another
  image, either add Playwright and Chromium to it or set
  `HARNESS_SCREENSHOT_CMD` in `.env` to a command that is given an address
  and a file name and writes a PNG there.
- Pictures show how a page looks when it has loaded. They do not click or
  type; for behaviour, use a test step.
- The app can reach whatever the harness container can reach. If it needs a
  database or other services, start them in the command or stub them.

### What it does

- **One ticket at a time, one step per container.** The harness container
  is called `botthebuilder-harness`. A container is
  started for one ticket: the most urgent To Do ticket of any project, or the
  ticket already under way. It mounts that ticket's project folder, runs the
  ticket's next pipeline step and exits. BotTheBuilder then starts a new container
  for the next step. Only when a ticket has been handed over for review does
  the next ticket begin.
- **Or several tickets at a time, if you say so.** The setting **Tickets
  worked on at the same time** is 1 unless you change it. With 2 or more,
  that many tickets are under way at once, each in a harness container of its
  own (`botthebuilder-harness`, `botthebuilder-harness-2`, ...), each on its
  own branch and in its own copy of the repository, so they do not get in each
  other's way; tickets that build on each other should still be linked with
  "Blocked by". Every container uses your model at the same time: a local LLM
  server must be able to serve that many requests at once, and a hosted model
  costs correspondingly more per hour. If one container stops with an error,
  the others finish their step, and nothing new is started until you press
  **Start**. The Log lets you choose which container's output to read.
- **Every step starts 100% fresh.** Nothing is shared between steps or
  tickets: each container has a new filesystem, a new clone of the repository
  and a new Aider process with no chat history, cache or leftover files. (The
  one exception is the download cache for packages, if you switch it on.) A
  step sees only the ticket, its comments and the ticket's branch.
- **Starts and stops by itself.** A container is started whenever there is a
  step to run and none is running. Switch off **Start automatically** (behind
  the harness button of the toolbar) to start each one by hand.
- **Work in progress never touches your files.** Aider works in a private
  copy of the repository. While a ticket is being worked on and reviewed, its
  changes live on a branch named `botthebuilder/<ticket id>-<title>` in that repository
  (the title the ticket had when the work began: renaming it later does not
  move the work to another branch),
  based on the branch you had checked out when the harness started (or the
  base branch from the settings). A ticket's own branch is never taken as
  that base: if you have one checked out to try it, the base is `main`, or
  `master` if there is no `main`; with neither, set the base branch in
  Settings.
- **Done means delivered.** When you move a ticket to Done, its branch is
  merged into that base branch, and the files appear in the project folder.
  If the merge would overwrite changes you have not committed, or conflicts
  with what is on the base branch, nothing is changed, the ticket stays in
  Review and you are told why. For a conflict the board asks whether to send
  the ticket back to the agent ("Send Back"), which then merges the base branch into the
  ticket's branch and resolves the conflicts. Afterwards the ticket's branch
  is removed.
  You can switch this off in Settings ("Merge when a ticket is Done") and merge yourself. Nothing is
  pushed to a remote, unless you choose delivery by pull request; see
  [Pull requests on GitHub](#pull-requests-on-github).
- **A ticket's branch is kept up to date.** Before a step changes code, the
  harness merges the base branch into the ticket's branch if the base branch
  has moved on. Conflicts are handed to the model to resolve in that step; if
  it leaves any, the step fails and nothing is pushed.
- **Rejected tickets go through the pipeline again**, on the same branch,
  with your rejection comment and the earlier history given to every step.
- **A step that fails sets its ticket aside, and the rest goes on.** If a
  step fails (the coding tool fails or times out, the model gets stuck
  repeating itself or writes endlessly, a report step writes no answer, or
  the first code step leaves the ticket's branch without any change), the harness comments on the ticket,
  leaves it In Progress at that step and puts it **on hold**. It is not tried
  again until you press **Resume** in the ticket, so a broken ticket cannot be
  retried in a loop at your cost; meanwhile the harness works on the other
  tickets. See [Running unattended](#running-unattended).

How to use it day to day is described in the
[user guide](docs/USER_GUIDE.md#letting-aider-do-the-work).

### Settings

**In the board**: **Settings**, opened with the gear at the foot of the left
panel, **Settings…** in the More menu, **Harness Settings…** behind the
harness button of the toolbar, or the comma key. It is one window with a pane per subject (General,
Models, Budgets, GitHub, Notifications, Long Tickets and, while a project is
on screen, This Project). One **Save** saves all panes and closes the window;
**Cancel** closes it without saving. Adding or removing an API key and
"Import Issues" take effect at once. The settings are stored in the tool's
database and apply to work that starts from then on.

| Setting | Meaning |
| --- | --- |
| *(project)* | Not a setting any more: each ticket is worked on in its own project's folder. Choose the project in the list at the left |
| Local Model Server: Address | Address of an LLM server on your computer or network. Its model is detected and used; see [Using a local model](#using-a-local-model) |
| Model on that server | Which of the server's models to use; "Automatic" takes the first it reports |
| Model | The model, for example `sonnet`, when no local LLM server is set. A pipeline step can name its own |
| Coding tool | What report and code steps are done with: Aider (default), Claude Code, or the agent command of this machine. A pipeline step can name its own; see [Coding tools](#coding-tools) |
| Time limit per step | Minutes one pipeline step may take before it is stopped, together with everything it started; default 60. It is one limit for the whole step, however often the step calls its coding tool. A container that is still running after three times this plus ten minutes is stopped from outside, and its ticket put on hold |
| Delivery of approved work | Merge the ticket's branch in the project folder on Done (default), or open a pull request on GitHub when a ticket is ready for review. A project can have its own. See [Pull requests on GitHub](#pull-requests-on-github) |
| GitHub token | For pull requests and the import of issues. Stored like a key, never shown again |
| Send failed checks back to the agent | With pull requests: failing checks reject the ticket by themselves. Off by default |
| Keep a download cache per project | Harness containers get a Docker volume of their project in which package managers keep what they downloaded. Off by default. See "Test steps and the harness image" |
| Summarise for the model beyond | Characters of conversation after which a ticket's older comments are given to the model as a summary; default 30000, 0 for never. See [Long tickets](#long-tickets) |
| Show a report step at once | How much of a ticket's diff a report step reads in one go; default 20000 |
| Read longer changes in up to | Parts. Default 8; 0 cuts a longer diff off instead |
| Only take tickets that say enough | The harness leaves To Do tickets alone that have next to no description or no acceptance criteria. Off by default |
| Try again when the model provider had trouble | How often a step is tried again by itself when the model provider had trouble; default 2, 0 for never. See [Running unattended](#running-unattended) |
| Send a message to, and the events | An address that is sent a message when a ticket needs you, and which events are worth one. Stored like a key, never shown again |
| Budgets | Per ticket and per 24 hours, each in US dollars and in tokens; 0 means no limit. See [Cost and budgets](#cost-and-budgets) |
| Tickets worked on at the same time | How many tickets are under way at once, each in a harness container of its own. Default 1: one after the other. At most `HARNESS_MAX_PARALLEL` (see below) |
| Base branch | Branch that new ticket branches start from and approved work is merged into; empty means the branch checked out in the repository (while that is a ticket's `botthebuilder/` branch: `main`, else `master`) |
| Read-only context files | Comma-separated files given to Aider as read-only context if they exist; default `docs/CONVENTIONS.md` |
| Extra Aider arguments | For example `--test-cmd "npm test" --auto-test` |
| Merge when a ticket is Done | Moving a ticket to Done merges its branch into the base branch, so the files appear in the project folder. On by default |
| API Keys and Provider Settings | Variables ending in `_API_KEY`, `_API_BASE` or `_API_VERSION`, any Aider option as `AIDER_...`, and settings of Claude Code as `ANTHROPIC_...` or `CLAUDE_CODE_...`. A stored key is never shown again; it can only be replaced or removed |

**In `.env` on this machine only.** These decide what the harness container
is and what it can reach, so they cannot be changed from the board. Run
`docker compose up -d` after changing them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HARNESS_PROJECTS_DIR` | the folder containing the BotTheBuilder folder | The projects folder. The board offers the git repositories directly inside it and the harness can never be pointed anywhere else |
| `HARNESS_REPO` | not set | Pins one repository by absolute path (it may lie outside the projects folder). Used while no repository is chosen in the board |
| `HARNESS_IMAGE` | `botthebuilder-harness:local` | Image of the harness container. The default is built by `docker compose` from `Dockerfile.harness`: the Aider image plus Node.js and npm. Any other image needs `python3`, `git` and `aider` on its PATH and is pulled on first use if missing |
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
| `HARNESS_MAX_PARALLEL` | `8` | The most harness containers that may run side by side (1 to 16). It is only the ceiling: how many tickets are worked on at a time is the board setting above, which starts at 1 |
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

### What runs, and with which rights

`docker compose up` now starts two services, and builds a third image:

- `harness-image` is not a running service. It only builds `botthebuilder-harness:local`,
  the image the harness container is created from; its own container exits at
  once.
- `botthebuilder`, the board. Unchanged: no Docker socket, read-only, no privileges.
- `harness-launcher`, a small sidecar that holds the Docker socket. It accepts
  requests only from `botthebuilder` over a private network and can only start, stop
  and inspect the harness containers (`botthebuilder-harness`, and
  `botthebuilder-harness-2` and so on up to `HARNESS_MAX_PARALLEL` of them
  when several tickets are worked on at a time), plus run a short-lived helper
  container without network that creates a new repository
  (`botthebuilder-repo-init`), merges an approved ticket's branch (`botthebuilder-repo-merge`) or
  reads what a ticket's branch changes (`botthebuilder-repo-diff`, repository mounted
  read-only). One more helper has a network, because it has to reach GitHub:
  `botthebuilder-repo-push` pushes a ticket's branch for a pull request, with
  the repository mounted read-only.
  A new repository is always a new folder inside the projects folder, and a
  merge only ever takes a ticket's own `botthebuilder/` branch into the base branch of
  its repository. The board can tell it which
  repository to use, but only by name and only among the git repositories
  directly inside the projects folder; it refuses any other path. Image, user,
  command and network come from its own configuration. It publishes no port.

The harness containers are created by the launcher, not by Compose, so
`docker compose down` does not remove them. Press **Stop** first, or remove
them with `docker rm -f botthebuilder-harness` (and `botthebuilder-harness-2`
and so on, if you let several tickets be worked on at a time).

A harness container may have at most 4096 processes at a time, so that code
which keeps starting processes cannot take the machine down. Memory and
processors are not limited unless you set `HARNESS_MEMORY` and `HARNESS_CPUS`
in `.env`.

The harness container gets read-write access to the chosen repository (to
deliver branches) and your model credentials, and the ticket text and
repository content are sent to the model provider you configured (with a
local LLM server, they stay on your machine). API keys
entered in the board are stored unencrypted in the tool's database (the
`botthebuilder-data` volume). See the security model
in [docs/TECHNICAL.md](docs/TECHNICAL.md#security-model).

## Connecting your own agent container

Instead of the built-in harness, or next to it, any agent that follows
[AGENT_API.md](AGENT_API.md) can work the board.

`docker compose up` creates a Docker network named `agent-net`. A container on
that network reaches the API at `http://botthebuilder:8000`; nothing is published to
the LAN for it.

With `docker run`:

```sh
docker run --rm -it --network agent-net \
  -e AGENT_TOKEN=<token> -e BOTTHEBUILDER_URL=http://botthebuilder:8000 \
  your-agent-image
```

In the agent's own compose file, as an external network:

```yaml
services:
  agent:
    image: your-agent-image
    environment:
      AGENT_TOKEN: ${AGENT_TOKEN}
    networks:
      - agent-net

networks:
  agent-net:
    external: true
```

The network exists while BotTheBuilder is up, so start BotTheBuilder first.

Give the agent its instructions, [AGENT_API.md](AGENT_API.md), for example by
loading them at the start of each run:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" http://botthebuilder:8000/api/agent/instructions
```

Note: the agent token opens the `/api/agent` endpoints only. The human's
endpoints (`/api/items` and the rest) are reachable from `agent-net` too, but
they answer only to [the board key](#the-board-key), which agents are not
given. See the security model in
[docs/TECHNICAL.md](docs/TECHNICAL.md#security-model).

## Importing tickets in bulk

Choose **Import CSV…** in the More menu (**···**) of the toolbar and paste CSV
text; every row becomes a ticket in Backlog. The first line names the columns: `title` (required),
`description`, `acceptance_criteria`, `priority`. Details are in the
[user guide](docs/USER_GUIDE.md#importing-many-items-at-once).

The same import is available over the API, as text in a JSON body:

```sh
curl -s -X POST -H 'Content-Type: application/json' -H "X-Board-Key: $BOARD_KEY" \
  -d '{"csv": "title,priority\nAdd CSV export,1\nFix login redirect,2\n"}' \
  http://127.0.0.1:8000/api/items/import
```

## API

- Interactive reference: <http://127.0.0.1:8000/docs>
- OpenAPI document: <http://127.0.0.1:8000/openapi.json> ([openapi.json](openapi.json))
- Health check: `GET /healthz`

## Development

```sh
scripts/check.sh  # every check, in a container: needs only Docker
npm run check     # the same with the Node.js on this computer
npm test          # node:test suite alone
npm run smoke     # the click-through of the page alone
npm run codemap   # regenerate the generated section of docs/CODEMAP.md
```

`scripts/ui-smoke.mjs` runs the page's script on a simulated page (jsdom, a
development dependency) against the real server and clicks through it (the
left panel, the board with its menus, the inspector, the keyboard shortcuts,
Settings and the Pipeline editor). It finds handlers that throw and clicks
that land wrongly, not how the page looks. The checks also run on GitHub for
every push and pull request.

## Documentation

| File | For | Content |
| --- | --- | --- |
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | The human programmer | Using the board, reviewing, troubleshooting |
| [AGENT_API.md](AGENT_API.md) | The coding agent | The loop to follow, curl examples, what is not allowed |
| [docs/TECHNICAL.md](docs/TECHNICAL.md) | Developers | Architecture, data model, workflow, security, deployment |
| [docs/CODEMAP.md](docs/CODEMAP.md) | Developers and agents | What every file does and where each rule is enforced |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | Developers and agents | Documentation rules, code style, commands, layout |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | Everyone | One entry per completed ticket |
