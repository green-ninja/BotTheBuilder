# User guide

For the human programmer. This is how you hand work to the coding agent and
check what comes back. Installing the tool and the variables in `.env` are in
the [README](../README.md).

## Contents

- **First steps:** [The idea](#the-idea),
  [Opening the board](#opening-the-board) and
  [the board key](#the-board-key),
  [A tour of the screen](#a-tour-of-the-screen), [Projects](#projects).
- **Tickets:** [Creating a ticket](#creating-a-ticket),
  [Attaching images and videos](#attaching-images-and-videos),
  [Importing many tickets at once](#importing-many-tickets-at-once),
  [Grooming](#grooming-getting-a-ticket-ready),
  [Planning tickets from a goal](#planning-tickets-from-a-goal),
  [Which ticket the agent takes next](#which-ticket-the-agent-takes-next),
  [Tickets that depend on each other](#tickets-that-depend-on-each-other)
  and [starting on work that waits for review](#starting-on-work-that-waits-for-review),
  [Moving and ordering cards](#moving-and-ordering-cards),
  [Filtering the board](#filtering-the-board),
  [Editing and deleting](#editing-and-deleting), [Archiving](#archiving).
- **The harness:** [Letting Aider do the work](#letting-aider-do-the-work):
  [Setting it up](#setting-it-up),
  [Using a local model](#using-a-local-model),
  [What happens](#what-happens),
  [Several tickets at the same time](#several-tickets-at-the-same-time),
  [The pipeline](#the-pipeline), [Coding tools](#coding-tools),
  [Test steps and the harness image](#test-steps-and-the-harness-image),
  [Screenshot steps](#screenshot-steps), [Long tickets](#long-tickets),
  [Reviewing on GitHub instead](#reviewing-on-github-instead),
  [Where the work ends up](#where-the-work-ends-up),
  [The controls](#the-controls), [Running unattended](#running-unattended),
  [When a step fails](#when-a-step-fails),
  [Being told when you are needed](#being-told-when-you-are-needed),
  [Seeing where the time goes](#seeing-where-the-time-goes),
  [What it costs, and budgets](#what-it-costs-and-budgets), [Tips](#tips).
- **Working with the agent:** [Assignees](#assignees),
  [Following the agent's work](#following-the-agents-work),
  [When the agent asks you a question](#when-the-agent-asks-you-a-question),
  [Follow-up tickets the agent suggests](#follow-up-tickets-the-agent-suggests),
  [Reviewing](#reviewing) (what changed since the last review, approving,
  notes on lines, rejecting, lessons, replays),
  [Taking a ticket back from the agent](#taking-a-ticket-back-from-the-agent).
- **Running the tool:**
  [Keeping a copy of your data](#keeping-a-copy-of-your-data) and
  [upgrading](#upgrading),
  [What runs, and with which rights](#what-runs-and-with-which-rights),
  [Connecting your own agent](#connecting-your-own-agent),
  [Troubleshooting](#troubleshooting).

## The idea

You write tickets and decide which are ready. The agent takes ready tickets
one at a time, does the work and hands each one back for review. You approve
it or send it back with a comment. Nothing reaches Done without you.

| Column | What it means | Who moves tickets out |
| --- | --- | --- |
| Backlog | Ideas and drafts. The agent ignores this column. | You |
| To Do | Ready for the agent. | The agent (or you) |
| In Progress | The agent is working on it. | The agent (or you) |
| Review | The agent is finished and waits for you. | You |
| Done | Approved. | You |

You can move any card anywhere. The agent can only take a card from To Do and
hand it over to Review.

## Opening the board

Start the tool (the README has the quick start) and open
<http://127.0.0.1:8000>.

The first time in a browser, the board says it is locked and asks for its
key. That is on purpose: the agent's own programs can reach the board too,
and the key is what keeps them from approving their own work. The key is
printed when the tool starts. In the BotTheBuilder folder, run
`docker compose logs botthebuilder` and either open the link in the line
"Open the board with this link once per browser", or copy the key from the
line "Board key" into the sheet that asks for it. The browser then remembers
it for a year.

The board refreshes every few seconds, so cards move on their own when the
agent claims or submits something. You never need to reload.

### The board key

Everything the board does on your behalf (creating and moving tickets,
approving work, changing settings) goes through routes under `/api` that only
answer to the board key. The reason is that you are not the only one who can
reach the server: the agent's containers can too, and an agent that could
call those routes could approve its own work.

- If `BOARD_KEY` is set (in `.env`), that value is the key. It may contain
  any characters (a base64 value that ends in `=`, for example); the link in
  the log carries it encoded.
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
not passed to the launcher or to any harness container. The token is
described under "Connecting your own agent".

## A tour of the screen

The board is laid out like a Mac app: a panel at the left, a toolbar across
the top, the board in the middle and, when you open a ticket, an inspector at
the right. It is light or dark as your system is, and where the browser tells
(Safari does; Chrome uses its own blue) its accent colour is the one you chose
in System Settings. If you have asked your system for less transparency, more
contrast or less motion, the board follows.

- **The panel at the left:** the name BotTheBuilder at its top, and under
  **Projects** every project, the one whose tickets you are looking at
  highlighted. At its foot are **New Project**, to create one (see
  "Projects"), and a gear that opens **Settings**. You can make the panel
  wider or narrower, or minimise it; minimised, it shows the mark "B" and the
  initials of each project.
- **Toolbar:** across the top. From left to right:
  - the name of the project on screen and how many tickets it has;
  - the **harness** (when the Aider harness is available): a button with a
    coloured dot and what the harness is doing in a few words, then **Start**
    or **Stop**, whichever applies, and **Log**. A click on the first button
    shows more, the switch **Start automatically** and **Harness
    Settings…** (see "Letting Aider do the work");
  - **Pipeline** (the steps every ticket goes through), **Filters** (see
    "Filtering the board") and **More** (**···**);
  - at the right the **Search** field and **New Ticket**.
- **The More menu** (**···**): **Plan Tickets…** (see "Planning tickets from a
  goal"), **Suggestions** with their number, when the agent has proposed
  follow-up tickets for the project on screen (see "Follow-up tickets the
  agent suggests"), **Lessons** (see "Teaching the agent with a lesson"),
  **Archive Done Tickets…** while Done has tickets (it archives all of them
  at once, after asking), **Import CSV…** to create many tickets at once, **Download Backup** (a
  copy of the board's database; see "Keeping a copy of your data"),
  **API Documentation**, **Settings…** and **Keyboard Shortcuts**. A dot on
  the button means that suggestions or lessons the agent proposed are waiting
  for you.
- **Lines under the toolbar:** a yellow line when tickets are waiting for you
  or are not being picked up (see "The controls"), and a line that names the
  filters in force when the board does not show every ticket.
- **Board:** five columns, each with a coloured dot, its name and how many
  cards it holds, or for example "3 of 7" when filters hide some of them.
- **Card:** the title, a priority badge such as `P1`, and the ticket number.
  - A round badge with initials and a name, for example **AI aider**, is the
    **assignee**: the agent that took the ticket (see "Assignees").
  - A `step 3/6: ...` badge shows which pipeline step the card is on, and how
    often the ticket was sent back a step.
  - A green `merged` badge means the ticket's work has been merged into your
    main branch and is in the project folder.
  - An orange `not all steps satisfied` badge on a card in Review means the
    pipeline could not satisfy one of its steps (see "The pipeline").
  - A `next` badge in To Do marks the card the agent will take next.
  - A `builds on #3` badge in To Do, or `built on #3` once the agent has
    taken the card, means the ticket is started on top of work that still
    waits for your review (see "Starting on work that waits for review").
  - Cards in Review also show the docs checklist (see "Reviewing").
  - A card without a background, with a thin outline and an `archived` badge,
    is an archived ticket. You only see these when the **Show** filter
    includes archived tickets.
- **Inspector:** click a card to open the ticket in a pane at the right. It
  lies over the right of the board and of the toolbar; nothing under it
  moves, and the columns it covers are back when you close it. The card is
  outlined while its ticket is open. Close the inspector with the × at its
  top or the Escape key. See "The inspector"
  below.
- **Messages:** short notices appear at the top right. Those with a warning
  sign are errors, for example when a move was refused.

### The inspector

The ticket you opened has its number and column as a heading, its title as a
field of its own, and four tabs:

- **Details:** who the ticket is assigned to, then Status, Priority, Project
  and Blocked by, the Description, the Acceptance Criteria and the
  Attachments. For a ticket in Review the docs checklist and the box "Docs
  checked" come first.
- **Work:** what the agent did. **Changes** (the files the ticket's branch
  changes, and the diff), **Delivery** (whether the work is merged, or its
  pull request), **Harness Runs** (one line per run, each with its log) and
  **Replay**. Until an agent has worked on the ticket, the tab says that
  there is nothing yet.
- **Comments:** the conversation on the ticket, and the field to add to it.
  The tab shows how many comments there are. Comments are shown as the
  Markdown they are written in: headings, lists, `code`, code blocks, quotes,
  **bold**, *italic* and links (a link opens in a new tab). Nothing in a
  comment is ever run or taken as HTML.
- **Activity:** which agents took the ticket and when, and everything that
  happened to it.

At the foot of the inspector are **Delete…**, **Archive** and **Save**. A
ticket in Review also has **Reject…** and **Approve** there. A ticket on which
the agent waits for your answer, or that is on hold, opens on its Comments
tab; every other ticket opens on Details.

What you typed in a ticket is not thrown away without a word. If you changed
a field without saving, began a new ticket, or wrote a comment without
sending it, and then close the inspector, open another ticket, switch
project or open the pipeline editor, the board asks first; **Discard
Changes** throws it away, **Cancel** (also the Return key) takes you back to
it. The browser asks the same when you close or reload the page.

The inspector can be made wider or narrower: drag its left edge, or choose
the edge with the Tab key and use the left and right arrow keys. A double
click on the edge gives it its first width back. This browser remembers the
width.

### Menus, sheets and alerts

- **A right-click on a card** (or the menu key, with the card chosen) opens
  its menu: **Open**, **Move To** with the five columns (the one the ticket
  is in is ticked), **Archive** or **Unarchive**, and **Delete…**. An
  archived ticket does not move, so its menu has no columns. A click
  elsewhere or the Escape key closes a menu.
- **Sheets.** Settings, a log, the changes of a ticket, the lists of lessons
  and suggestions and every other window that opens in the middle of the
  screen close in three ways: their own Done or Cancel button, the Escape
  key, or a click on the dimmed area around them. Closing one this way saves
  nothing: what you typed and did not save is gone, the same as with Cancel.
  The sheet that asks for the board key is the exception; it only goes away
  with the key.
- **Alerts.** Before something that needs your word (deleting a ticket,
  removing an attachment, leaving the Pipeline editor with changes that are
  not saved) the board asks in a small window of its own, with **Cancel** at
  the left and the action at the right. If the action cannot be undone, its
  button is red and the Return key presses Cancel, so that a stray key press
  deletes nothing.

### Keyboard shortcuts

Single keys work whenever you are not typing in a field and no sheet is open.
Press **?** for this list on the board.

| Key | What it does |
| --- | --- |
| **N** | New ticket |
| **/** , or Command-F (Control-F on other systems) | Go to the Search field |
| Arrow keys | Move from ticket to ticket: up and down in a column, left and right to the next column that has tickets |
| Return | Open the ticket you moved to |
| Command-S (Control-S) | Save the open ticket, or the pipeline in the Pipeline editor. Works while you type |
| Command-Return (Control-Return) | Send the comment you are writing |
| **P** | Open the Pipeline editor, or go back to the board |
| **,** (comma) | Settings |
| **[** | Hide or show the project list |
| Escape | Close the open menu, or else the open ticket |
| **?** | The list of shortcuts |

## Projects

Every ticket belongs to a project. A project is a folder on your computer: one
of the git repositories in your projects folder. The board shows the tickets
of one project at a time. The projects folder is, unless it was set
otherwise, the folder that contains the BotTheBuilder folder, and the list
shows the git repositories that sit directly inside it.

- **Switching project:** click it in the **Projects** panel at the left. The
  board then shows that project's tickets and nothing else. The project on
  screen is highlighted. Next to each name you see how many open tickets it
  has.
- **Making the panel wider or narrower:** drag its right edge. (With the
  keyboard: move to the edge with Tab and press the left or right arrow key.)
- **Minimising the panel:** press the button at its top, press the key **[**,
  drag the edge far to the left, or double-click the edge. The panel shrinks
  to a narrow strip that shows only the initials of each project, such as
  "BT" for BotTheBuilder, each in its own colour. Rest the pointer on one to
  read its full name and ticket count; click it to switch. The same button or
  key opens the panel again at the width it had. Your browser remembers the
  width and whether it was minimised. In a window narrower than 900 pixels
  the panel is always minimised.
- **New tickets** go into the project on screen. So do tickets you import.
- **A new project:** press **New Project** at the foot of the panel (a
  **+** when it is minimised) and type a name (letters, digits,
  dots, hyphens and underscores, up to 64 characters, starting with a letter
  or digit). A new folder with that name appears in your projects folder. It
  is a git repository with a `README.md` and one first commit on the branch
  `main`, and the board switches to it. If something with that name already
  exists there, nothing happens to it and you are told so.
- **Moving a ticket to another project:** open the ticket, choose another
  **Project** on its Details tab and save. It disappears from this board and appears at the
  bottom of the same column in the other project. This is not possible while
  the ticket is In Progress.
- **Aider and projects:** the harness works through the To Do tickets of all
  your projects, most urgent first, one at a time unless you allow more in the
  settings, and does each ticket in that ticket's own folder. It does not matter which project the board is
  showing: you can look at one project while a ticket of another is being
  worked on.
- If a project's folder is deleted or renamed on your computer, its tickets
  are kept. The project stays in the list, marked "folder missing", and its
  tickets cannot be worked on until the folder is back.
- To get rid of a project you created, delete its folder yourself; the board
  cannot delete folders.
- **Settings and projects:** the model, the keys and the time limit are
  shared by all projects. A project can have its own base branch, read-only
  context files, extra Aider arguments, way of delivery and pipeline; see
  "Settings of one project" and "A pipeline for one project" below.
- If your project is not in the list, it is not directly inside the projects
  folder. Point the projects folder at the right place with
  `HARNESS_PROJECTS_DIR` in `.env` (see "Configuration" in the README) and
  run `docker compose up -d`.

## Creating a ticket

1. Click **New Ticket** in the toolbar, or press **N**. The inspector opens
   with the fields of a ticket and nothing else.
2. Enter a title. Add a description and acceptance criteria if you already know
   them. Both accept markdown, shown as you typed it.
3. Set the priority. Lower numbers are done sooner; `0` is the most urgent. The
   default is 3.
4. Add images or videos if they help (see "Attaching images and videos").
5. Click **Create**. The ticket appears at the bottom of Backlog, and stays
   open in the inspector.

## Attaching images and videos

A picture often says what words do not: a screenshot of the bug, a sketch of
the layout you want, a photo of an error message. Every ticket has an
**Attachments** section at the end of its Details tab.

- **Adding:** press **Add…** and choose files; or copy a
  screenshot and paste it (Ctrl+V or Cmd+V) while the ticket is open; or drag
  files from your file manager onto the inspector. On a new ticket the files
  are kept until you press **Create**; on an existing ticket they are stored
  at once.
- **What can be attached:** PNG, JPEG, GIF and WebP images up to 20 MB each,
  and MP4, MOV and WebM videos up to 100 MB each. At most ten files per
  ticket. Other kinds of files are refused.
- **Looking at them:** each attachment has a small preview; click it to open
  the file in a new tab. Videos play in the inspector.
- **Removing:** press **Remove** next to the attachment, and confirm.
- The card shows how many files a ticket has.

What the agent does with them:

- If the model accepts images, every pipeline step is shown the ticket's
  images together with its text. With a model on your own computer,
  BotTheBuilder asks your LLM server whether the model accepts images
  (llama.cpp and Ollama both say so) and tells you in **Settings**, pane
  "General", under **Images attached to tickets**. For a hosted model, Aider
  knows. The same setting lets you override this: "Always show to the model"
  for a local server that does not report it, "Never show to the model" to
  keep images away from it.
- If the model does not accept images, the steps are told that there are
  attachments they cannot see, so that they do not guess. Describe in words
  what matters in the picture.
- Videos are never shown to the model, even if your model could process
  them: Aider, which talks to the model, cannot send video. They are stored
  and play in the ticket. Attach a few screenshots of the important moments
  as well.
- The images are never added to your repository: the files are placed next
  to the harness's working copy, not in it.
- The files are kept in the board's database, so that one file is still the
  one thing to back up (see "Keeping a copy of your data").

## Importing many tickets at once

If you already have a list of tickets, for example in a spreadsheet, you can
create them all in one go.

1. Open the More menu (**···**) in the toolbar and choose **Import CSV…**.
2. Paste your list into the box. Either:
   - copy the cells straight from a spreadsheet (Excel, Google Sheets,
     Numbers), including the header row, or
   - paste CSV text.
3. Click **Import**. Every row becomes a ticket at the bottom of Backlog, in
   the order of your list.

The first line must name the columns. You can use these, in any order:

| Column | Required | Meaning |
| --- | --- | --- |
| `title` | yes | The ticket title, at most 200 characters |
| `description` | no | What to do |
| `acceptance_criteria` | no | The checks that define done |
| `priority` | no | A whole number, lower = sooner. Empty means 3 |

Capital letters and spaces in the column names are fine ("Acceptance
Criteria"). Other columns are not accepted; remove them before pasting.

Example:

```csv
title,description,acceptance_criteria,priority
Add CSV export,Users need to export the report table,"- Button on the report page
- File opens in Excel",1
Fix login redirect,"After login, the user lands on /undefined",,2
Update the footer year,,,
```

Rules for CSV text:

- Separate the columns with commas, semicolons or tabs. Use the same one in
  every line.
- If a value contains the separator or a line break, put the value in double
  quotes, as in the example. To write a double quote inside such a value,
  type it twice (`""`).
- Blank lines are ignored.
- You can import up to 1000 tickets at a time.

The import is all or nothing. If any line has a problem, nothing is created
and the box shows which lines to fix, for example "Line 3: title is required".
Correct them and click **Import** again; your text stays in the box.

Imported tickets are ordinary tickets: groom them and move them to To Do like any
other.

A script can import the same way, with the CSV as text in a JSON body and the
board key in a header:

```sh
curl -s -X POST -H 'Content-Type: application/json' -H "X-Board-Key: $BOARD_KEY" \
  -d '{"csv": "title,priority\nAdd CSV export,1\nFix login redirect,2\n"}' \
  http://127.0.0.1:8000/api/items/import
```

## Grooming: getting a ticket ready

The agent works from what the ticket says, so make it specific before you
release it.

1. Click the card in Backlog.
2. Write a clear **description**: what to build or fix, and any constraints.
3. Write **acceptance criteria**: a short list of checks that define done. This
   is what you will review against.
4. Set the **priority** and click **Save**.
5. Drag the card to **To Do**.

To take a ticket back before the agent starts, drag it from To Do to Backlog.

A card in Backlog or To Do that carries the badge **needs detail** has a
description shorter than a sentence, or no acceptance criteria. An agent
knows nothing but the ticket, so it would have to guess.
Hover over the badge to see which it is. If you would rather not have such
tickets worked on at all, switch on "Only take tickets that say enough" in
**Settings** (pane "General"): they then wait in To Do until you have
filled them in, and the yellow line under the toolbar names them.

## Planning tickets from a goal

You do not have to write every ticket yourself. Choose **Plan Tickets…** in
the More menu (**···**) of the toolbar (it is there when a project is chosen
and the harness is set up), describe what you want, and press **Propose
Tickets**.

- The agent starts within a few seconds: a harness container in the
  project's folder, ahead of waiting tickets and also while "Start
  automatically" is off. The coding tool from the settings reads the project
  and writes the tickets it would need: at most twelve, each with a
  description that names the files concerned, acceptance criteria, a
  priority, and the tickets that must be done before it. It changes nothing
  in the project. With a slow model this takes a few minutes; you can close
  the sheet and come back.
- The proposal then appears in the sheet. Read it. Untick what you do not
  want, and press **Create the Ticked Tickets**.
- The tickets land in **Backlog**, in the proposed order, with "Blocked by"
  filled in where one builds on another, so the agent later takes them in a
  sensible sequence (and, with several tickets at a time, only works side by
  side on tickets that do not build on each other). They are ordinary
  tickets from then on: edit them, reorder them, and drag them to To Do when
  you are happy. Nothing is a ticket until you create it.
- Each of these tickets normally waits until the ticket before it is Done,
  so a chain moves one ticket per review of yours. "Starting on work that
  waits for review" says how to let a chain run through without you.
- If nothing usable came of it, the sheet says why. **Try Again** repeats
  it; **Discard** drops it. Writing the goal more concretely usually helps
  more than trying again.
- A proposal you do not decide on stays in the sheet until you do.

A good goal says what should be possible afterwards and anything that must
not change. It does not need to say how: finding the files is the agent's
part.

## Which ticket the agent takes next

The agent always takes the To Do card with the lowest priority number. Among
cards with the same priority it takes the one highest in the column. The
`next` badge shows which card that is.

To change the order, edit a card's priority or drag cards up and down within
To Do.

A card that is **blocked** is passed over, however urgent it is; see the next
section.

## Tickets that depend on each other

Sometimes one ticket builds on another: the user interface needs the data
model first. The agent starts every ticket from the main branch, so work that
is still waiting in Review is not there yet. Tell the board about the
dependency and it keeps the order for you.

- Open the ticket that has to wait and fill in **Blocked by** with the
  numbers of the tickets it needs, for example `3, 5`, then **Save**. You can
  also fill it in when you create a ticket.
- The card shows **blocked by #3**. You can move it to To Do right away: it
  waits there, and the agent takes other tickets in the meantime.
- The ticket is released when every ticket it waits for is **Done**. Done is
  when the work is merged into the main branch, so the waiting ticket then
  starts from code that contains it. (If you switched "Merge when a ticket is
  Done" off in Settings, merge the branch yourself before the next ticket
  starts.)
- If a ticket it waits for is moved out of Done again, it is blocked again.
- To remove a dependency, empty the field and save. Deleting a ticket removes
  it from the "Blocked by" lists of the others.
- Tickets can wait for tickets of another project.
- The board refuses a circle (#3 waits for #5 and #5 for #3), because neither
  could ever start.
- You can still move a blocked ticket by hand; only the agent is held back.

### Starting on work that waits for review

A chain of tickets (#3, then #4 on top of it, then #5) normally moves one
ticket per visit of yours: #4 is not started until you have approved #3. If
you would rather find the whole chain waiting in Review, switch on **Start
tickets on work that waits for review** in **Settings** (pane "General").

- A ticket in To Do is then taken when every ticket it waits for is Done
  **or in Review**. Its card says `builds on #3` instead of `blocked by #3`.
- The agent starts the ticket's branch from your main branch and merges the
  branch of #3 into it, so the work of #3 is there to build on. Every step
  is told that this work belongs to another ticket: it is not to be redone,
  and not to be reported as the ticket's own.
- Once the ticket is taken, its card says `built on #3`. Under **Changes**
  and in the agent's summary you see only what the ticket itself changed:
  the work of #3 is on its branch, but it is left out.
- **Approve in order.** A ticket that is built on #3 cannot be moved to Done
  before #3 is: its branch holds the work of #3, and approving it would
  deliver work you have not approved. The board says so and leaves the
  ticket in Review. Once #3 is Done, the badge is gone.
- **If you reject #3,** what was built on it no longer fits. The board sends
  those tickets back to To Do by itself (the ones in Review and the ones
  the agent is working on, and what was built on them in turn), each with a
  comment that says why. They wait until #3 is in Review again and are then
  taken again at the step that writes the code, where the changed work of
  #3 is merged into their branch first; the steps after it (review, tests)
  run again. A ticket that had not got as far as writing code starts again
  where it was. This repeats the model runs of those steps, which is the
  price of not waiting for you.
- Only work that is worth building on counts: handed over by an agent, in
  the same project, with every pipeline step satisfied (a card marked "not
  all steps satisfied" releases nothing), and not archived. A ticket that
  waits for a ticket of another project waits until that one is Done.
- If two tickets it is built on changed the same lines, the ticket's code
  step finds a merge conflict and the model is asked to resolve it, as when
  your main branch has moved on.
- With delivery by pull request, the ticket's pull request is opened against
  your main branch and says which pull request it is built on. Until that
  one is merged, GitHub shows its commits in this one too. Merge them in
  order.
- Deleting a ticket that others were built on leaves its work on their
  branches, from then on as part of their own.
- Switching the setting off later holds back what has not been started.
  What has been started goes on.

## Letting Aider do the work

BotTheBuilder can run the agent for you: an [Aider](https://aider.chat)
"harness" that picks up To Do tickets by itself. If the toolbar shows the
harness (a button with a coloured dot, **Start** and **Log**), it is
available. It needs the Docker Compose setup.

### Setting it up

You do this once, in the board; no file needs editing.

1. Choose your **project** in the panel at the left (see "Projects" above).
   For a new project press **New Project** at the foot of the panel.
2. Open **Settings**: the gear at the foot of the left panel, or the comma
   key. Settings is one window with a pane per subject (General, Models,
   Budgets, GitHub, Notifications, Long Tickets and, while a project is on
   screen, This Project); the row of symbols at its top switches between
   them. Go to **Models**.
3. Tell it which model to use. Either:
   - **Local Model Server:** if you run a model on your own computer, enter
     its address here, for example `http://localhost:8080`. Nothing else is
     needed; skip step 4. Or:
   - **Model** (under "Other Models"): the name of a hosted model, for
     example `sonnet`.
4. For a hosted model, under **API Keys and Provider Settings** type the name
   of your provider's key (the field suggests common ones, such as
   `ANTHROPIC_API_KEY`), paste the key as the value and press **Add or
   Replace**. The key is stored at once.
5. Press **Save**. Create a ticket, move it to To Do, and the harness starts
   within a few seconds.

One **Save** at the bottom saves every pane and closes Settings; **Cancel**
closes it and saves nothing. Next time, Settings opens on the pane you left
it on. Adding or removing an API key and "Import Issues" take effect at once,
without Save. The settings are kept in the board's database and apply to
work that starts from then on.

With a local model server, Settings stays open after saving and tells you
under the address what it found there; see "Using a local model" below.

These settings are shared by all your projects. What one project needs
differently goes into the pane **This Project**; see "Settings of one
project" below.

This is every field of Settings. Apart from the model, all are optional. The
table says in which pane each one is:

| Field | Use it to |
| --- | --- |
| Local Model Server: Address (Models) | Use a model on your own computer or network: the address of its LLM server. Its model is detected and used. See "Using a local model" below. |
| Model on that server (Models) | Choose which of the server's models to use. "Automatic" takes the first it reports. |
| Model (Models, under "Other Models") | Name the hosted model, for example `sonnet`, when no local model server is set. A pipeline step can name its own. |
| API Keys and Provider Settings (Models) | Store what your provider needs: variables ending in `_API_KEY`, `_API_BASE` or `_API_VERSION`, any Aider option as `AIDER_...`, and settings of Claude Code as `ANTHROPIC_...` or `CLAUDE_CODE_...`. A stored key is never shown again; it can only be replaced or removed. |
| Coding tool (General) | Choose what does the work of a step. **Aider** is built in and works with every model. **Claude Code** works more on its own (it reads files, runs your tests and tries again) but has to be added to the tool first and needs an Anthropic API key. The third choice is the agent command of this machine. See "Coding tools" below. A single step can use a different tool, see "The pipeline". |
| Time limit per step (General) | Stop a pipeline step, with everything it started, if it takes longer than this many minutes (60 unless you change it). The limit is for the whole step, also when the step asks the model several times (as it does for a long ticket). A harness container that is still running after three times this plus ten minutes is stopped from outside, and its ticket is put on hold. |
| Tickets worked on at the same time (General) | Let the harness work on several tickets side by side. 1, the default, means one ticket after the other. See "Several tickets at the same time" below. |
| Base branch (General) | Say which branch new ticket branches start from and approved work is merged into. Empty means the branch you have checked out; while that is a ticket's own branch, `main` (or `master`) is used instead. |
| Read-only context files (General) | Give Aider files to read but not change on every ticket, such as your conventions: a list separated by commas, used if the files exist. `docs/CONVENTIONS.md` unless you change it. |
| Extra Aider arguments (General) | Pass further options to Aider, for example `--test-cmd "npm test" --auto-test` to run your tests after each change. |
| Only take tickets that say enough (General) | Have the harness leave To Do tickets alone that have next to no description or no acceptance criteria. Off unless you switch it on. See "Grooming". |
| Start tickets on work that waits for review (General) | Let a ticket be started when the tickets it waits for are in Review, on top of their work, instead of waiting until you have approved them. Off unless you switch it on. See "Starting on work that waits for review". |
| Keep a download cache per project (General) | Make test steps faster: packages your project installs (with `npm ci`, `pip install` and the like) are downloaded once and kept, instead of once per step. Off unless you switch it on. See "Test steps and the harness image" below. |
| Images attached to tickets (General) | Decide whether the model is shown the images you attach. "Show to models that can see" shows them if the model accepts images, which the line below the group tells you. "Always show to the model" is for a local server that does not report it. "Never show to the model" keeps them away from the model. |
| The pane Budgets | Limit what the work may use, per ticket and per 24 hours, in US dollars and in tokens. 0 means no limit. See "What it costs, and budgets" below. |
| Delivery of approved work, GitHub token, Send failed checks back to the agent (GitHub) | Review and merge on GitHub instead of on your machine: a pull request is opened when a ticket is ready for review, instead of the merge in your project folder on Done. The token is kept like a key and never shown again. Failed checks are only sent back if you switch that on. See "Reviewing on GitHub instead" below. |
| Merge when a ticket is Done (GitHub) | On (the default): approving a ticket puts its files into your project folder. Off: tickets stay on their branches and you merge them yourself. |
| Try again when the model provider had trouble (Notifications) | How often a step is repeated without you when the model provider had trouble. See "When a step fails" below. |
| Send a message to, and the events under it (Notifications) | Be told when a ticket needs you. See "Being told when you are needed" below. |
| The pane Long Tickets | When the conversation on a ticket is summarised for the model, and how a large change is read. See "Long tickets" below. |

**Settings of one project.** Projects differ: one is on the branch `develop`,
another has its own conventions file or test command. While a project is on
screen, Settings has a pane **This Project**, headed "Only for" and the
project's name, with four fields: **Base branch**, **Read-only context
files**, **Extra Aider arguments** and **Delivery of approved work**.

- An empty field means "as for all projects": the project uses the shared
  setting, which the greyed-out text in the field shows.
- Fill a field in and press **Save**, and tickets of this project use that
  value. Other projects are not affected. (It is the same Save as for the
  other panes: it saves them all.)
- To go back to the shared setting, empty the field and save.
- A project can also have its own pipeline; see "The pipeline" below.
- Model, API keys, the time limit and "Merge when a ticket is Done" are
  always the same for all projects.

Things to know about the settings:

- They apply from the next ticket. A harness that is already running finishes
  its ticket with the settings it started with.
- A key you stored is never shown again. The list only says that it is
  stored. To change it, add it again under the same name; to delete it, press
  **Remove**. Both take effect at once, without Save.
- If the pane Models mentions settings "provided by the .env file", those were set
  up outside the board and act as defaults. What you save here wins.
- A few things are decided on the machine and cannot be changed from the
  board: where the projects folder is, which image the harness runs in, how
  much memory it may use. They are variables in `.env`; the README lists them
  under "Configuration".

### Using a local model

Aider can use an LLM that runs on your own machine instead of a hosted one.
Enter the server's address under **Local Model Server** in Settings (pane
"Models"), exactly as you would open it on this computer
(`http://localhost:<port>`), and press **Save**. Settings stays open on that
pane and tells you under the address what it found there, for example
"Detected an OpenAI-compatible server offering 1 model. Aider will use: ...".
If it says the server does not answer, check the address and that the server
is running.

- BotTheBuilder asks the server which models it has. It recognises Ollama
  and anything with an OpenAI-compatible API (llama.cpp's `llama-server`, LM
  Studio, vLLM and others).
- If the server has several models, the **Model on that server** list lets
  you pick one; "Automatic" uses the first one it reports.
- The model is looked up again before every ticket, so you do not need to
  come back here when you load a different one: the next ticket uses it.
- If the server is not running, tickets simply wait in To Do. The board says
  why, and work continues by itself once the server answers again. No ticket
  fails because the model was off.
- While a local model server is set, the **Model** field is ignored. Clear
  the address to go back to a hosted model.
- Sampling is left to your server. Aider normally forces temperature 0, which
  makes some reasoning models repeat themselves endlessly; with a local model
  server the harness tells Aider not to, so the temperature and other
  sampling settings you configured for the model on the server apply.
- Local models can be slow and may think at length: a single pipeline step
  can take several minutes. The **Log** shows the model writing as it goes,
  and refreshes by itself every 1.5 seconds while it is open.

`localhost` in the address means your computer; BotTheBuilder translates it
for the containers. On Docker Desktop (macOS, Windows) this works with a
server that listens on `127.0.0.1`. On Linux the server must also listen on
the Docker bridge address (for example start it with `--host 0.0.0.0`),
because containers cannot reach the host's loopback interface there.

### What happens

1. You move a ticket to To Do.
2. Within a few seconds the harness starts and the card moves to In Progress
   with the agent as its assignee, for example **AI aider**.
3. The ticket goes through the **pipeline**, one step after the other. The
   card shows where it is, for example `step 3/6: Write the code`, and so does
   the harness button in the toolbar. After each step a comment appears on the ticket with what
   that step produced.
4. After the last step the card moves to Review with a summary and the docs
   checklist.
5. If more tickets wait in To Do, the next one starts, most urgent first.
   Unless you change the setting below, there is only ever one harness,
   working on one step of one ticket.
6. When there is nothing left to do the harness button says "Idle" until you
   add more.

How the harness goes about it:

- **One step per container.** A harness container (it is called
  `botthebuilder-harness`) is started for one ticket: the most urgent To Do
  ticket of any project, or the ticket already under way. It is given that
  ticket's project folder, runs the ticket's next pipeline step and exits.
  BotTheBuilder then starts a new container for the next step. Only when a
  ticket has been handed over for review does the next ticket begin.
- **Every step starts 100% fresh.** Nothing is shared between steps or
  tickets: each container has a new filesystem, a new clone of the repository
  and a new Aider process with no chat history, cache or leftover files. (The
  one exception is the download cache for packages, if you switch it on.) A
  step sees only the ticket, its comments and the ticket's branch.
- **It starts and stops by itself.** A container is started whenever there is
  a step to run and none is running, unless you switch off **Start
  automatically** (see "The controls").
- **Work in progress never touches your files.** Aider works in a private
  copy of the repository, and the changes live on a branch of the ticket's
  own until you approve (see "Where the work ends up").

### Several tickets at the same time

By default the harness finishes one ticket before it takes the next. If your
model can take it, let it work on several at once: open **Settings**, set
**Tickets worked on at the same time** to 2 or more, and save.

- That many tickets are then In Progress together. The harness button in the
  toolbar names each one that is being worked on with its step, for example
  `Running · #12 step 3/6, #14 step 1/6`; click it for the list with their
  titles.
- The tickets do not disturb each other: each is worked on in a harness
  container of its own (`botthebuilder-harness`, `botthebuilder-harness-2`,
  ...), in its own copy of the project, on its own branch. They can belong to
  the same project or to different ones.
- Tickets that build on each other should not run side by side. Say so with
  **Blocked by** in the later ticket; it then waits until the earlier one is
  Done (or in Review, if you let tickets be started on work that waits for
  review). Two tickets that change the same lines independently give a merge
  conflict when the second one is approved, which the board offers to hand
  back to the agent.
- **Log** shows one harness at a time; with several at work, choose the
  ticket at the top of the log.
- **Stop** stops all of them. If one stops with an error, the others finish
  the step they are on, and nothing new is started until you have looked and
  pressed **Start**.
- Every ticket under way uses the model at the same time. A model on your own
  computer has to be able to answer that many requests at once (with
  llama.cpp, start the server with enough parallel slots), or each step simply
  takes longer. A hosted model costs the same per ticket, but more per hour.
- The highest value you can enter is 8, unless whoever set the tool up
  changed it (`HARNESS_MAX_PARALLEL`).
- Lowering the number stops nothing: tickets under way are finished, and new
  ones are only started when fewer than that many are left.

### The pipeline

The pipeline is the list of steps every ticket goes through. Unless you change
it, these are the steps:

| Step | Kind | What you get on the ticket |
| --- | --- | --- |
| 1. Plan | Report | An implementation plan: what will change, where, which tests and docs. |
| 2. Check the plan against the codebase | Report | The plan checked against your real code and corrected: the final plan. |
| 3. Write the code | Code | The code, committed on the ticket's branch. |
| 4. Review the code | Report | A list of review findings, each marked must fix, should fix or nit. |
| 5. Fix the review findings | Code | The fixes, committed on the same branch (or "no changes were needed"). |
| 6. Quality assurance | Report | A check of every acceptance criterion. If one is not met, the ticket goes back to step 5. |

Every step is done by a completely fresh harness that knows nothing of the
other steps except what is written on the ticket. That is deliberate: the
reviewer does not share the thoughts of whoever wrote the code, and nothing
left over from one step can confuse the next. Each step reads the ticket, all
its comments (which include the results of the earlier steps) and the code on
the ticket's branch. What a step produced is posted on the ticket as a
comment ("Step 3/6 · Write the code ..."), so you can read on the ticket what
every step did.

**To change the pipeline,** press **Pipeline** in the toolbar, or the key
**P**. The editor opens in place of the board; **Board** at its top left, or
**P** again, takes you back. Its own toolbar says how many steps the pipeline
has, and holds **Timings**, **Reset** and **Save**.

It shows the pipeline as it runs. Every step is a block, from **Start** on
the left to **Your Review** on the right, and arrows show where a ticket
goes. Each block carries a symbol on a colour for the kind of step, the
step's number and name, and what does it (the coding tool and model, or the
command).

- **To change a step,** click its block. Its settings appear to the right of
  the blocks. What you type shows on the block at once.
- **To add a step,** rest the pointer on the gap where it should go and press
  the **+** that appears there. A new, empty block appears, highlighted until
  it has a name and instructions.
- **To move a step,** drag its block onto another gap. Or click it and use
  **Move Left** and **Move Right** at the end of its settings.
- **To remove a step,** click it and press **Remove Step**.
- **To see what applies to every step,** click **Start** (or the empty space
  around the blocks).
- **Nothing you do here reaches the harness until you press Save** (or
  Command-S; Control-S on other systems). An "Edited" label in the toolbar
  tells you there is something to save. If you leave the editor, switch
  project or close the page with unsaved changes, you are asked first;
  **Discard Changes** leaves without saving.
- Under the blocks, a list says what still has to be put right before the
  pipeline can be saved (a step without a name, say) and warns about steps no
  path leads to.

What you find in the settings:

- **General instructions for every step** is under **Start**. What you
  write there is given to the model in every Report and Code step, directly
  before that step's own instructions; the two together are what the step is
  told. Use it for what always applies: who the model should be ("a careful
  senior engineer on this project"), ground rules ("keep changes small, follow
  the existing style, never add dependencies"), the language to answer in.
  Then each step's instructions only need to say what that step does. Leave
  the field empty if you do not need it. Test steps run a command and ignore
  it. A project with its own pipeline has its own general instructions.
- Each step has a **name** (the large field at the top of its settings), a
  **kind** and **instructions**.
  - "Coding tool for this step" and "Model for this step" (report and code
    steps) let one step use another coding tool or another model than the
    ones in Settings: a cheap model for the plan and a strong one for the
    code, say, or a review by a different model than the one that wrote the
    code. Both are lists you choose from:
    - **As in Settings** is the first entry and says what that is right now,
      for example "As in Settings: sonnet". Leave it and the step follows the
      settings, also when you change them later.
    - Below it are the models that make sense for this step. With a model on
      your own computer, those are the models your LLM server offers (the one
      in use is marked). With a hosted model, they are short names such as
      `sonnet` or `opus`, grouped by provider; the providers you have stored
      a key for come first.
    - **Another model…** opens a field in which you type a name yourself,
      for a model that is not in the list.
    - The line under the lists says in a sentence what belongs here, and
      turns red if the choice cannot work as it stands: no key for the
      provider, no model set anywhere, or a model your LLM server does not
      have.

    If your LLM server offers only one model there is nothing to choose, and
    the line says so. The list of harness runs in a ticket says which model
    did each step.
  - Kind "Report" means the step reads and writes an answer, which becomes its
    comment on the ticket. It changes no code. Use it for planning, checking,
    reviewing and quality assurance.
  - Kind "Code" means the step changes the code and commits it.
  - Kind "Screenshot" means the step starts your app and takes pictures of
    the pages you name, without asking the model. It has a field for the
    command that starts the app (`npm start`, say) and one for the addresses
    of the pages, which start with `http://localhost` because the app runs
    inside the harness. The pictures are attached to the ticket: open the
    ticket in Review and you see what the change looks like. Steps that come
    after it are shown the pictures too, if your model can see images. If the
    app does not start, the ticket goes back to the last Code step with what
    the app printed. Put it after the step that writes the code, and before
    quality assurance if you want that step to look at the result. See
    "Screenshot steps" below.
  - Kind "Test" means the step runs a **command** instead of asking the model,
    for example `python3 -m unittest` or `make test`. It has a command field
    in place of the instructions. If the command succeeds the ticket moves
    on. If it fails, the ticket goes back to the last Code step before it,
    with the command's output, so that step can fix what is broken, and
    comes forward again once it has. A Test step must come somewhere after a
    Code step. See "Test steps and the harness image" below.
- You can have 1 to 12 steps.
- **Reset** in the editor's toolbar brings back the six steps above, after
  asking.

**Steps side by side.** Some checks do not depend on each other: a code
review, a security review, your test suite. They can run at the same time.

- Drag a block onto another block (not onto a gap), or press **+ Beside**,
  which appears under a block when the pointer is on it. The two now stand in
  one framed column.
- Or click a step and choose under **Its Place**, "This step runs": "Side by
  side with ...". "By itself" takes it out again.
- All steps of a column work on the same code at the same time, each in a
  harness container of its own. The ticket moves on when **all** of them are
  done. Its card says so: "steps 3–4/6: Review + Tests (1 of 2 done)".
- Only steps that do not change the code can stand side by side: Report,
  Test and Screenshot. A Code step always runs by itself, because two steps
  cannot change the code at the same time. If you turn a step that stands
  beside others into a Code step, it is given a column of its own.
- Each needs a harness container. "Tickets worked on at the same time" in
  Settings is the limit for all containers together: while it is 1, steps
  side by side are done one after the other, and the editor reminds you.
- With a model on your own computer, two model steps side by side share that
  one model server and are not twice as fast. A test suite beside a review is
  where it pays.

**Where a ticket goes next.** Click a step and look under **Where the Ticket
Goes from Here**. There are two ways out of a column:

| Way out | To begin with | What you can choose |
| --- | --- | --- |
| **When satisfied** | The next column (after the last one: your review). | A later column, to skip what lies between, or "hand the ticket over for your review" to skip all that follows. |
| **When not satisfied** | Back to an earlier column, chosen by a rule: a Test or Screenshot step, and steps side by side, go back to the Code step before them; a single Report or Code step goes back to the Report or Code step before it. | Any other column. An earlier one sends the ticket back; a later one lets it go on. |

- "Not satisfied" means: the model ends its answer with "not satisfied", a
  Test step's command fails, or a Screenshot step's app does not start.
- A typical use: after the review, choose "When satisfied: skip ahead to
  Quality assurance" and "When not satisfied: on to Fix the review findings".
  A clean review then skips the fix step altogether.
- With steps side by side, the two ways out belong to the whole column. If
  one or more of the steps are not satisfied, the ticket takes the "not
  satisfied" way **once**, after all of them have finished, and the next step
  is given what each of them found.
- Going **back** counts as a send-back, of which a ticket has a limited
  number (see below). Going **on** to a later step does not.
- The arrows show all this: solid for "satisfied", dashed red for "not
  satisfied". Faint arrows are what happens anyway; strong ones are what you
  chose. Rest the pointer on an arrow to read where it leads.
- **Send-backs per ticket** (under **Start**) is the limit for the loops
  described below.
- For the simplest behaviour, keep a single Code step.
- Write the instructions as you would brief a colleague for that one job. The
  harness adds the ticket, its comments and, for Report steps, the changes
  made so far; you do not need to repeat those.

**A pipeline for one project.** In the editor's toolbar, a list says whose
pipeline you are looking at: **All Projects** (the shared one) or **Only**
and the name of the project on screen.

- A project without its own pipeline uses the shared one. Choose "Only ..."
  and you see the shared steps as a starting point; change them and press
  **Save**, and this project has its own. A typical reason:
  a Test step whose command only makes sense for this project.
- From then on the editor opens on the project's own pipeline while that
  project is on screen, and changes to the shared pipeline no longer reach
  it.
- **Use Shared**, which takes the place of Reset while you look at a
  project's own pipeline, removes it after asking: the project uses the
  shared pipeline again.
- The step badge on the cards counts in the steps of the project on screen.

Things to know:

- **A Test step is the one hard check in the pipeline.** Every other step is
  the model's judgement. The pipeline you start with has no Test step,
  because the command depends on your project. Put one right after a Code
  step ("Write the code", "Fix the review findings") with the command that
  runs your project's tests. On the ticket you see, for example, "Step 4/7 ·
  Run the tests · sent back to step 3 (Write the code)" with the failing
  output, then step 3 and the tests again.
- **The command runs inside the harness container**, in a fresh copy of the
  project. The harness image has Python with pytest, Node.js with npm, git
  and make. Packages your project depends on are not there: install them in
  the command, for example `npm ci && npm test`. "Test steps and the harness
  image" below says which commands work, what happens when a command cannot
  be started, and how to add more tools to the image.
- **Steps can send a ticket back.** Each step after the first checks whether
  its own requirements are met. If they are not, and it cannot put that right
  itself, it sends the ticket back one step and says what is wrong. The
  earlier step runs again with that as its instruction, and then the ticket
  comes forward again. You can see it on the ticket: a comment headed, for
  example, "Step 6/6 · Quality assurance · sent back to step 5 (Fix the
  review findings), send-back 1 of 3", followed by step 5 and step 6 again.
  The card shows "sent back 1×". Only when every step is satisfied does the
  ticket move to Review.
- **You decide what a step requires.** In a step's instructions, say what must
  be true for the step to be satisfied and when to send the ticket back, as
  the default steps do ("Requirement of this step: ..."). You do not need to
  explain how to send back; the harness adds that to every step.
- **Sending back is limited.** The Pipeline editor has the field "Send-backs
  per ticket" under **Start** (3 unless you change it; 0 means never).
  When a ticket has used that up and a step is still not satisfied, the
  ticket moves on anyway so that it does not go round in circles. It then
  arrives in Review with an orange "not all steps satisfied" badge, a warning
  in the summary, and the step's complaint in a comment marked "NOT
  SATISFIED". Treat such a ticket with suspicion: read that comment, then
  reject it with guidance or fix it yourself.
- Changing the pipeline applies from the next step that starts. A ticket that
  is part-way through carries on at the same position in the new list.
- If you reject a ticket, it goes through the whole pipeline again, on the
  same branch, with your comment and everything from the first round in view.
- More steps mean more waiting. With the default pipeline the model runs six
  times per ticket, plus two or so for every send-back; with a slow model on
  your own computer that can take a while. The **Log** shows the model
  writing as it goes, and **Timings** in the editor shows what each step
  costs you in practice (see "Seeing where the time goes"). A step that takes
  long and never changes the outcome is a candidate for removal.
- A script can read and change the pipeline through the API. There a
  pipeline is still a list of steps: `parallel: true` puts a step beside the
  one before it, and `on_done` and `on_send_back` on the first step of a
  column say where the ticket goes (see `PipelineStep` in `/openapi.json`).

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
most eight. You see what the change looks like without checking anything
out, and the steps after it (quality assurance, say) are shown the pictures
if the model accepts images.

- The browser is the Chromium that the Aider image brings along for
  Playwright, so the default harness image needs nothing added. With another
  image, either add Playwright and Chromium to it or set
  `HARNESS_SCREENSHOT_CMD` in `.env` to a command that is given an address
  and a file name and writes a PNG there.
- Pictures show how a page looks when it has loaded. They do not click or
  type; for behaviour, use a test step.
- The app can reach whatever the harness container can reach. If it needs a
  database or other services, start them in the command or stub them.

### Long tickets

Every step is given the ticket, all comments on it and (for report steps) the
changes made so far. On a ticket that went back and forth a few times, or
that changes a lot of code, that becomes more than the model can read at
once. A model on your own computer reaches that point soonest. BotTheBuilder
deals with it in two ways, both switched on from the start.

**The conversation is summarised.** Once the comments on a ticket would take
more than 30,000 characters in a prompt, the step's own model first writes a
summary of the older ones: the plan in force, what was done (files, functions
and variables by name), what was found wrong and whether it was fixed, and
what you asked for. After that, each step gets:

- the summary instead of the older comments,
- everything **you** (and GitHub) wrote in them, word for word, up to 2,000
  characters each: your instructions are never left to a summary alone,
- and the newest comments in full, as many as fit into half the limit, the
  newest one always.

The summary is kept with the ticket and brought up to date when the
conversation has grown past the limit again.

Nothing changes for you: you still see every comment. On the ticket's
Comments tab, above the comments, a box says what the model is given, and
older comments carry a small "in the summary" label.

- **Read the summary the model is given** shows the summary. Read it when a
  step seems to have forgotten something: if it is not in the summary and not
  in your own comments, the model no longer knows it.
- **Summarise for the Model** asks for a summary on this ticket now, however
  short the conversation. It is written when the ticket's next step starts
  (writing it takes the model), and covers everything but the newest comment.
- **Discard the summary** throws it away. The model is given the whole
  conversation again, until it is summarised anew.

**A large change is read in parts.** A report step (a review, say) is shown up
to 20,000 characters of the ticket's changes at once. A larger change is
broken into parts of that size: at the borders between files where possible,
between the hunks of a file that is too long, and inside a hunk that is too
long (the next piece says at which line it goes on). The model reads them
one after the other and takes notes on each, then writes its result from the
notes. So that it knows how the parts hang together, each part comes with an
index that says for every part:

- which files and lines it holds;
- which functions, classes and variables it defines, changes inside of, or
  removes;
- which names it uses that another part defines, with that part's number and
  the defining line itself;
- which functions it calls that the ticket does not change.

The step's comment then begins with a line such as "The changes for this
ticket (45,210 characters of diff) were read in 3 parts."

How this works depends on the coding tool. Aider reads the parts one after
the other, each together with the index and its notes on the parts before.
Claude Code and an agent command of your own read files themselves, so they
are given the index and the command for the diff instead. A code step is
given the index of what was changed so far (not the diff: it works in the
files), which also makes Aider open those files.

The three numbers are in **Settings**, in the pane "Long Tickets":

| Setting | What it does |
| --- | --- |
| Summarise for the model beyond (characters of comments on a ticket) | 30,000 to begin with. 0 means never by itself; the button on a ticket still works. |
| Show a report step at once (characters of a ticket's changes) | 20,000 to begin with. The size of one part. |
| Read longer changes in up to (parts) | 8 to begin with. 0 means a longer change is cut off instead, as it used to be. |

Things to know:

- These are characters, not tokens. About four characters make a token, so
  20,000 characters are some 5,000 tokens. If your model has a small context
  window, lower the first two numbers; 4,000 is the least.
- Reading in parts takes longer: the model is asked once per part and once
  more for the result, and once or more for a summary. A change in three
  parts takes about four times as long to review as a small one.
- If a change needs more parts than the limit (8 to begin with), the rest is
  listed in the index but not read, and the step's comment names the files it
  did not cover. Raise the limit, or split the work into smaller tickets.
- The index is a guide to what is where. It is made by recognising
  definitions and calls on the changed lines: the usual ways of defining a
  function or variable in JavaScript, TypeScript, Python, Go and Rust, and
  constants and classes in most languages. It does not understand the code:
  it can miss a definition written in an unusual way, and it counts as a call
  whatever stands in front of a bracket.
- If a summary cannot be written (the model fails, or writes one no shorter
  than what it stands for), the step is done with the whole conversation,
  and its log says why.

### Reviewing on GitHub instead

If your project is on GitHub you can have each ticket's work arrive there as
a pull request, and review, run your checks and merge where you are used to.

1. In **Settings**, in the pane "GitHub", paste a **GitHub token** and set
   **Delivery of approved work** to "Open a pull request". To do that for
   one project only, leave the setting as it is and choose it in the pane
   "This Project". Then press **Save**.
2. From then on, when a ticket reaches Review, its branch is pushed and a
   pull request is opened. The card shows `PR #12`; open the ticket for the
   link.
3. The card also shows how the pull request's checks stand: "checks
   running", "checks pass" or "checks fail". Hover over it for the names of
   the failing ones. If you switch on "Send failed checks back to the agent",
   a failing check rejects the ticket by itself, and the agent gets what
   failed.
4. Review wherever you like. **Requesting changes on GitHub** rejects the
   ticket with your review text and the comments you made on lines; rejecting
   on the board works as always. In both cases the agent's fixes arrive in
   the same pull request.
5. To finish, either merge the pull request on GitHub (the ticket moves to
   Done by itself within a minute) or move the ticket to Done on the board
   (the pull request is merged for you; if GitHub will not merge it, the
   ticket stays in Review and you are told why).

Your project folder is not changed by any of this: run `git pull` on the main
branch to get merged work.

If a pull request cannot be opened (the project has no GitHub remote, the
token may not push), the ticket gets a comment that says why. Fix it and
press **Open Pull Request** under "Delivery" on the ticket's Work tab.

**Issues.** In the pane "This Project" of Settings, **Import Issues** creates
a Backlog ticket for each open issue that does not have one yet. It acts at
once, without Save. Press it again whenever you like; issues are never
imported twice. A pull request opened for such a ticket closes the issue when
it is merged.

Things to know:

- **The pull request.** The ticket's branch is pushed to the repository's
  remote `origin`, and the pull request is opened against the base branch,
  with the ticket's description and acceptance criteria as its text. For a
  ticket that was started on work still in Review, the text also names the
  pull request it is built on, to be merged first.
- **Checks.** About once a minute BotTheBuilder asks GitHub how the pull
  request's checks stand. With "Send failed checks back to the agent"
  switched on, failing checks reject the ticket once per commit, with what
  failed as the comment; the agent fixes the code and the same pull request
  gets the new commits.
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
- **When it fails.** A push is given up after ten minutes at the latest (a
  connection that stalls). "Open Pull Request" tries again, and it also
  publishes a ticket of a project that otherwise merges locally.
- For a GitHub Enterprise server, set `HARNESS_GITHUB_URL` and
  `GITHUB_API_URL` in `.env` (see "Configuration" in the README).

### Where the work ends up

While Aider works on a ticket, and while the ticket waits for you in Review,
your project folder does not change. The work is kept on a git branch in your
repository, named after the ticket, for example `botthebuilder/7-add-csv-export`. The
summary on the card names it. The branch keeps the name it was given when
the work began, also if you change the ticket's title later.

**When you approve the ticket (move it to Done), the work is delivered:** the
branch is merged into your main branch and the new and changed files appear
in the project folder. The card gets a green `merged` badge and a comment
says what was merged where. The ticket's branch is then removed, because
everything on it is now on the main branch. Everything stays on your machine:
nothing is pushed to a remote, unless you choose delivery by pull request
(see "Reviewing on GitHub instead").

To look at the work before you approve, check the branch out in your project
folder:

```sh
git checkout botthebuilder/7-add-csv-export
```

Switch back to your main branch (`git checkout main`) before approving, so
that the files arrive in the folder you are looking at. If you approve while
the ticket's branch is still checked out, the work is merged into `main` all
the same (or into `master`, if your repository has no `main`), and new
tickets keep starting from there: a ticket's branch is never mistaken for
your main branch. If your main branch has another name and you have set no
**Base branch** in Settings, you are told to set one.

A ticket is only moved to Done if its work could be delivered. If it could
not, the card stays in Review and a red message says why:

- You have changes in the project folder that you have not committed, and the
  merge would overwrite them. Commit or put them aside, then approve again.
- Your main branch has changed in a way that conflicts with the ticket's
  work (both changed the same lines). The board then asks: **Send ticket #n
  back to resolve the conflict?**
  - **Send Back:** the ticket returns to To Do with the conflict as its instruction,
    to start again at the code step. The harness merges your main branch into
    the ticket's branch, gives the model the files with the conflicts and has
    it resolve them, keeping what both sides intended. The steps after the
    code step (review, tests) run again, and the ticket comes back to Review.
    Approve it then as usual.
  - **Cancel:** nothing happens. You can merge by hand instead.

In both cases nothing in your project is changed.

The harness also does this by itself during normal work: whenever a step that
changes code starts and your main branch has moved on since the ticket was
started, it first merges the main branch into the ticket's branch. The step's
comment says so ("The base branch `main` had moved on by 2 commit(s) and was
merged..."). If the model leaves conflict markers behind, the step fails with
a comment that names the files, and nothing is pushed.

If you would rather merge yourself, switch off **Merge when a ticket is
Done** in **Settings** (pane "GitHub"). A ticket that is in Done but not
merged shows a **Merge Now** button under "Delivery" on its Work tab.

If you reject a ticket, the harness picks it up again, continues on the same
branch and is given your comment. If you have that branch checked out when it
tries to deliver its commits, it cannot update it and stops with a comment
that says so; switch to another branch and press **Start**.

### The controls

The harness has its place in the toolbar: a button that says what it is
doing, then **Start** or **Stop** (only the one that applies is there) and
**Log**. **Pipeline** is the toolbar item beside it. **Settings** has three
ways in: the gear at the foot of the left panel, **Settings…** in the More
menu (**···**), and **Harness Settings…** behind the harness button, which
opens it on the General pane: what the harness works with unless a step or
a project says otherwise.

| Control | What it does |
| --- | --- |
| The harness button | A coloured dot (grey: idle; green: at work; orange: stopped by you, waiting or not set up; red: an error) and the state in a few words. A click shows the details, the tickets the harness has in hand, and the switch below. |
| **Start automatically** | A switch behind the harness button. On (the default): a harness starts by itself for each ticket in To Do. Off: tickets wait until you press Start, and each press does one ticket. |
| **Start** | Starts a harness now, for one pipeline step. Also the way to continue after you stopped it, after it stopped altogether with an error, and when you do not want to wait for a pause to end. A ticket that is on hold is continued with **Resume** in the ticket, not with Start. |
| **Stop** | Stops the harness. A ticket it was working on stays In Progress and is continued at the next Start. |
| **Pipeline** (or the key **P**) | Opens the pipeline editor: the steps every ticket goes through. |
| **Settings** (the gear, the More menu, **Harness Settings…** behind the harness button, or the comma key) | Opens Settings: model, API keys and the optional fields above. |
| **Log** | Shows what the current or most recent harness and Aider printed, most recent at the bottom, including the model writing its answer as it goes. It refreshes by itself every 1.5 seconds while it is open, so you can watch the work go on. It stays at its end as new lines come; scroll up to read something and it stays where you are, and while you have text in it selected (to copy it) it is not refreshed at all. With several tickets under way, a list at the top chooses whose. It covers one step: when the next harness starts, the log starts over. The logs of earlier steps are kept with their ticket: open the ticket and look under "Harness Runs" on its Work tab. |

Whenever tickets are waiting in To Do but will not be picked up by
themselves, a yellow line under the toolbar says why and what to do: the
harness is not set up, it stopped with an error, you stopped it, it is
waiting, or "Start automatically" is off. The same line names tickets that wait for
your answer and tickets that are on hold.

Once you have read it you can close the line with the **×** at its right end.

- Closing only hides the message. It changes nothing about the harness: one
  that has stopped stays stopped until you press **Start**, and the harness
  button in the toolbar still says so.
- The message stays closed, also after reloading the page, for as long as it
  would say the same thing.
- It comes back when there is something new to say (a different problem, or a
  ticket that waits for your answer), and when the same thing happens again
  after it had been resolved.

The text on the harness button tells you where things stand:

| Status | Meaning |
| --- | --- |
| Idle | Nothing to do, or waiting for tickets. |
| Running · #7 step 3/6: Write the code | Working on that step of that ticket. |
| Starting the next step of #7… | One step is finished and a fresh harness is about to start for the next step. |
| Starting the next ticket… | A ticket was handed over and a fresh harness is about to start for the next ticket. |
| Starting… | Being started. The very first time this can take minutes. |
| Running | Working on a ticket. |
| Stopped by you | You pressed Stop. It stays stopped until you press Start. |
| Stopped with an error | Something is wrong with the setup, or three runs in a row failed (see below). It stays stopped until you press Start. |
| Waiting | Nothing is wrong: the budget for 24 hours is used up, or the model provider had trouble and the harness is pausing before it tries again. It goes on by itself. |
| Not set up | No repository is chosen yet, the chosen one can no longer be used, or your local LLM server is not answering. The yellow line says which. For the first two open **Settings**; for the last, start your LLM server and the harness carries on by itself. |
| Launcher unreachable | The part that starts the harness is not running. |

### Running unattended

The harness is meant to be left alone, overnight for example. This is what it
does when something goes wrong; the sections after the table say more about
each case.

| What happened | What the harness does |
| --- | --- |
| A step failed for the ticket's own reasons | Comments on the ticket, puts it on hold, goes on with other tickets. **Resume** in the ticket tries the step again |
| A run ended without an error but did not complete its step | The same: the ticket is on hold, the others go on |
| A harness container hangs: it is still running after three times the time limit per step plus ten minutes | Stops the container and puts the ticket on hold, with the reason; the others go on. With several containers at work, the ticket is put on hold at once and the container is stopped when the others are through |
| The model provider had trouble (too many requests, overloaded, no connection, a 5xx answer) | Waits and tries the step again by itself: after 1 minute, then 5, 15, 30 and 60, as often as **Settings** (pane "Notifications") allows (default 2). Nothing else is started during the wait, since the provider is the same for every ticket. **Start** tries at once. When the tries are used up, the ticket is put on hold |
| A ticket used up its budget | Puts it on hold; see "What it costs, and budgets" |
| The budget for 24 hours is used up | Starts nothing until earlier runs are older than 24 hours |
| Three runs in a row failed | Stops everything until you press **Start**: that many failures on different tickets mean the setup is wrong (the model, a key), not the tickets |
| The board is restarted while a step runs (an update with `docker compose up -d --build`) | The harness waits for it: for up to five minutes it asks again every few seconds, then carries on as if nothing had happened. Only if the board stays away longer does the run end, and the step is tried again later like after trouble at the model provider |
| The setup is wrong for certain (no repository, base branch missing, a wrong agent token) | Stops everything until you press **Start** |
| You pressed **Stop** | Stays stopped until you press **Start** |
| A step asks you a question | Sets the ticket aside until you answer in a comment |
| A ticket waits for tickets that are in Review | Leaves it in To Do until you have approved them. With "Start tickets on work that waits for review" switched on, starts it on top of their work instead |

### When a step fails

A step fails when the coding tool fails or takes too long, the model gets
stuck repeating the same lines or writes without end, a report step ends
without an answer, or the first code step finishes and the ticket's branch
holds no change at all. The harness then:

- leaves the ticket In Progress, at the step that failed,
- adds a comment to the ticket that says what happened, with the last output,
- puts the ticket **on hold**: the card gets an "on hold" badge and the
  yellow line names it,
- and goes on with the other tickets.

The same happens if the harness itself runs into an error it did not expect:
the comment then says so and names the error, and the log of the run (under
"Harness Runs" on the ticket's Work tab) has the details.

Open the ticket and read the comment. Then either fix the cause, or add a
comment with guidance, and press **Resume**: the step that failed is tried
again, and the steps already done are kept. Or drag the ticket away (back to
To Do or Backlog) if the agent should not work on it.

This is deliberate: a ticket that cannot be done is never retried over and
over while you are away, and it does not keep the others from being done.

Some failures are nobody's fault and pass by themselves: the model provider
is overloaded, you have sent too many requests in a minute, the connection
dropped. The harness recognises these, waits, and tries the step again by
itself: after one minute, then after five, fifteen, thirty and sixty. The
harness button says "Waiting", and the yellow line says until when; nothing
else is started meanwhile. How often it tries is the setting "Try again when
the model provider had trouble" in the pane "Notifications" of Settings (2
unless you change it; 0 switches it off). Press **Start** if you do not want to
wait. When the tries are used up, the ticket is put on hold like any other
failed one.

You can update or restart BotTheBuilder while the harness is at work. A step
that is running goes on, and when it has something to tell the board it waits
for the board to be back (up to five minutes) and then carries on. If the
board stays away longer, the step is tried again later by itself, like after
trouble at the model provider; work it had already handed over is kept.

The harness stops altogether, until you press **Start**, in three cases: you
pressed **Stop**; the setup is wrong (the harness button says "Stopped with
an error", and **Log** shows why); or three runs in a row have failed, which
usually means the model or a key is wrong rather than the tickets. The
yellow line says which.

### Being told when you are needed

You do not have to watch the board. In **Settings**, in the pane
"Notifications", under "Tell Me":

- **A message to an address of yours.** Under "Send a message to", enter an
  address that accepts a message (many chat and notification services give
  you one, often called an "incoming webhook"), switch on what you want to
  hear about, and press **Save**: a question from
  the agent, a ticket ready for review, a ticket put on hold, the harness
  having stopped. **Send a Test Message** then tells you whether it arrives. The
  address is kept like a key and never shown again; type a new one to replace
  it, or a single `-` to remove it. The message contains the ticket's number
  and title and what happened, nothing else.
- **A notification in this browser.** Press **Notify Me in This Browser** and
  allow it when the browser asks. You then get a notification on this
  computer for the same events, as long as the board is open in a tab, also
  when you are in another window. Nothing leaves the machine for it.

What is sent to the address is an HTTP POST with a JSON body:

```json
{"event": "hold", "title": "BotTheBuilder", "message": "Ticket #7 is on hold. ...", "text": "BotTheBuilder: Ticket #7 ...", "ticket": {"id": 7, "title": "...", "project": "..."}}
```

Any service that accepts such a request works; chat services that take
"incoming webhooks" read the `text` field. Apart from GitHub, if you set up
pull requests or import issues there, this is the one place where the tool
sends something to the outside by itself, and it sends ticket titles and the
reason, never code.

### Seeing where the time goes

Each pipeline step is a model run, and with a model on your own computer a run
can take many minutes. Two places show what the steps cost:

- **On a ticket:** on the Work tab, the line under "Harness Runs" sums it up, for example
  "8 runs, 41 min 5 s in total, sent back 1×", and the list below shows each
  run.
- **Over all tickets:** press **Pipeline**, then **Timings** in the editor's
  toolbar. The table has
  one row per step with:
  - **Runs** and **Tickets**: how often the step was run, and for how many
    different tickets. More runs than tickets means it was repeated.
  - **Total time**, **Average** and **Longest**.
  - **Done**, **Sent back**, **Asked**, **Failed**: how its runs ended. "Sent
    back" counts the runs in which this step was not satisfied and sent the
    ticket back.
  
  The figures are for the project on screen. Use them to tune the pipeline: a
  check step that takes ten minutes and has never sent anything back may not
  be worth keeping; a step that fails often needs better instructions or a
  longer time limit.

### What it costs, and budgets

Each run of the harness notes how many tokens it sent to the model and got
back and, for a model with a price, what that cost.

- In a ticket, every line under **Harness Runs** (Work tab) ends with what that run
  used, and the line above the list sums the ticket up.
- **Pipeline**, **Timings** shows tokens and cost per step, and in a second
  table per model. That is where you see what the review step costs you, or
  whether the expensive model is worth it.
- A model on your own computer costs nothing here; you see tokens only.
- The numbers come from the coding tool: Aider prints them after each reply
  of the model, and Claude Code reports them at the end of its run; the
  harness passes them on. The cost is the coding tool's own estimate from the
  model's list price. An agent command of your own (`HARNESS_AGENT_CMD`) can
  report its usage by writing
  `{"tokens_sent": n, "tokens_received": n, "cost_usd": x}` to the file
  `$HARNESS_USAGE_FILE`.

To keep the cost in bounds, open **Settings** and fill in the pane
**Budgets**:

- **Per ticket:** when a ticket has used this much since the harness took it,
  it is put **on hold** after the step it is on. The card gets an "on hold"
  badge, a comment says what was used, the yellow line names the ticket, and
  the harness goes on with other tickets. Open the ticket and press
  **Resume** to allow the same amount once more, or move the ticket yourself
  (back to To Do with new guidance, say; it then starts with a fresh budget).
  A ticket you reject also starts with a fresh budget when it is taken again.
- **Per 24 hours:** when all tickets together have used this much within the
  last 24 hours, the harness starts nothing new, and **Start** does not
  either. The yellow line says so. It goes on by itself as the earlier runs
  get older than 24 hours; to go on at once, raise the budget.
- Use the dollar fields for hosted models and the token fields for a model on
  your own computer. You can fill in both; whichever is reached first counts.
- A run that is under way is never cut off for the budget: the check happens
  when a run has ended, so a budget can be overshot by one step. The **time
  limit per step** is what cuts a single step off.

### Tips

- Write precise tickets. Aider gets the title, description, acceptance
  criteria and all comments (on a long ticket the older ones as a summary,
  see "Long tickets"), and nothing else from you.
- Switching off **Start automatically** does not interrupt the harness that is running;
  it finishes its ticket and no new one is started. To stop it right away,
  press **Stop**.
- To give Aider a ticket again after approving or moving it, move the card
  back to To Do.
- Archived tickets are never picked up.

## Moving and ordering cards

- **Drag and drop** a card to another column, or up and down within its
  column. While you drag, the column the card would land in is lit and a
  line shows the place.
- **Without dragging:** right-click the card and choose a column under
  **Move To**, or open the card and choose a column under **Status**.

## Filtering the board

The **Search** field in the toolbar and the filters behind the **Filters**
button beside **Pipeline** decide which tickets are shown. Filters only
change what you see; they never change a ticket. They apply as you type, and
you can combine them: a ticket is shown only if it matches all of them.

**Search** is always there: click it, or press **/** (or Command-F; Control-F
on other systems), and type. The Escape key leaves the field.

**The other filters** open under the **Filters** button and stay open while
you set them; a click elsewhere or the Escape key closes them.

Closing them does not switch filters off. While filters are in force, a line
under the toolbar says how many tickets are shown and names each filter, for
example "Showing 4 of 30 tickets", "Priority up to 2", "Updated from 1 Dec
2026", and the Filters button is highlighted, so you can always tell why the
board shows fewer tickets.

| Filter | Shows tickets... |
| --- | --- |
| **Search** | that contain every word you type, in the title, description, acceptance criteria, ticket number (`#12`) or the name of the assignee. Capital letters do not matter. |
| **Created from** / **Created to** | created on or between these days. Fill in one or both. |
| **Updated from** / **Updated to** | last changed on or between these days. A ticket counts as changed when it is edited, moved, commented on, archived or unarchived. |
| **Priority up to** | with this priority number or lower, so `1` shows P0 and P1. |
| **Show** | "Active Tickets" (the default), "Archived Tickets" or "Active and Archived". |

Both days of a date range are included, and days are in your computer's time
zone.

Examples:

- What changed today: set **Updated from** to today.
- Everything created last week: set **Created from** and **Created to** to the
  first and last day of that week.
- Find an old finished ticket: set **Show** to "Archived Tickets" and type a
  word in **Search**.

While any filter is set, each column shows its own count ("1 of 7"). Click
**Clear Filters**, in the line under the toolbar or under the filters, to see
everything again.

Good to know:

- Filters are not remembered. Every time you open or reload the board it shows
  all active tickets, with archived tickets hidden.
- You can still drag cards while filters are set. A card you drop lands next
  to the visible card you dropped it beside, even if hidden cards sit in
  between.
- A card you create or import may not match your filters. It is still created;
  the notice tells you it is hidden.
- Filters do not affect the agent. It works through To Do in the same order
  whatever you are looking at.

## Assignees

Every ticket has an assignee: the agent whose ticket it is.

- **How a ticket gets one:** you do not assign tickets. The agent that takes
  a ticket from To Do becomes its assignee at that moment.
- **On the board:** the card shows a round badge with the agent's initials,
  followed by its name. Each agent name has its own colour, the same on every
  card, so that with several agents you can tell at a glance whose ticket is
  whose. Hover over it to read what the agent is to the ticket right now.
- **In the ticket:** the box at the top of the Details tab shows the
  same badge and says where things stand: "is working on it now", "did the
  work and handed it over for your review", or "did the work". A ticket that
  no agent has taken says **Unassigned**.
- **It stays.** The assignee remains on the ticket in Review and in Done, so
  you can still see who did the work after the agent has let go of it.
- **Rejected tickets** are nobody's again while they wait in To Do; whichever
  agent takes the ticket next becomes the assignee. The Activity tab then
  also lists everyone who has had it: "Taken by: aider (29 Nov, 10:01), then
  second-agent (30 Nov, 09:12)".
- **Who did which step:** under **Harness Runs** on the Work tab every run ends with "by
  aider (model name)": the agent, and the model it was using for that run.
- **Finding an agent's tickets:** type its name into **Search**.

## Following the agent's work

Open a card and look at its tabs:

- **Comments:** your notes and the agent's progress notes and summaries, oldest
  first. Agent comments are tinted. The tab says how many there are.
- **Activity:** every move, edit and comment with who did it and when, newest
  first.
- **Work**, under **Harness Runs** (once the Aider harness has worked on the ticket): one
  line for every time the harness was started for it, oldest first. Each line
  says which pipeline step it was, when it started, how long it ran and how it
  ended: done, sent the ticket back, asked you a question, failed, stopped by
  you, or ended without progress. Press **Log** on a line to read what that
  run printed, including the model's writing. This is how you find out why an
  earlier step did what it did, after later steps have run.

To tell the agent something, write in the field on the Comments tab and click
**Comment** (or press Command-Return; Control-Return on other systems).
The agent reads all comments when it picks up or re-reads the ticket. This is
also how you answer a question the agent asked in a comment.

## When the agent asks you a question

Sometimes a ticket leaves something essential open, and a wrong guess would
waste the whole run. A pipeline step can then stop and ask you.

- The card gets a **needs your answer** badge, and a yellow line under the
  toolbar names the tickets that wait for you, in whichever project.
- Open the ticket; it opens on its Comments tab. The question is the agent's
  last comment, headed for example "Step 1/6 · Plan · QUESTION for the
  human". A note under the comments reminds you.
- Write your answer in the comment field and press **Answer**. That is all:
  the ticket is picked up again at the same step, and the step is shown your
  answer.
- Meanwhile the harness is not blocked. It works on the other tickets in To
  Do and comes back to this one after you have answered.
- If you would rather not answer, move the ticket out of In Progress (to To
  Do or Backlog); that ends the wait, and the pipeline starts again from the
  first step when the ticket is taken next.
- A model that asks too much can be told not to: in **Pipeline**, click
  **Start** and switch off **Steps may ask me a question**, then save. Steps
  then make an assumption and say so, as before.

## Follow-up tickets the agent suggests

While working on a ticket the agent sometimes notices other work: a bug in
code it was reading, a module without tests, something worth tidying up. It is
told not to do such work as part of the ticket, and it cannot create tickets.
It can suggest one.

- When there are suggestions for the project on screen, the **More** button
  (**···**) in the toolbar carries a dot, and its menu has **Suggestions**
  with their number. Choose it to see them: each has a title, a short
  description, and which ticket the agent was working on.
- **Add to Backlog** turns the suggestion into a normal ticket at the bottom
  of Backlog, in the same project. Its description ends with a line saying who
  suggested it. Groom it like any other ticket before moving it to To Do.
- **Discard** removes it. The agent will not suggest the same title for this
  project again.
- Nothing is ever added to your board without you: a suggestion that you
  ignore just stays in the list.
- One ticket can have at most five suggestions waiting, and one pipeline step
  proposes at most three, so the list cannot be flooded.

## Reviewing

When the agent finishes, the card moves to Review. Open it. You will find:

- The agent's **summary** as the latest comment (Comments tab): what it did,
  the branch or pull request, and how to test it.
- The **docs checklist**, at the top of the Details tab:
  - green "Docs updated" with the list of documentation files the agent says it
    changed, or
  - a highlighted "Docs NOT updated" with the agent's reason.

- **Changes**, on the Work tab (when the ticket was worked on by the Aider
  harness): the files the ticket's branch changes, each with the number of
  lines added and removed. Press **View Diff** to read the changes
  themselves: added lines are green, removed lines red. For a ticket in
  Review the list is fetched when you open it; otherwise press **Show
  Changes**. **Refresh** fetches it again.
- At the foot of the inspector, **Reject…** and **Approve**.

Check the work against the acceptance criteria, and check that the listed docs
really were updated and are correct.

About the Changes section:

- It shows what the ticket's branch added compared with the main branch. Work
  you did on the main branch in the meantime is not part of it.
- You can also look at it while a ticket is In Progress, to see what the
  pipeline has produced so far.
- Once a ticket is merged its branch is removed, so there is no separate diff
  any more; the section says so.
- A very long diff is cut off after about 400,000 characters. The file list is
  always complete.
- Looking at the changes never modifies your project folder.
- For a ticket that is built on work still in Review (see "Starting on work
  that waits for review"), that work is left out: you see what this ticket
  changed, compared with your main branch and the work it is built on.

### What changed since the last review

When a ticket you rejected comes back to Review, you have read most of its
changes before. The **Changes** section of such a ticket opens on what
changed since you took it out of Review: "Since the last review, 2 files
changed on ...". **View Diff** shows that diff, and you can put notes on its
lines as on any other. **Show All Changes** switches to everything the
ticket changed, and **Show Changes Since Last Review** back.

- "The last review" is the last time a person took the ticket out of
  Review: you on the board, or a reviewer who requested changes on GitHub. A
  ticket that was sent back by a failed check, or because a ticket it is
  built on was rejected, was not looked at then, so nothing is counted from
  there.
- What came into the branch from elsewhere since then (your main branch
  moved on, or a ticket it is built on changed) is not shown as the ticket's
  change. Where the two cannot be told apart, because both changed the same
  lines, the diff shows them together and says so.
- The commit a ticket stands at is noted when the harness hands it over for
  review. For a ticket that was handed over by an earlier version, or by an
  agent of your own that does not say which commit its branch stands at,
  all changes are shown, as before.

### Approving

Click **Approve** at the foot of the inspector. A sheet shows the docs
checklist once more and asks you to tick **Docs checked**; then press **Move
to Done**. If you ticked **Docs checked** on the Details tab beforehand, the
ticket moves at once.

Approving a ticket that Aider worked on also merges its branch into your main
branch, so the files appear in your project folder (see "Where the work ends
up").

You can also drag the card to Done; you will be asked to tick "Docs checked"
first. The tick is a reminder for you. It is not recorded.

A ticket whose card says `built on #3` is approved after #3: until then the
board refuses to move it to Done (see "Starting on work that waits for
review").

### Notes on single lines

Most of what is wrong with a change is wrong in a particular place. While a
ticket is in Review, open **View Diff** and click the line you mean: a
field opens under it. Write what should change and press **Add Note** (or
Enter). The note stays under its line, and you can remove it again.

- Any line of a file can take a note: added, removed or unchanged.
- Notes are yours until you reject the ticket. Nothing is sent while you are
  still reading.
- When you reject (the button **Reject with These Notes…** under the diff,
  or the usual way), every note goes to the agent as part of the rejection
  comment, with its file and line number and the line as it stood. With
  notes, the comment field can stay empty, or carry what applies to the
  change as a whole.
- If you approve instead, the notes are dropped.

### Rejecting

1. Click **Reject…** at the foot of the inspector, or drag the card to To Do.
2. Write what needs to change. A comment is required; the ticket cannot be
   rejected without one.
3. If the ticket went through a pipeline, choose under **Start again from**
   where the next round begins. "Step 1" runs the whole pipeline again, plan
   included. If the plan was fine and only the code needs a fix, choose the
   code step (for example "Step 3: Write the code"): the earlier steps are not
   repeated, which saves their model runs. The steps after the one you choose
   all run again.
4. Click **Send Back**.

The card returns to To Do with your comment, and with a badge "starts at step
n" if you chose a later step. The agent picks it up again
according to its priority and sees your comment together with the earlier
history. Be specific: your comment is the agent's instruction for the next
round.

### Teaching the agent with a lesson

If you find yourself rejecting for the same reason again and again, turn the
reason into a **lesson**. In the sheet that asks why you reject, fill in "A lesson for later
tickets" with the rule, in a sentence, worded so that it makes sense without
this ticket: "Every new route has a test", "User-facing text is English,
British spelling". A rejection comment is read once, by the steps of that one
ticket; a lesson stays. From then on the agent is given that rule at every
Report and Code step of every ticket of this project, right after your
general instructions.

Choose **Lessons** in the More menu (**···**) of the toolbar to see the
lessons of the project on screen. There you can add one directly, reword one,
or remove one. The agent can propose lessons as well: when it had to correct
something because its work was rejected or sent back, and thinks the
correction is a general rule, it says so. The menu then says
"1 new" beside Lessons, the More button carries a dot, and a proposal only
counts once you press **Keep**. Discarded proposals are not
made again.

Keep lessons few and general. A project can have 30 lessons in force, and
all of them are read at every step, so a few sharp ones do more than many
vague ones. For long or detailed rules, and for lessons that repeat each
other, a conventions file in the project (see "Read-only context files" in
the settings) is the better place.

### Trying a ticket again another way

To compare models or coding tools on real work, or to see whether a changed
pipeline does a ticket better, open a ticket that is in
Review or Done and look for **Replay** at the end of its Work tab. Choose
what the copy should be done with (a coding tool and a model, or neither, to
replay with the pipeline as it is now) and press **Replay This Ticket**. The copy
lands in Backlog with "(replay ...)" in its title; move it to To Do. It has
the same text and attached files, and is done with the tool and model you
chose in every step, whatever the pipeline says. When it
has been worked on, both tickets show a table with what each took: models,
runs, time, send-backs, tokens and cost. Read the changes of both, keep the
better one, and archive the other.

- A replay has its own branch, started from the base branch. Do it before
  you approve the original: a replay starts from the project as it is, and
  after approval that includes the original's work. And approve only one of
  the two.
- The model and coding tool of a single ticket are not only for replays: a
  script can set the fields `run_model` and `run_tool` of any ticket through
  the API.

## Editing and deleting

- Open a card, change the title, priority, description or acceptance criteria
  and click **Save** at the foot of the inspector (or press Command-S;
  Control-S on other systems). If the agent changes the card while you are
  typing, your unsaved text is kept.
- **Delete…**, at the foot of the inspector or in the menu of a right-click
  on the card, removes the card with its comments and activity. The board
  asks first, because this cannot be undone. If you only want a card out of
  the way, archive it instead.

Avoid rewriting a ticket while it is In Progress; the agent may not notice.
Leave a comment, or move the card back to To Do after editing it.

## Archiving

Archiving puts a ticket away without deleting it. Use it to clear finished
work out of Done, or to shelve an idea you do not want to see every day.
Nothing is lost: the ticket keeps its column, its comments and its history.

**To archive a ticket:** open the card and click **Archive** at the foot of
the inspector, or right-click the card and choose **Archive**. The card
disappears from the board.

**To see archived tickets:** press **Filters** in the toolbar and set
**Show** to "Archived Tickets" (only those) or "Active and Archived"
(everything). Archived cards appear in the column they were in, below the
active ones, without a background, with a thin outline and an `archived`
badge. Set **Show** back to "Active Tickets" to hide them again. They are
hidden every time you open the board.

**To bring a ticket back:** show archived tickets as above, then open the
card and click **Unarchive**, or right-click it and choose **Unarchive**. It returns to the bottom of its column, exactly as it
was.

While a ticket is archived:

- It cannot be dragged or moved to another column. Unarchive it first.
- You can still open it, read it, edit it, add comments and delete it.
- The agent does not see it: it is never offered as the next ticket and the
  agent cannot claim it, comment on it or submit it.

You can archive a ticket in any column. If you archive one the agent is
working on (In Progress), the agent is told to stop when it next reports in,
and it cannot submit that work. When you unarchive the ticket it is In
Progress again with the same agent, which can then continue.

## Taking a ticket back from the agent

If the agent is stuck or working on the wrong thing, drag the card out of In
Progress (for example back to To Do or Backlog). The agent's claim is removed.
Add a comment that explains why.

## Keeping a copy of your data

Everything the board knows is in one file: your tickets with their comments
and attachments, what the agent's runs printed, and all settings. You can
download a copy of it at any time, also while the agent is working: choose
**Download Backup** in the More menu (**···**) of the toolbar (or, in a
browser in which the board is unlocked, open
<http://127.0.0.1:8000/api/backup>); the browser saves a file named
`botthebuilder-<date>-<time>.db`. Or, in a terminal, with your board key:

```sh
curl -fsS -H "X-Board-Key: YOUR-BOARD-KEY" -o botthebuilder-backup.db http://127.0.0.1:8000/api/backup
```

Treat the file like a password. It contains the API keys and the GitHub
token you entered in Settings, your board key and the agent's token, readable
by anyone who has the file.

How to go back to a copy is in the README, under "Keeping a copy of your
data".

### Upgrading

To install a new version, pull the new code and restart: `docker compose up
-d --build` (Docker) or `npm ci && npm start`. A database created by an older
version is upgraded in place on startup; no data is lost and no manual step
is needed.

When a new version changes how the data is stored, the upgrade happens whole
or not at all: if it is interrupted, the database is as it was and the next
start tries again. Before it changes anything, the tool puts a copy of the
database beside it by itself, named after the moment
(`data.db.before-upgrade-2026-12-05T10-15-00-000Z`), and keeps the three
newest of these copies. With Docker they are in the data volume, next to
`/data/data.db`. If the copy cannot be written, the tool does not start and
says so, with the database untouched.

## What runs, and with which rights

For whoever owns the machine. `docker compose up` starts two services, and
builds a third image:

- `harness-image` is not a running service. It only builds `botthebuilder-harness:local`,
  the image the harness container is created from; its own container exits at
  once.
- `botthebuilder`, the board: no Docker socket, read-only, no privileges.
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
`botthebuilder-data` volume). The board is published on `127.0.0.1` only. The
variables named here are listed in the README under "Configuration"; the
security model is described in full in
[TECHNICAL.md](TECHNICAL.md#security-model).

## Connecting your own agent

Instead of the built-in harness, or next to it, any agent that follows
[AGENT_API.md](../AGENT_API.md) can work the board.

### The agent token

The agent endpoints need `Authorization: Bearer <token>`.

- If `AGENT_TOKEN` is set (in `.env`), that value is the token.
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

### Connecting your own agent container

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

Give the agent its instructions, [AGENT_API.md](../AGENT_API.md), for example by
loading them at the start of each run:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" http://botthebuilder:8000/api/agent/instructions
```

Note: the agent token opens the `/api/agent` endpoints only. The human's
endpoints (`/api/items` and the rest) are reachable from `agent-net` too, but
they answer only to the board key (see "The board key"), which agents are not
given.

The API has an interactive reference at <http://127.0.0.1:8000/docs>
(**API Documentation** in the More menu) and an OpenAPI document at
<http://127.0.0.1:8000/openapi.json>.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| The page does not load | Check that the tool is running. With Docker: `docker compose ps` should show `botthebuilder` as healthy. Use `http://127.0.0.1:8000`; the board is only reachable from this computer. |
| "Server unreachable, retrying…" in the toolbar | The tool stopped or is restarting. The board reconnects by itself when it is back. |
| A red message says a rejection requires a comment | You moved a card from Review to To Do without text. Do it again and fill in the comment. |
| The agent never picks up a card | Is the card in To Do (not Backlog)? Is the agent running, and does it have the right token and address? Is another card ahead of it (look for the `next` badge)? |
| The agent reports "401" or "invalid token" | The agent's token does not match. "The agent token" under "Connecting your own agent" says where to find the current token. |
| A card says "on hold" | Open it: the note under the comments says why (a failed step, a used-up budget, a run that got nowhere). Read the last comment, put right what you can, and press **Resume**. |
| The harness button says "Stopped with an error" | Read the yellow line and press **Log**. Either the setup is wrong (a repository or branch that is not there), or three runs in a row failed, which points at the model or an API key. Fix the cause, then press **Start**. |
| The board says it is locked | This browser has not been given the board key yet, or its cookies were cleared. Run `docker compose logs botthebuilder` in the BotTheBuilder folder and open the link in the line "Open the board with this link", or paste the key from the line "Board key". |
| The harness button says "Waiting" | Nothing to do: it goes on by itself when the pause or the 24 hours are over. **Start** ends a pause before a retry at once; a used-up daily budget has to be raised in **Settings**. |
| Creating a repository fails with "Permission denied" | The folder could not be written with the user the harness runs as. This can happen on Linux; set `HARNESS_USER` in `.env` (see "Configuration" in the README). |
| I switched project and my tickets are gone | They are not gone: the board shows one project at a time. Switch back by clicking the project in the panel at the left. The number next to each project says how many open tickets it has. |
| A ticket is in the wrong project | Open it, choose the right **Project** and save. |
| The yellow line says tickets "do not belong to a project" | Those tickets were created while no project was chosen, so there is no folder to work on them in. Click "(no project)" in the panel at the left, open each one and choose its project. |
| A ticket in To Do is never taken, although others are | Its project's folder may be gone from the projects folder (deleted, renamed or moved). The harness passes such a ticket over and goes on with the others. Put the folder back under its old name, or open the ticket and choose another project; it is then taken by itself. If no other ticket can be worked on, the yellow line says which tickets have no folder. |
| A card says "on hold" because its project "has no folder" | The folder of the ticket's project disappeared while the ticket was part-way through the pipeline, so its next step could not be run. Put the folder back, open the ticket and press Resume. |
| A ticket's last comment says a command "could not be run (exit code 127)" | A Test step's command calls a program that is not in the harness image. Change the command in **Pipeline**, or use a harness image that has the program (see "Test steps and the harness image"), then press **Start**. |
| A ticket sits in To Do and the harness button says "Idle" | Look at the card: if it says "blocked by #n", it waits for that ticket to be Done. Approve that ticket, or empty the "Blocked by" field. |
| A ticket stays In Progress and nothing happens | Look for the "needs your answer" badge: the agent asked a question and waits. Open the ticket and reply in a comment. |
| I want to see why an earlier step went wrong | Open the ticket, find the step under **Harness Runs** on the Work tab and press **Log**. The output of the newest 300 runs is kept. |
| The agent ignored the picture I attached | Open **Settings** and, in the pane "General", read the line under the group with **Images attached to tickets**. If it says the model does not accept images, the steps were not shown them. Use a model that can see, or choose "Always show to the model" if you know yours can. A video is never shown to the model. |
| A file cannot be attached | Only PNG, JPEG, GIF and WebP images and MP4, MOV and WebM videos are accepted, up to 20 MB and 100 MB. The file's content decides, not its name: a renamed PDF is still a PDF. |
| The harness button says "Not set up" | Read the yellow line: it names the reason. The waiting tickets have no project, the project's folder is missing, or your local LLM server is not answering. |
| The yellow line says the local LLM server "does not answer" | Your LLM server is not running, or the address in **Settings** (pane "Models") is wrong. Tickets wait and nothing fails; as soon as the server answers, work continues without you pressing anything. |
| Aider stops at once with an authentication error | The API key is missing or wrong. Open **Settings**, add the key again under the right name in the pane "Models", then press **Start**. |
| Tickets sit in To Do and nothing happens | Read the yellow line under the toolbar; it names the reason. Most often the harness is "Not set up" (the yellow line says what is missing), **Start automatically** is switched off (click the harness button to see), or it was stopped and waits for **Start**. |
| Harness stopped because it "could not push" | You have the ticket's branch checked out. Switch to another branch and press **Start**. |
| A message says a ticket "has more than one branch" | The repository holds two branches whose names start with that ticket's number (`botthebuilder/7-...`), usually left by an older version when a ticket was renamed while it was worked on. Look at both (`git log main..<name>`), delete the one that does not hold the work (`git branch -D <name>`), then approve the ticket again, or press **Resume** if it is on hold. |
| A message says to "set the base branch in Settings" | You have a ticket's branch checked out, and your repository has neither a `main` nor a `master` branch that could be taken as its main branch. Enter the name of your main branch as **Base branch** in **Settings**. |
| I cannot find Aider's changes | Until you approve the ticket they are on the branch named in its summary. Moving the ticket to Done merges them into your main branch. If the ticket is in Done without a green `merged` badge, open it and press **Merge Now** on its Work tab. |
| A ticket will not move to Done | Its work could not be merged; the red message says why. Usually you have uncommitted changes in the project folder that the merge would overwrite, or your main branch conflicts with the ticket's work. Nothing was changed. For uncommitted changes: commit them and approve again. For a conflict: press **Send Back** when the board asks whether to send the ticket back to the agent. |
| A ticket will not move to Done because it "is built on the work of" another | It was started on top of work that is still in Review, and its branch holds that work. Approve the ticket it names first, then this one. |
| A ticket I had in Review is back in To Do, and I did not move it | A ticket it was built on was rejected or taken out of Review, so its work no longer fits. The ticket's last comment, by BotTheBuilder, names that ticket. It is taken again by itself when that ticket is in Review again. |
| The changes of a ticket show less than I expect | If the line above the files begins "Since the last review", you are shown what changed since you rejected the ticket: press **Show All Changes**. If the card says `built on #3`, the work of #3 is left out on purpose; open #3 for it. |
| The ticket is Done and merged, but I still do not see the files | Your project folder is probably on another branch. Run `git checkout main` there (or whichever your base branch is). |
| A ticket is on hold because a run "ended without making progress" | A harness finished without completing its step, so it was not started again for that ticket. Open the ticket, press **Log** on its last harness run (Work tab) to see what happened, then **Resume** (Comments tab). |
| A ticket keeps going back and forth between two steps | A step keeps finding its requirements unmet. It stops by itself when the send-back limit is used up, and the ticket then reaches Review marked "not all steps satisfied". To stop it sooner press **Stop**, read the latest "sent back" comment, and either add a comment with guidance and press **Start**, or loosen that step's requirement in **Pipeline**. |
| A card in Review says "not all steps satisfied" | The send-back limit was used up before every step was satisfied. Open the card and read the comment marked "NOT SATISFIED". Reject the ticket with guidance, or raise the limit in **Pipeline** if more rounds would help. |
| A step never sends anything back although it should | Say in that step's instructions exactly what must be true and that the ticket is to be sent back otherwise. Also check that "Send-backs per ticket" in **Pipeline** (under **Start**) is not 0. |
| A step was stopped because the model "got stuck repeating the same lines" | The model went round in circles and was cut off. Press **Start** to try the step again; a second attempt usually goes differently. If it keeps happening, make that step's instructions in **Pipeline** shorter and more specific, or check the sampling settings (temperature, repetition penalty) of your model server. |
| A card says "on hold" because the harness container "hung" | The program that runs a step ended neither by itself nor at the time limit, so it was stopped after three times the time limit plus ten minutes. Open the ticket, look at the log of that run under Runs, and press Resume to run the step again. If your model is simply slow, raise "Time limit per step" in Settings first. |
| A step takes very long | Probably a slow model that thinks at length; with a model on your own computer, several minutes per step is normal. Press **Log** to watch it write. If the log shows the same lines again and again, the harness stops the step by itself. Lower "Time limit per step" in **Settings** to cut slow steps off sooner, or press **Stop**. |
| A step seems to have forgotten what was agreed earlier | On a long ticket the model is given a summary of the older comments. Open the ticket and, on its Comments tab, press **Read the summary the model is given**. If the point is missing, say it again in a comment (your comments are always passed on word for word), or press **Discard the summary**. See "Long tickets". |
| A review says it does not cover some files | The change needed more parts than "Read longer changes in up to" allows. Raise that number in Settings (pane "Long Tickets") and send the ticket through the review again, or split the work. |
| Steps I put side by side run one after the other | Each needs a harness container, and "Tickets worked on at the same time" in Settings is the limit for all of them. Raise it to 2 or more. |
| A step in my pipeline never runs | No arrow leads to it. Open **Pipeline**: the list under the blocks names it. Point another step's "When satisfied" or "When not satisfied" at it, or remove it. |
| A step's comment looks cut off or odd | Open the ticket and read the step comments in order; each later step builds on them. You can add your own comment with corrections and press **Start**, or reject the ticket later with guidance. |
| A card stays In Progress forever | The agent may have stopped. Take the ticket back (see "Taking a ticket back from the agent") so it can be claimed again. |
| Import says "The first line must be a header row" | Add a first line that names your columns, for example `title,description,priority`, and remove columns the import does not know. |
| Import says a line "has 4 fields but the header has 2" | A value on that line contains the separator (often a comma). Put the value in double quotes. |
| A card disappeared | First look for a line under the toolbar that says "Showing ... of ..." and click **Clear Filters**; a filter may be hiding it. If it is still missing it was probably archived: press **Filters** and set **Show** to "Archived Tickets" to find it, then open it and click **Unarchive**. If it is not there either, it was deleted; deleted cards cannot be restored. |
| The board looks empty or is missing cards | A filter is set (a line under the toolbar says "Showing ... of ..."). Click **Clear Filters**. |
| A date filter seems one day off | Days are counted in your computer's time zone, and both the from and the to day are included. |
| A card cannot be dragged | It is archived (no background, with an `archived` badge). Open it and click **Unarchive** first. |
| Drag and drop does not work on a touch screen | Open the card and use **Status** instead. |
| A key does nothing | Single keys only work while you are not typing in a field and no sheet is open. Click on an empty part of the board, or press Escape, and try again. Press **?** for the list of keys. |
| The board is not in my Mac's accent colour | Only some browsers pass the accent colour on to a page. Safari does; Chrome uses its own blue. |
| My text shows `**stars**` instead of bold | Markdown is shown as typed; it is not rendered. |
