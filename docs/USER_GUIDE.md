# User guide

For the human programmer. This is how you hand work to the coding agent and
check what comes back.

## The idea

You write tickets and decide which are ready. The agent takes ready tickets
one at a time, does the work and hands each one back for review. You approve
it or send it back with a comment. Nothing reaches Done without you.

| Column | What it means | Who moves items out |
| --- | --- | --- |
| Backlog | Ideas and drafts. The agent ignores this column. | You |
| To Do | Ready for the agent. | The agent (or you) |
| In Progress | The agent is working on it. | The agent (or you) |
| Review | The agent is finished and waits for you. | You |
| Done | Approved. | You |

You can move any card anywhere. The agent can only take a card from To Do and
hand it over to Review.

## Opening the board

Start the tool (see the README) and open <http://127.0.0.1:8000>.

The first time in a browser, the board says it is locked and asks for its
key. That is on purpose: the agent's own programs can reach the board too,
and the key is what keeps them from approving their own work. The key is
printed when the tool starts. In the BotTheBuilder folder, run
`docker compose logs botthebuilder` and either open the link in the line
"Open the board with this link once per browser", or copy the key from the
line "Board key" into the dialog. The browser then remembers it for a year.

The board refreshes every few seconds, so cards move on their own when the
agent claims or submits something. You never need to reload.

## A tour of the screen

- **The panel at the left:** the name BotTheBuilder at its top, and under
  **Projects** every project, the one whose tickets you are looking at
  highlighted, with **New project** to create one (see "Projects"). You can
  make the panel wider or narrower, or minimise it; minimised, it shows the
  mark "B" and the initials of each project.
- **Top bar:** "API docs" opens the API reference, "Import CSV" creates many
  tickets at once, and "New item" creates one. **Suggestions (n)** appears
  when the agent has proposed follow-up tickets for the project on screen
  (see "Follow-up tickets the agent suggests").
- **Harness box** (top bar, when the Aider harness is available): what the
  harness is doing, with **Auto-start**, **Start**, **Stop** and **Log** (see
  "Letting Aider do the work").
- **Filter bar:** the row under the top bar. It narrows down which tickets
  the board shows (see "Filtering the board"). The **Filters** button in the
  top bar hides and shows it.
- **Board:** five columns. Each shows how many cards it holds, or for example
  "3 of 7" when filters hide some of them.
- **Card:** the title, a priority badge such as `P1`, and the ticket number.
  - A round badge with initials and a name, for example **AI aider**, is the
    **assignee**: the agent that took the ticket (see "Assignees").
  - A `step 3/6: ...` badge shows which pipeline step the card is on, and how
    often the ticket was sent back a step.
  - A green `merged` badge means the ticket's work has been merged into your
    main branch and is in the project folder.
  - A yellow `not all steps satisfied` badge on a card in Review means the
    pipeline could not satisfy one of its steps (see "The pipeline").
  - A `next` badge in To Do marks the card the agent will take next.
  - Cards in Review also show the docs checklist (see "Reviewing").
  - A faded card with a dashed border and an `archived` badge is an archived
    ticket. You only see these when the **Show** filter includes archived
    tickets.
- **Side panel:** click a card to open it on the right. Close it with the × or
  the Escape key.
- **Messages:** short notices appear at the bottom left. Red ones are errors,
  for example when a move was refused.

**Closing a pop-up.** Settings, the Pipeline editor, a log, the changes of a
ticket and every other window that opens in the middle of the screen close
in three ways: their own Close or Cancel button, the Escape key, or a click
on the dimmed area around them. Closing one this way saves nothing: what you
typed and did not save is gone, the same as with Cancel. The window that asks
for the board key is the exception; it only goes away with the key.

## Projects

Every ticket belongs to a project. A project is a folder on your computer: one
of the git repositories in your projects folder. The board shows the tickets
of one project at a time.

- **Switching project:** click it in the **Projects** panel at the left. The
  board then shows that project's tickets and nothing else. The project on
  screen is highlighted. Next to each name you see how many open tickets it
  has.
- **Making the panel wider or narrower:** drag its right edge. (With the
  keyboard: move to the edge with Tab and press the left or right arrow key.)
- **Minimising the panel:** press **«** at its top, drag the edge far to the
  left, or double-click the edge. The panel shrinks to a narrow strip that
  shows only the initials of each project, such as "BT" for BotTheBuilder,
  each in its own colour. Rest the pointer on one to read its full name and
  ticket count; click it to switch. **»** opens the panel again at the width
  it had. Your browser remembers the width and whether it was minimised. On a
  narrow screen (a phone) the panel is always minimised.
- **New tickets** go into the project on screen. So do tickets you import.
- **A new project:** press **New project** at the bottom of the panel (a
  **+** when it is minimised) and type a name (letters, digits,
  dots, hyphens and underscores, up to 64 characters, starting with a letter
  or digit). A new folder with that name appears in your projects folder. It
  is a git repository with a `README.md` and one first commit on the branch
  `main`, and the board switches to it. If something with that name already
  exists there, nothing happens to it and you are told so.
- **Moving a ticket to another project:** open the ticket, choose another
  **Project** and save. It disappears from this board and appears at the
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
- If your project is not in the list, it is not directly inside the projects
  folder; the README explains how to point the folder elsewhere.

## Creating an item

1. Click **New item**.
2. Enter a title. Add a description and acceptance criteria if you already know
   them. Both accept markdown, shown as you typed it.
3. Set the priority. Lower numbers are done sooner; `0` is the most urgent. The
   default is 3.
4. Add images or videos if they help (see "Attaching images and videos").
5. Click **Save**. The item appears at the bottom of Backlog.

## Attaching images and videos

A picture often says what words do not: a screenshot of the bug, a sketch of
the layout you want, a photo of an error message. Every ticket has an
**Attachments** section in its panel.

- **Adding:** press **Add images or videos…** and choose files; or copy a
  screenshot and paste it (Ctrl+V or Cmd+V) while the ticket is open; or drag
  files from your file manager onto the panel. On a new ticket the files are
  kept until you press **Save**; on an existing ticket they are stored at
  once.
- **What can be attached:** PNG, JPEG, GIF and WebP images up to 20 MB each,
  and MP4, MOV and WebM videos up to 100 MB each. At most ten files per
  ticket. Other kinds of files are refused.
- **Looking at them:** each attachment has a small preview; click it to open
  the file in a new tab. Videos play in the panel.
- **Removing:** press **Remove** next to the attachment.
- The card shows how many files a ticket has.

What the agent does with them:

- If the model accepts images, every pipeline step is shown the ticket's
  images together with its text. With a model on your own computer,
  BotTheBuilder asks your LLM server whether the model accepts images and
  tells you in **Settings**, under **Images attached to tickets**.
- If the model does not accept images, the steps are told that there are
  attachments they cannot see, so that they do not guess. Describe in words
  what matters in the picture.
- Videos are never shown to the model, even if your model could process
  them: Aider, which talks to the model, cannot send video. Attach a few
  screenshots of the important moments as well.
- The images are never added to your repository.

## Importing many items at once

If you already have a list of tickets, for example in a spreadsheet, you can
create them all in one go.

1. Click **Import CSV**.
2. Paste your list into the box. Either:
   - copy the cells straight from a spreadsheet (Excel, Google Sheets,
     Numbers), including the header row, or
   - paste CSV text.
3. Click **Import**. Every row becomes an item at the bottom of Backlog, in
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
- You can import up to 1000 items at a time.

The import is all or nothing. If any line has a problem, nothing is created
and the box shows which lines to fix, for example "Line 3: title is required".
Correct them and click **Import** again; your text stays in the box.

Imported items are ordinary items: groom them and move them to To Do like any
other.

## Grooming: getting an item ready

The agent works from what the ticket says, so make it specific before you
release it.

1. Click the card in Backlog.
2. Write a clear **description**: what to build or fix, and any constraints.
3. Write **acceptance criteria**: a short list of checks that define done. This
   is what you will review against.
4. Set the **priority** and click **Save**.
5. Drag the card to **To Do**.

To take a ticket back before the agent starts, drag it from To Do to Backlog.

A card in Backlog or To Do that carries the badge **needs detail** has next to
no description, or no acceptance criteria. The agent would have to guess.
Hover over the badge to see which it is. If you would rather not have such
tickets worked on at all, tick "Only take tickets from To Do that say
enough" in the harness **Settings**: they then wait in To Do until you have
filled them in, and the yellow line under the top bar names them.

## Planning tickets from a goal

You do not have to write every ticket yourself. Press **Plan tickets** in the
top bar (it is there when a project is chosen and the harness is set up),
describe what you want, and press **Propose tickets**.

- The agent starts within a few seconds, reads the project, and writes the
  tickets it would need: at most twelve, each with a description, acceptance
  criteria, a priority, and the tickets that must be done before it. It
  changes nothing in the project. With a slow model this takes a few
  minutes; you can close the dialog and come back.
- The proposal then appears in the dialog. Read it. Untick what you do not
  want, and press **Create the ticked tickets**.
- The tickets land in **Backlog**, in the proposed order, with "Blocked by"
  filled in where one builds on another. They are ordinary tickets from then
  on: edit them, reorder them, and drag them to To Do when you are happy.
- If nothing usable came of it, the dialog says why. **Try again** repeats
  it; **Discard** drops it. Writing the goal more concretely usually helps
  more than trying again.
- A proposal you do not decide on stays in the dialog until you do.

A good goal says what should be possible afterwards and anything that must
not change. It does not need to say how: finding the files is the agent's
part.

## Which item the agent takes next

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
  starts from code that contains it. (If you switched "merge on Done" off in
  the settings, merge the branch yourself before the next ticket starts.)
- If a ticket it waits for is moved out of Done again, it is blocked again.
- To remove a dependency, empty the field and save. Deleting a ticket removes
  it from the "Blocked by" lists of the others.
- Tickets can wait for tickets of another project.
- The board refuses a circle (#3 waits for #5 and #5 for #3), because neither
  could ever start.
- You can still move a blocked ticket by hand; only the agent is held back.

## Letting Aider do the work

BotTheBuilder can run the agent for you: an Aider "harness" that picks up To Do
tickets by itself. If the top bar shows a **Harness** box, it is available.

### Setting it up

You do this once, in the board.

1. Choose your **project** in the panel at the left (see "Projects" below).
2. Press **Settings** in the Harness box.
3. Tell it which model to use. Either:
   - **Local LLM server:** if you run a model on your own computer, enter its
     address here, for example `http://localhost:8080`. Nothing else is
     needed; skip step 4. Or:
   - **Model:** the name of a hosted model, for example `sonnet`.
4. For a hosted model, under **API keys and provider settings** type the name
   of your provider's key (the field suggests common ones, such as
   `ANTHROPIC_API_KEY`), paste the key as the value and press **Add or
   replace**.
5. Press **Save settings**.

With a local LLM server, the dialog tells you after saving what it found at
that address, for example "Detected an OpenAI-compatible server offering 1
model. Aider will use: ...". If it says the server does not answer, check the
address and that the server is running. If the server has several models, the
**Model on that server** list lets you pick one; "Automatic" uses the first.
The model is checked again before every ticket, so you do not need to come
back here when you load a different one.

These settings are shared by all your projects. What one project needs
differently goes into the section "Only for the project ..." further down in
the same dialog; see "Settings of one project" below.

The other fields are optional:

| Field | Use it to |
| --- | --- |
| Coding tool | Choose what does the work of a step. **Aider** is built in and works with every model. **Claude Code** works more on its own (it reads files, runs your tests and tries again) but has to be added to the tool first and needs an Anthropic API key; whoever set the tool up can do that (README, "Coding tools"). A single step can use a different tool, see "The pipeline". |
| Time limit per step | Stop the coding tool if one pipeline step takes longer than this many minutes. |
| Delivery of approved work, GitHub token, checks | Review and merge on GitHub instead of on your machine. See "Reviewing on GitHub instead" below. |
| Keep a download cache per project | Make test steps faster: packages your project installs (with `npm ci`, `pip install` and the like) are downloaded once and kept, instead of once per step. |
| Long tickets | When the conversation on a ticket is summarised for the model, and how a large change is read. See "Long tickets" below. |
| Try a step again by itself... | How often a step is repeated without you when the model provider had trouble. See "When a step fails" below. |
| Send a message to this address... | Be told when a ticket needs you. See "Being told when you are needed" below. |
| Budgets | Limit what the work may use, per ticket and per 24 hours, in US dollars and in tokens. 0 means no limit. See "What it costs, and budgets" below. |
| Tickets worked on at the same time | Let the harness work on several tickets side by side. 1, the default, means one ticket after the other. See "Several tickets at the same time" below. |
| Base branch | Start ticket branches from a particular branch. Empty means the branch you have checked out. |
| Read-only context files | Give Aider files to read but not change on every ticket, such as your conventions. |
| Extra Aider arguments | Pass further options to Aider, for example to run your tests after each change. |
| Images attached to tickets | Decide whether the model is shown the images you attach. "Automatic" shows them if the model accepts images, which the line below the field tells you. "Always" is for a local server that does not report it. "Never" keeps them away from the model. |
| When I move a ticket to Done, merge its branch... | Ticked (the default): approving a ticket puts its files into your project folder. Unticked: tickets stay on their branches and you merge them yourself. |

**Settings of one project.** Projects differ: one is on the branch `develop`,
another has its own conventions file or test command. While a project is on
screen, the Settings dialog has a section **Only for the project "name"**
with three fields: **Base branch**, **Read-only context files** and **Extra
Aider arguments**.

- An empty field means "as above": the project uses the shared setting, which
  the greyed-out text in the field shows.
- Fill a field in and press **Save project settings**, and tickets of this
  project use that value. Other projects are not affected.
- To go back to the shared setting, empty the field and save.
- A project can also have its own pipeline; see "The pipeline" below.
- Model, API keys, the time limit and "merge on Done" are always the same for
  all projects.

Things to know about the settings:

- They apply from the next ticket. A harness that is already running finishes
  its ticket with the settings it started with.
- A key you stored is never shown again. The list only says "set (hidden)".
  To change it, add it again under the same name; to delete it, press
  **Remove**.
- If the dialog mentions settings "provided by the .env file", those were set
  up outside the board and act as defaults. What you save here wins.

### What happens

1. You move a ticket to To Do.
2. Within a few seconds the harness starts and the card moves to In Progress
   with the agent as its assignee, for example **AI aider**.
3. The ticket goes through the **pipeline**, one step after the other. The
   card shows where it is, for example `step 3/6: Write the code`, and so does
   the Harness box. After each step a comment appears on the ticket with what
   that step produced.
4. After the last step the card moves to Review with a summary and the docs
   checklist.
5. If more tickets wait in To Do, the next one starts, most urgent first.
   Unless you change the setting below, there is only ever one harness,
   working on one step of one ticket.
6. When there is nothing left to do the status is "idle" until you add more.

### Several tickets at the same time

By default the harness finishes one ticket before it takes the next. If your
model can take it, let it work on several at once: open **Settings**, set
**Tickets worked on at the same time** to 2 or more, and save.

- That many tickets are then In Progress together. The Harness box names each
  one that is being worked on with its step, for example
  `running · #12 step 3/6, #14 step 1/6`.
- The tickets do not disturb each other: each is worked on in its own copy of
  the project, on its own branch. They can belong to the same project or to
  different ones.
- Tickets that build on each other should not run side by side. Say so with
  **Blocked by** in the later ticket; it then waits until the earlier one is
  Done. Two tickets that change the same lines independently give a merge
  conflict when the second one is approved, which the board offers to hand
  back to the agent.
- **Log** shows one harness at a time; with several at work, choose the
  ticket at the top of the log dialog.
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

| Step | What you get on the ticket |
| --- | --- |
| 1. Plan | An implementation plan: what will change, where, which tests and docs. |
| 2. Check the plan against the codebase | The plan checked against your real code and corrected: the final plan. |
| 3. Write the code | The code, committed on the ticket's branch. |
| 4. Review the code | A list of review findings, each marked must fix, should fix or nit. |
| 5. Fix the review findings | The fixes, committed on the same branch (or "no changes were needed"). |
| 6. Quality assurance | A check of every acceptance criterion. If one is not met, the ticket goes back to step 5. |

Every step is done by a completely fresh harness that knows nothing of the
other steps except what is written on the ticket. That is deliberate: the
reviewer does not share the thoughts of whoever wrote the code, and nothing
left over from one step can confuse the next. Each step reads the ticket, all
its comments (which include the results of the earlier steps) and the code on
the ticket's branch.

**To change the pipeline,** press **Pipeline** in the Harness box. The editor
opens in place of the board; **← Board** takes you back.

It shows the pipeline as it runs. Every step is a block, from **Start** on
the left to **Your review** on the right, and arrows show where a ticket
goes. Each block carries the step's number and name, its kind, and what does
it (the coding tool and model, or the command).

- **To change a step,** click its block. Its settings appear to the right of
  the blocks. What you type shows on the block at once.
- **To add a step,** press the **+** in the gap where it should go. A new,
  empty block appears, highlighted until it has a name and instructions.
- **To move a step,** drag its block onto another gap. Or click it and use
  **← Move left** and **Move right →** in its settings.
- **To remove a step,** click it and press **Remove this step**.
- **To see what applies to every step,** click **Start** (or the empty space
  around the blocks).
- **Nothing you do here reaches the harness until you press Save pipeline.**
  A yellow "Changes not saved" label tells you there is something to save. If
  you leave the editor, switch project or close the page with unsaved
  changes, you are asked first.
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
- Each step has a **name**, a **kind** and **instructions**.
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
    quality assurance if you want that step to look at the result.
  - Kind "Test" means the step runs a **command** instead of asking the model,
    for example `python3 -m unittest` or `make test`. It has a command field
    in place of the instructions. If the command succeeds the ticket moves
    on. If it fails, the ticket goes back to the last Code step before it,
    with the command's output, so that step can fix what is broken. A Test
    step must come somewhere after a Code step.
- You can have 1 to 12 steps.
- **Reset to the default steps** brings back the six steps above.

**Steps side by side.** Some checks do not depend on each other: a code
review, a security review, your test suite. They can run at the same time.

- Drag a block onto another block (not onto a gap), or press **+ beside**
  under a block. The two now stand in one framed column.
- Or click a step and choose under **Its place**, "This step runs": "Side by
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

**Where a ticket goes next.** Click a step and look under **Where the ticket
goes from here**. There are two ways out of a column:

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
- **How often a ticket may be sent back a step** is the limit for the loops
  described below.
- For the simplest behaviour, keep a single Code step.
- Write the instructions as you would brief a colleague for that one job. The
  harness adds the ticket, its comments and, for Report steps, the changes
  made so far; you do not need to repeat those.

**A pipeline for one project.** At the top of the editor, **These steps are
for** says whose pipeline you are looking at: **All projects** (the shared
one) or **Only the project "name"** (the project on screen).

- A project without its own pipeline uses the shared one. Choose "Only the
  project ..." and you see the shared steps as a starting point; change them
  and press **Save pipeline**, and this project has its own. A typical reason:
  a Test step whose command only makes sense for this project.
- From then on the editor opens on the project's own pipeline while that
  project is on screen, and changes to the shared pipeline no longer reach
  it.
- **Use the shared pipeline for this project again** removes the project's own
  pipeline.
- The step badge on the cards counts in the steps of the project on screen.

Things to know:

- **A Test step is the one hard check in the pipeline.** Every other step is
  the model's judgement. Put a Test step right after a Code step ("Write the
  code", "Fix the review findings") with the command that runs your project's
  tests. On the ticket you see, for example, "Step 4/7 · Run the tests · sent
  back to step 3 (Write the code)" with the failing output, then step 3 and
  the tests again.
- **The command runs inside the harness container**, in a fresh copy of the
  project. The harness image has Python with pytest, Node.js with npm, git
  and make, so commands such as `npm test`, `node --test`, `pytest`,
  `python3 -m unittest` and `make test` work. Packages your project depends on
  are not there: install them in the command, for example
  `npm ci && npm test` or `pip install -q -r requirements.txt && pytest`. If the command calls a
  program that is not installed, the harness stops with an error that says so
  (it does not send the ticket back); the README explains how to add more
  tools to the image.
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
- **Sending back is limited.** The Pipeline editor has the field "How often a
  ticket may be sent back a step" (3 unless you change it; 0 means never).
  When a ticket has used that up and a step is still not satisfied, the
  ticket moves on anyway so that it does not go round in circles. It then
  arrives in Review with a yellow "not all steps satisfied" badge, a warning
  in the summary, and the step's complaint in a comment marked "NOT
  SATISFIED". Treat such a ticket with suspicion: read that comment, then
  reject it with guidance or fix it yourself.
- Changing the pipeline applies from the next step that starts. A ticket that
  is part-way through carries on at the same position in the new list.
- If you reject a ticket, it goes through the whole pipeline again, on the
  same branch, with your comment and everything from the first round in view.
- More steps mean more waiting. With the default pipeline the model runs six
  times per ticket; with a slow model on your own computer that can take a
  while. The **Log** shows the model writing as it goes.

### Long tickets

Every step is given the ticket, all comments on it and (for report steps) the
changes made so far. On a ticket that went back and forth a few times, or
that changes a lot of code, that becomes more than the model can read at
once. A model on your own computer reaches that point soonest. BotTheBuilder
deals with it in two ways, both switched on from the start.

**The conversation is summarised.** Once the comments on a ticket add up to
more than 30,000 characters, the model first writes a summary of the older
ones. After that, each step gets:

- the summary instead of the older comments,
- everything **you** wrote in them, word for word,
- and the newest comments in full.

Nothing changes for you: you still see every comment. In the ticket, above
the comments, a line says what the model is given, and older comments carry a
small "in the summary" label.

- **Read the summary the model is given** shows the summary. Read it when a
  step seems to have forgotten something: if it is not in the summary and not
  in your own comments, the model no longer knows it.
- **Summarise for the model** asks for a summary on this ticket now, however
  short the conversation. It is written when the ticket's next step starts
  (writing it takes the model), and covers everything but the newest comment.
- **Discard the summary** throws it away. The model is given the whole
  conversation again, until it is summarised anew.

**A large change is read in parts.** A report step (a review, say) is shown up
to 20,000 characters of the ticket's changes at once. A larger change is
broken into parts of that size. The model reads them one after the other and
takes notes on each, then writes its result from the notes. So that it knows
how the parts hang together, each part comes with an index: which files and
lines every part holds, which functions and variables it adds or changes, and
which of them it uses from another part. The step's comment then begins with
a line such as "The changes for this ticket (45,210 characters of diff) were
read in 3 parts."

The three numbers are in **Settings** under "Long tickets":

| Setting | What it does |
| --- | --- |
| Summarise the conversation ... once it is longer than this many characters | 30,000 to begin with. 0 means never by itself; the button on a ticket still works. |
| Show a report step this many characters of a ticket's changes at once | 20,000 to begin with. The size of one part. |
| Read longer changes in up to this many parts | 8 to begin with. 0 means a longer change is cut off instead, as it used to be. |

Things to know:

- These are characters, not tokens. About four characters make a token, so
  20,000 characters are some 5,000 tokens. If your model has a small context
  window, lower the first two numbers; 4,000 is the least.
- Reading in parts takes longer: the model is asked once per part and once
  more for the result. A change in three parts takes about four times as long
  to review as a small one.
- If a change needs more parts than the limit, the rest is listed in the
  index but not read, and the step's comment names the files it did not
  cover. Raise the limit, or split the work into smaller tickets.
- The index is a guide to what is where. It finds the usual ways of defining
  a function or variable in JavaScript, TypeScript, Python, Go and Rust; it
  does not understand the code.
- If a summary cannot be written, the step is done with the whole
  conversation, and its log says why.

### Reviewing on GitHub instead

If your project is on GitHub you can have each ticket's work arrive there as
a pull request, and review, run your checks and merge where you are used to.

1. In **Settings**, under "GitHub", paste a **GitHub token** and choose
   "Open a pull request on GitHub when a ticket is ready for review". To do
   that for one project only, leave the setting as it is and choose it under
   "Only for the project ..." further down.
2. From then on, when a ticket reaches Review, its branch is pushed and a
   pull request is opened. The card shows `PR #12`; open the ticket for the
   link.
3. The card also shows how the pull request's checks stand: "checks
   running", "checks pass" or "checks fail". Hover over it for the names of
   the failing ones. If you tick "When the checks of a pull request fail,
   send the ticket back to the agent", a failing check rejects the ticket by
   itself, and the agent gets what failed.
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
press **Open pull request** in the ticket's "Delivery" section.

**Issues.** In the project's section of the Settings dialog, **Import GitHub
issues** creates a Backlog ticket for each open issue that does not have one
yet. Press it again whenever you like; issues are never imported twice.

### Where the work ends up

While Aider works on a ticket, and while the ticket waits for you in Review,
your project folder does not change. The work is kept on a git branch in your
repository, named after the ticket, for example `botthebuilder/7-add-csv-export`. The
summary on the card names it.

**When you approve the ticket (move it to Done), the work is delivered:** the
branch is merged into your main branch and the new and changed files appear
in the project folder. The card gets a green `merged` badge and a comment
says what was merged where. The ticket's branch is then removed, because
everything on it is now on the main branch.

To look at the work before you approve, check the branch out in your project
folder:

```sh
git checkout botthebuilder/7-add-csv-export
```

Switch back to your main branch (`git checkout main`) before approving, so
that the files arrive in the folder you are looking at.

A ticket is only moved to Done if its work could be delivered. If it could
not, the card stays in Review and a red message says why:

- You have changes in the project folder that you have not committed, and the
  merge would overwrite them. Commit or put them aside, then approve again.
- Your main branch has changed in a way that conflicts with the ticket's
  work (both changed the same lines). The board then asks: **Send ticket #n
  back to the agent to resolve the conflict?**
  - **OK:** the ticket returns to To Do with the conflict as its instruction,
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

If you would rather merge yourself, untick **When I move a ticket to Done,
merge its branch...** in **Settings**. A ticket that is in Done but not merged
shows a **Merge the ticket's branch now** button when you open it.

If you reject a ticket, the harness picks it up again, continues on the same
branch and is given your comment. If you have that branch checked out when it
tries to deliver its commits, it cannot update it and stops with a comment
that says so; switch to another branch and press **Start**.

### The controls

| Control | What it does |
| --- | --- |
| **Auto-start** | Ticked (the default): a harness starts by itself for each ticket in To Do. Unticked: tickets wait until you press Start, and each press does one ticket. |
| **Start** | Starts a harness now, for one pipeline step. Also the way to continue after you stopped it, after it stopped altogether with an error, and when you do not want to wait for a pause to end. A ticket that is on hold is continued with **Resume** in the ticket, not with Start. |
| **Stop** | Stops the harness. A ticket it was working on stays In Progress and is continued at the next Start. |
| **Pipeline** | Opens the pipeline editor: the steps every ticket goes through. |
| **Settings** | Opens the harness settings: repository, model, API keys and the optional fields above. |
| **Log** | Shows what the current or most recent harness and Aider printed, most recent at the bottom, including the model writing its answer as it goes. With several tickets under way, a list at the top chooses whose. It covers one step: when the next harness starts, the log starts over. The logs of earlier steps are kept with their ticket: open the ticket and look under "Harness runs". |

Whenever tickets are waiting in To Do but will not be picked up by
themselves, a yellow line under the top bar says why and what to do: the
harness is not set up, it stopped with an error, you stopped it, it is
waiting, or Auto-start is off. The same line names tickets that wait for
your answer and tickets that are on hold.

Once you have read it you can close the line with the **×** at its right end.

- Closing only hides the message. It changes nothing about the harness: one
  that has stopped stays stopped until you press **Start**, and the status
  text in the Harness box still says so.
- The message stays closed, also after reloading the page, for as long as it
  would say the same thing.
- It comes back when there is something new to say (a different problem, or a
  ticket that waits for your answer), and when the same thing happens again
  after it had been resolved.

The status text tells you where things stand:

| Status | Meaning |
| --- | --- |
| idle | Nothing to do, or waiting for tickets. |
| running · #7 step 3/6: Write the code | Working on that step of that ticket. |
| starting the next step of #7… | One step is finished and a fresh harness is about to start for the next step. |
| starting the next ticket… | A ticket was handed over and a fresh harness is about to start for the next ticket. |
| starting… | Being started. The very first time this can take minutes. |
| running | Working on a ticket. |
| stopped by you | You pressed Stop. It stays stopped until you press Start. |
| stopped with an error | Something is wrong with the setup, or three runs in a row failed (see below). It stays stopped until you press Start. |
| waiting | Nothing is wrong: the budget for 24 hours is used up, or the model provider had trouble and the harness is pausing before it tries again. It goes on by itself. |
| not set up | No repository is chosen yet, the chosen one can no longer be used, or your local LLM server is not answering. The yellow line says which. For the first two press **Settings**; for the last, start your LLM server and the harness carries on by itself. |
| launcher unreachable | The part that starts the harness is not running. |

### When a step fails

A step fails when the coding tool fails or takes too long, the model gets
stuck repeating the same lines or writes without end, a report step ends
without an answer, or the first code step finishes without changing anything.
The harness then:

- leaves the ticket In Progress, at the step that failed,
- adds a comment to the ticket that says what happened, with the last output,
- puts the ticket **on hold**: the card gets an "on hold" badge and the
  yellow line names it,
- and goes on with the other tickets.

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
status says "waiting" and until when; nothing else is started meanwhile.
How often it tries is the setting "Try a step again by itself..." (2 unless
you change it; 0 switches it off). Press **Start** if you do not want to
wait. When the tries are used up, the ticket is put on hold like any other
failed one.

The harness stops altogether, until you press **Start**, in three cases: you
pressed **Stop**; the setup is wrong (the status says "stopped with an
error", and **Log** shows why); or three runs in a row have failed, which
usually means the model or a key is wrong rather than the tickets. The
yellow line says which.

### Being told when you are needed

You do not have to watch the board. In **Settings**, under "When something
goes wrong, or needs you":

- **A message to an address of yours.** Enter an address that accepts a
  message (many chat and notification services give you one, often called an
  "incoming webhook") and tick what you want to hear about: a question from
  the agent, a ticket ready for review, a ticket put on hold, the harness
  having stopped. **Send a test message** tells you whether it arrives. The
  address is kept like a key and never shown again; type a new one to replace
  it, or a single `-` to remove it. The message contains the ticket's number
  and title and what happened, nothing else.
- **A notification in this browser.** Press **Notify me in this browser** and
  allow it when the browser asks. You then get a notification on this
  computer for the same events, as long as the board is open in a tab, also
  when you are in another window.

### Seeing where the time goes

Each pipeline step is a model run, and with a model on your own computer a run
can take many minutes. Two places show what the steps cost:

- **On a ticket:** the line under "Harness runs" sums it up, for example
  "8 runs, 41 min 5 s in total, sent back 1×", and the list below shows each
  run.
- **Over all tickets:** press **Pipeline**, then **Timings**. The table has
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

- In a ticket, every line under **Harness runs** ends with what that run
  used, and the line above the list sums the ticket up.
- **Pipeline**, **Timings** shows tokens and cost per step, and in a second
  table per model. That is where you see what the review step costs you, or
  whether the expensive model is worth it.
- A model on your own computer costs nothing here; you see tokens only.

To keep the cost in bounds, open **Settings** and fill in **Budgets**:

- **Per ticket:** when a ticket has used this much since the harness took it,
  it is put **on hold** after the step it is on. The card gets an "on hold"
  badge, a comment says what was used, the yellow line names the ticket, and
  the harness goes on with other tickets. Open the ticket and press
  **Resume** to allow the same amount once more, or move the ticket yourself
  (back to To Do with new guidance, say; it then starts with a fresh budget).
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
- Unticking **Auto-start** does not interrupt the harness that is running;
  it finishes its ticket and no new one is started. To stop it right away,
  press **Stop**.
- To give Aider a ticket again after approving or moving it, move the card
  back to To Do.
- Archived tickets are never picked up.

## Moving and ordering cards

- **Drag and drop** a card to another column, or up and down within its
  column. A line shows where it will land.
- **Without dragging:** open the card and choose a column under **Status**.

## Filtering the board

The filter bar under the top bar decides which tickets are shown. Filters only
change what you see; they never change a ticket. They apply as you type, and
you can combine them: a ticket is shown only if it matches all of them.

**Hiding the bar.** If you do not need it, press **Filters** in the top bar:
the bar folds away and the board moves up. Press it again to bring the bar
back; the cursor then sits in the search field. Your choice is remembered in
this browser for the next visit.

Hiding the bar does not switch filters off. While filters are in force the
button is highlighted and says how many, for example **Filters (2)**, so you
can always tell why the board shows fewer tickets. Open the bar to change or
clear them.

| Filter | Shows tickets... |
| --- | --- |
| **Search** | that contain every word you type, in the title, description, acceptance criteria, ticket number (`#12`) or the name of the assignee. Capital letters do not matter. |
| **Created from** / **Created to** | created on or between these days. Fill in one or both. |
| **Updated from** / **Updated to** | last changed on or between these days. A ticket counts as changed when it is edited, moved, commented on, archived or unarchived. |
| **Priority up to** | with this priority number or lower, so `1` shows P0 and P1. |
| **Show** | "Active tickets" (the default), "Archived tickets" or "Active and archived". |

Both days of a date range are included, and days are in your computer's time
zone.

Examples:

- What changed today: set **Updated from** to today.
- Everything created last week: set **Created from** and **Created to** to the
  first and last day of that week.
- Find an old finished ticket: set **Show** to "Archived tickets" and type a
  word in **Search**.

While any filter is set, the bar shows how many tickets match ("Showing 4 of
30 tickets") and each column shows its own count ("1 of 7"). Click **Clear
filters** to see everything again.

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
- **In the ticket:** the **Assignee** box at the top of the panel shows the
  same badge and says where things stand: "is working on it now", "did the
  work and handed it over for your review", or "did the work". A ticket that
  no agent has taken says **Unassigned**.
- **It stays.** The assignee remains on the ticket in Review and in Done, so
  you can still see who did the work after the agent has let go of it.
- **Rejected tickets** are nobody's again while they wait in To Do; whichever
  agent takes the ticket next becomes the assignee. The box then also lists
  everyone who has had it: "Taken by: aider (29 Nov, 10:01), then
  second-agent (30 Nov, 09:12)".
- **Who did which step:** under **Harness runs** every run ends with "by
  aider (model name)": the agent, and the model it was using for that run.
- **Finding an agent's tickets:** type its name into **Search**.

## Following the agent's work

Open a card to see:

- **Comments:** your notes and the agent's progress notes and summaries, oldest
  first. Agent comments are tinted.
- **Activity:** every move, edit and comment with who did it and when, newest
  first.
- **Harness runs** (once the Aider harness has worked on the ticket): one
  line for every time the harness was started for it, oldest first. Each line
  says which pipeline step it was, when it started, how long it ran and how it
  ended: done, sent the ticket back, asked you a question, failed, stopped by
  you, or ended without progress. Press **Log** on a line to read what that
  run printed, including the model's writing. This is how you find out why an
  earlier step did what it did, after later steps have run.

To tell the agent something, write in the comment box and click **Comment**.
The agent reads all comments when it picks up or re-reads the item. This is
also how you answer a question the agent asked in a comment.

## When the agent asks you a question

Sometimes a ticket leaves something essential open, and a wrong guess would
waste the whole run. A pipeline step can then stop and ask you.

- The card gets a **needs your answer** badge, and a yellow line at the top
  of the board names the tickets that wait for you, in whichever project.
- Open the ticket. The question is the agent's last comment, headed for
  example "Step 1/6 · Plan · QUESTION for the human". A yellow note under the
  comments reminds you.
- Write your answer in the comment field and press **Answer**. That is all:
  the ticket is picked up again at the same step, and the step is shown your
  answer.
- Meanwhile the harness is not blocked. It works on the other tickets in To
  Do and comes back to this one after you have answered.
- If you would rather not answer, move the ticket out of In Progress (to To
  Do or Backlog); that ends the wait, and the pipeline starts again from the
  first step when the ticket is taken next.
- A model that asks too much can be told not to: in **Pipeline**, untick
  **Steps may ask me a question...**. Steps then make an assumption and say
  so, as before.

## Follow-up tickets the agent suggests

While working on a ticket the agent sometimes notices other work: a bug in
code it was reading, a module without tests, something worth tidying up. It is
told not to do such work as part of the ticket, and it cannot create tickets.
It can suggest one.

- When there are suggestions for the project on screen, the top bar shows
  **Suggestions (n)**. Press it to see them: each has a title, a short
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

- The agent's **summary** as the latest comment: what it did, the branch or
  pull request, and how to test it.
- The **docs checklist**:
  - green "Docs updated" with the list of documentation files the agent says it
    changed, or
  - a highlighted "Docs NOT updated" with the agent's reason.

- **Changes** (when the ticket was worked on by the Aider harness): the files
  the ticket's branch changes, each with the number of lines added and
  removed. Press **View the diff** to read the changes themselves: added lines
  are green, removed lines red. For a ticket in Review the list is fetched
  when you open it; otherwise press **Show changes**. **Refresh** fetches it
  again.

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

### Approving

1. Tick **Docs checked** in the Review section of the panel.
2. Click **Approve → Done**.

Approving a ticket that Aider worked on also merges its branch into your main
branch, so the files appear in your project folder (see "Where the work ends
up").

You can also drag the card to Done; you will be asked to tick "Docs checked"
first. The tick is a reminder for you. It is not recorded.

### Notes on single lines

Most of what is wrong with a change is wrong in a particular place. While a
ticket is in Review, open **View the diff** and click the line you mean: a
field opens under it. Write what should change and press **Add note** (or
Enter). The note stays under its line, and you can remove it again.

- Any line of a file can take a note: added, removed or unchanged.
- Notes are yours until you reject the ticket. Nothing is sent while you are
  still reading.
- When you reject (the button **Reject with these notes…** under the diff,
  or the usual way), every note goes to the agent as part of the rejection
  comment, with its file and line number and the line as it stood. With
  notes, the comment field can stay empty, or carry what applies to the
  change as a whole.
- If you approve instead, the notes are dropped.

### Rejecting

1. Click **Reject → To Do…** in the panel, or drag the card to To Do.
2. Write what needs to change. A comment is required; the item cannot be
   rejected without one.
3. If the ticket went through a pipeline, choose under **Start again from**
   where the next round begins. "Step 1" runs the whole pipeline again, plan
   included. If the plan was fine and only the code needs a fix, choose the
   code step (for example "Step 3: Write the code"): the earlier steps are not
   repeated, which saves their model runs. The steps after the one you choose
   all run again.
4. Click **Reject**.

The card returns to To Do with your comment, and with a badge "starts at step
n" if you chose a later step. The agent picks it up again
according to its priority and sees your comment together with the earlier
history. Be specific: your comment is the agent's instruction for the next
round.

### Teaching the agent with a lesson

If you find yourself rejecting for the same reason again and again, turn the
reason into a **lesson**. In the reject dialog, fill in "A lesson for later
tickets" with the rule, in a sentence, worded so that it makes sense without
this ticket: "Every new route has a test", "User-facing text is English,
British spelling". From then on the agent is given that rule at every step of
every ticket of this project.

Press **Lessons** in the top bar to see the lessons of the project on
screen. There you can add one directly, reword one, or remove one. The agent
can propose lessons as well; the button then reads "Lessons (1 new)", and a
proposal only counts once you press **Keep**. Discarded proposals are not
made again.

Keep lessons few and general. For long or detailed rules, a conventions file
in the project (see "Read-only context files" in the settings) is the better
place.

### Trying a ticket again another way

To compare models or coding tools on real work, open a ticket that is in
Review or Done and look for **Replay** near the bottom of the panel. Choose
what the copy should be done with and press **Replay this ticket**. The copy
lands in Backlog with "(replay ...)" in its title; move it to To Do. When it
has been worked on, both tickets show a table with what each took: models,
runs, time, send-backs, tokens and cost. Read the changes of both, keep the
better one, and archive the other.

Do this before you approve the original: a replay starts from the project as
it is, and after approval that includes the original's work.

## Editing and deleting

- Open a card, change the title, priority, description or acceptance criteria
  and click **Save**. If the agent changes the card while you are typing, your
  unsaved text is kept.
- **Delete** removes the card with its comments and activity. This cannot be
  undone. If you only want a card out of the way, archive it instead.

Avoid rewriting a ticket while it is In Progress; the agent may not notice.
Leave a comment, or move the card back to To Do after editing it.

## Archiving

Archiving puts a ticket away without deleting it. Use it to clear finished
work out of Done, or to shelve an idea you do not want to see every day.
Nothing is lost: the ticket keeps its column, its comments and its history.

**To archive a ticket:** open the card and click **Archive**. The card
disappears from the board.

**To see archived tickets:** in the filter bar, set **Show** to "Archived
tickets" (only those) or "Active and archived" (everything). Archived cards
appear in the column they were in, below the active ones, faded, with a dashed
border and an `archived` badge. Set **Show** back to "Active tickets" to hide
them again. They are hidden every time you open the board.

**To bring a ticket back:** show archived tickets as above, open the card and
click **Unarchive**. It returns to the bottom of its column, exactly as it
was.

While a ticket is archived:

- It cannot be dragged or moved to another column. Unarchive it first.
- You can still open it, read it, edit it, add comments and delete it.
- The agent does not see it: it is never offered as the next item and the
  agent cannot claim it, comment on it or submit it.

You can archive a ticket in any column. If you archive one the agent is
working on (In Progress), the agent is told to stop when it next reports in,
and it cannot submit that work. When you unarchive the ticket it is In
Progress again with the same agent, which can then continue.

## Taking an item back from the agent

If the agent is stuck or working on the wrong thing, drag the card out of In
Progress (for example back to To Do or Backlog). The agent's claim is removed.
Add a comment that explains why.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| The page does not load | Check that the tool is running. With Docker: `docker compose ps` should show `botthebuilder` as healthy. Use `http://127.0.0.1:8000`; the board is only reachable from this computer. |
| "Server unreachable, retrying…" in the top bar | The tool stopped or is restarting. The board reconnects by itself when it is back. |
| A red message says a rejection requires a comment | You moved a card from Review to To Do without text. Do it again and fill in the comment. |
| The agent never picks up a card | Is the card in To Do (not Backlog)? Is the agent running, and does it have the right token and address? Is another card ahead of it (look for the `next` badge)? |
| The agent reports "401" or "invalid token" | The agent's token does not match. The README explains where to find the current token. |
| A card says "on hold" | Open it: the note above the comments says why (a failed step, a used-up budget, a run that got nowhere). Read the last comment, put right what you can, and press **Resume**. |
| Harness says "stopped with an error" | Read the yellow line and press **Log**. Either the setup is wrong (a repository or branch that is not there), or three runs in a row failed, which points at the model or an API key. Fix the cause, then press **Start**. |
| The board says it is locked | This browser has not been given the board key yet, or its cookies were cleared. Run `docker compose logs botthebuilder` in the BotTheBuilder folder and open the link in the line "Open the board with this link", or paste the key from the line "Board key". |
| Harness says "waiting" | Nothing to do: it goes on by itself when the pause or the 24 hours are over. **Start** ends a pause before a retry at once; a used-up daily budget has to be raised in **Settings**. |
| Creating a repository fails with "Permission denied" | The folder could not be written with the user the harness runs as. This can happen on Linux; the README explains the `HARNESS_USER` setting. |
| I switched project and my tickets are gone | They are not gone: the board shows one project at a time. Switch back by clicking the project in the panel at the left. The number next to each project says how many open tickets it has. |
| A ticket is in the wrong project | Open it, choose the right **Project** and save. |
| The yellow line says tickets "do not belong to a project" | Those tickets were created while no project was chosen, so there is no folder to work on them in. Switch **Project** to "(no project)", open each one and choose its project. |
| A ticket's last comment says a command "could not be run (exit code 127)" | A Test step's command calls a program that is not in the harness image. Change the command in **Pipeline**, or use a harness image that has the program (see the README), then press **Start**. |
| A ticket sits in To Do and the harness says "idle" | Look at the card: if it says "blocked by #n", it waits for that ticket to be Done. Approve that ticket, or empty the "Blocked by" field. |
| A ticket stays In Progress and nothing happens | Look for the "needs your answer" badge: the agent asked a question and waits. Open the ticket and reply in a comment. |
| I want to see why an earlier step went wrong | Open the ticket, find the step under **Harness runs** and press **Log**. The output of the newest 300 runs is kept. |
| The agent ignored the picture I attached | Open **Settings** and read the line under **Images attached to tickets**. If it says the model does not accept images, the steps were not shown them. Use a model that can see, or choose "Always" if you know yours can. A video is never shown to the model. |
| A file cannot be attached | Only PNG, JPEG, GIF and WebP images and MP4, MOV and WebM videos are accepted, up to 20 MB and 100 MB. The file's content decides, not its name: a renamed PDF is still a PDF. |
| Harness says "not set up" | Read the yellow line: it names the reason. The waiting tickets have no project, the project's folder is missing, or your local LLM server is not answering. |
| The yellow line says the local LLM server "does not answer" | Your LLM server is not running, or the address in **Settings** is wrong. Tickets wait and nothing fails; as soon as the server answers, work continues without you pressing anything. |
| Aider stops at once with an authentication error | The API key is missing or wrong. Press **Settings**, add the key again under the right name, then press **Start**. |
| Tickets sit in To Do and nothing happens | Read the yellow line under the top bar; it names the reason. Most often the harness is "not set up" (the yellow line says what is missing), **Auto-start** is unticked, or it was stopped and waits for **Start**. |
| Harness stopped because it "could not push" | You have the ticket's branch checked out. Switch to another branch and press **Start**. |
| I cannot find Aider's changes | Until you approve the ticket they are on the branch named in its summary. Moving the ticket to Done merges them into your main branch. If the ticket is in Done without a green `merged` badge, open it and press **Merge the ticket's branch now**. |
| A ticket will not move to Done | Its work could not be merged; the red message says why. Usually you have uncommitted changes in the project folder that the merge would overwrite, or your main branch conflicts with the ticket's work. Nothing was changed. For uncommitted changes: commit them and approve again. For a conflict: answer OK when the board offers to send the ticket back to the agent. |
| The ticket is Done and merged, but I still do not see the files | Your project folder is probably on another branch. Run `git checkout main` there (or whichever your base branch is). |
| A ticket is on hold because a run "ended without making progress" | A harness finished without completing its step, so it was not started again for that ticket. Open the ticket, press **Log** on its last harness run to see what happened, then **Resume**. |
| A ticket keeps going back and forth between two steps | A step keeps finding its requirements unmet. It stops by itself when the send-back limit is used up, and the ticket then reaches Review marked "not all steps satisfied". To stop it sooner press **Stop**, read the latest "sent back" comment, and either add a comment with guidance and press **Start**, or loosen that step's requirement in **Pipeline**. |
| A card in Review says "not all steps satisfied" | The send-back limit was used up before every step was satisfied. Open the card and read the comment marked "NOT SATISFIED". Reject the ticket with guidance, or raise the limit in **Pipeline** if more rounds would help. |
| A step never sends anything back although it should | Say in that step's instructions exactly what must be true and that the ticket is to be sent back otherwise. Also check that "How often a ticket may be sent back a step" in **Pipeline** is not 0. |
| A step was stopped because the model "got stuck repeating the same lines" | The model went round in circles and was cut off. Press **Start** to try the step again; a second attempt usually goes differently. If it keeps happening, make that step's instructions in **Pipeline** shorter and more specific, or check the sampling settings (temperature, repetition penalty) of your model server. |
| A step takes very long | Probably a slow model that thinks at length; with a model on your own computer, several minutes per step is normal. Press **Log** to watch it write. If the log shows the same lines again and again, the harness stops the step by itself. Lower "Time limit per step" in **Settings** to cut slow steps off sooner, or press **Stop**. |
| A step seems to have forgotten what was agreed earlier | On a long ticket the model is given a summary of the older comments. Open the ticket and press **Read the summary the model is given**. If the point is missing, say it again in a comment (your comments are always passed on word for word), or press **Discard the summary**. See "Long tickets". |
| A review says it does not cover some files | The change needed more parts than "Read longer changes in up to this many parts" allows. Raise that number in Settings and send the ticket through the review again, or split the work. |
| Steps I put side by side run one after the other | Each needs a harness container, and "Tickets worked on at the same time" in Settings is the limit for all of them. Raise it to 2 or more. |
| A step in my pipeline never runs | No arrow leads to it. Open **Pipeline**: the list under the blocks names it. Point another step's "When satisfied" or "When not satisfied" at it, or remove it. |
| A step's comment looks cut off or odd | Open the ticket and read the step comments in order; each later step builds on them. You can add your own comment with corrections and press **Start**, or reject the ticket later with guidance. |
| A card stays In Progress forever | The agent may have stopped. Take the item back (see above) so it can be claimed again. |
| Import says "The first line must be a header row" | Add a first line that names your columns, for example `title,description,priority`, and remove columns the import does not know. |
| Import says a line "has 4 fields but the header has 2" | A value on that line contains the separator (often a comma). Put the value in double quotes. |
| A card disappeared | First click **Clear filters**; a filter may be hiding it. If it is still missing it was probably archived: set **Show** to "Archived tickets" to find it, then open it and click **Unarchive**. If it is not there either, it was deleted; deleted cards cannot be restored. |
| The board looks empty or is missing cards | A filter is set (the bar says "Showing ... of ..."). Click **Clear filters**. |
| A date filter seems one day off | Days are counted in your computer's time zone, and both the from and the to day are included. |
| A card cannot be dragged | It is archived (faded, with an `archived` badge). Open it and click **Unarchive** first. |
| Drag and drop does not work on a touch screen | Open the card and use **Status** instead. |
| My text shows `**stars**` instead of bold | Markdown is shown as typed; it is not rendered. |
