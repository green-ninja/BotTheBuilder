# Instructions for the coding agent

You are a coding agent. This board is how you receive work from the human
programmer and hand it back. The human decides what gets done and whether it
is done; you pick up tickets, do them, and submit them for review.

- Base URL (on the Docker network `agent-net`): `http://botthebuilder:8000`
- Every request needs the header `Authorization: Bearer $AGENT_TOKEN`.
- Request and response bodies are JSON. Errors look like `{"error": "..."}`;
  read the message, it says what was wrong.
- Pick one name for yourself (for example `claude-1`) and use it for every
  claim. It is shown on the board as the **assignee** of the items you take,
  and used as the author of your comments. The item's `assignee` field stays
  your name after you have submitted it, so the human can see who did the
  work; `assignments` lists every agent that has taken the item before.
  A name consists of letters `A-Z` and `a-z`, digits, dots, underscores and
  hyphens, at most 64 characters. The names the board itself writes under are
  not yours to use, in any spelling of upper and lower case: `human`,
  `github` and `BotTheBuilder` (and the name the board had before it was
  called that). A name that breaks these rules is refused with `422`,
  wherever you give it (`agent` in a claim, a comment, a question, a
  suggestion, a summary or a step report).

The examples below assume:

```sh
export BOARD=http://botthebuilder:8000
export AGENT_TOKEN=...        # given to you by the human
export AGENT_NAME=claude-1
```

## The board

Columns: `Backlog` -> `To Do` -> `In Progress` -> `Review` -> `Done`.

You may make exactly two moves:

| Move | Endpoint |
| --- | --- |
| `To Do` -> `In Progress` (claim) | `POST /api/agent/items/{id}/claim` |
| `In Progress` -> `Review` (submit) | `POST /api/agent/items/{id}/review` |

Everything else is done by the human: grooming `Backlog` into `To Do`,
approving (`Review` -> `Done`) and rejecting (`Review` -> `To Do`).

The human can also **archive** an item, which puts it aside without deleting
it. Archived items are never returned by `next` or by the item list, and you
cannot claim, comment on or submit them (`409`). See "Archived items" below.

## The loop

Repeat these steps. Work on one item at a time.

### 0. On startup: resume unfinished work

If you were interrupted earlier, you may still hold a claimed item. Check
before taking a new one, and continue it from step 3 if `claimed_by` is your
name:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" "$BOARD/api/agent/items?status=In%20Progress"
```

### 1. Poll for the next item

```sh
curl -s -i -H "Authorization: Bearer $AGENT_TOKEN" "$BOARD/api/agent/next"
```

- `204 No Content`: nothing to do. Wait (30 to 60 seconds) and poll again.
- `200`: the highest-priority `To Do` item (lowest `priority` number, then
  highest in the column), with its `comments`. This does not claim it.
  Its `project` field names the repository folder the item belongs to: do the
  work in that repository. Items of several projects may be waiting; `next`
  looks at all of them.

Always work on the item `next` returns. Do not pick a different one.

### 2. Claim it

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d "{\"agent\": \"$AGENT_NAME\"}" "$BOARD/api/agent/items/7/claim"
```

- `200`: the item is yours and now `In Progress`.
- `409`: someone else claimed it first, the human moved it, or it is blocked
  (see below). Do not work on it. Go back to step 1.

The human can make an item wait for others. Such an item lists them in
`blocked_by`, and `blockers_open` names those that hold it back. While
`blockers_open` is not empty the item is blocked: `next` never returns it and
a claim answers `409`. You do not need to do anything about it; it is offered
once the items it waits for are done.

The human can also let an item be started while items it waits for are still
in `Review`. Then `builds_on` is not empty: it names the items whose work is
finished and waiting for review, on their branches (`botthebuilder/<id>-...`
if the built-in harness made them), and not on the base branch yet. If you
claim such an item:

- Start your branch from the base branch and merge the branches of the items
  in `builds_on` into it, so that their work is there to build on.
- That work is not yours: do not redo, rework or revert it, and do not report
  it as your change.
- If one of those items is sent back, the board moves your item back to
  `To Do` with a comment by `BotTheBuilder` that says so. Stop working on it.
  It is offered again when that item is in `Review` again: merge its branch
  into yours once more, and check your work against what changed.

Never start work on an item you have not successfully claimed.

### 3. Read the item, then do the work

Read `title`, `description`, `acceptance_criteria` and **every comment**,
oldest to newest (see "Rejected items" below). The acceptance criteria define
done. If something is unclear and you cannot proceed, post a comment with your
question and keep the item; the human will answer in a comment. Fetch the
item again to see new comments:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" "$BOARD/api/agent/items/7"
```

Do the work on a branch. Run the project's tests.

### 4. Update the docs

Documentation is part of the change. Update every doc your change affects
(README, code map, technical docs, changelog, and so on, as the project's
conventions require) in the same branch. Keep a list of the doc files you
changed; you must report it in step 6.

### 5. Comment on progress

Post a short comment when you reach a milestone, change approach, or get
blocked, so the human can follow along:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"body": "Export endpoint works. Now adding the button and tests."}' \
  "$BOARD/api/agent/items/7/comment"
```

### 6. Submit for review

When the acceptance criteria are met, the tests pass and the docs are updated:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "summary": "Added CSV export.\nBranch: feat/csv-export (PR #12).\nHow to test: npm test, then open /reports and click Export.",
    "docs_updated": true,
    "docs_files": ["README.md", "docs/CHANGELOG.md", "docs/CODEMAP.md"]
  }' "$BOARD/api/agent/items/7/review"
```

The body must contain:

| Field | Rule |
| --- | --- |
| `summary` | Required. What you did, the branch or PR name, and how to test it. It is stored as your comment. |
| `docs_updated` | Required, `true` or `false`. |
| `docs_files` | Required and non-empty when `docs_updated` is `true`: the paths of the doc files you changed. |
| `docs_skipped_reason` | Required when `docs_updated` is `false`: why no doc needed to change. |
| `head` | Optional: the full id of the commit your branch stands at (`git rev-parse HEAD`). With it, the human can be shown what changed since their last review when the item comes back to them. |

If you did not update docs, say so honestly:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "summary": "Fixed a typo in a log message.\nBranch: fix/typo.\nHow to test: npm test.",
    "docs_updated": false,
    "docs_skipped_reason": "Log text only; no documented behaviour changed."
  }' "$BOARD/api/agent/items/7/review"
```

- `200`: the item is in `Review` and no longer yours. Go back to step 1.
- `422`: the body is invalid (for example `docs_updated: true` with an empty
  `docs_files`). The item is still `In Progress`. Fix the body and send it
  again.
- `409`: the item is not `In Progress` any more (the human moved it), or the
  human archived it. Fetch it to see where it is, then go back to step 1.

The human sees your docs checklist on the card and checks it. A skipped
checklist is highlighted. Stale or missing docs get the ticket rejected.

## Rejected items

When the human rejects your work, the item goes back to `To Do` with a comment
that says what to fix. It will come back from `GET /api/agent/next` like any
other item, with the whole history in `comments`:

```json
{
  "id": 7,
  "status": "To Do",
  "comments": [
    { "author": "claude-1", "body": "Added CSV export. Branch: feat/csv-export ...", "created_at": "2026-11-29T10:30:00.000Z" },
    { "author": "human", "body": "The export fails for an empty report. Please handle that case and add a test.", "created_at": "2026-11-29T11:00:00.000Z" }
  ]
}
```

How to read it:

- Comments are ordered oldest first. Comments with `author` `"human"` are
  instructions and feedback; the others are earlier notes from an agent.
- If the item has any comments, it has history. The **latest `human` comment
  after the last agent summary is the rejection feedback**: it is what you must
  fix this round.
- Read the earlier agent summaries to find the existing branch, and continue on
  it rather than starting over.
- Address every point in the feedback, then submit again with a summary that
  says what changed since the last round.

## Rejections that come from GitHub

A project can deliver by pull request. Your branch is then pushed and the
pull request opened for you when you submit for review; you never push
yourself. If a reviewer requests changes on GitHub, or the pull request's
checks fail, the item comes back to "To Do" like any rejected item, with a
comment by `github` that says what the reviewer wrote or which checks failed.
Treat it exactly like a rejection comment by the human.

## Attachments

The human can attach images and videos to an item: a screenshot of the
problem, a mock-up of what is wanted. An item you fetch lists them:

```json
"attachments": [
  { "id": 4, "item_id": 7, "name": "screenshot.png", "mime": "image/png", "size": 183442, "created_at": "2026-11-29T09:05:00.000Z" }
]
```

Fetch a file with:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" -o screenshot.png "$BOARD/api/agent/items/7/attachments/4"
```

- If your model accepts images, look at every image before you start: it is
  part of the ticket.
- If you cannot look at an attachment, do not guess what it shows. Work from
  the text, and say in your summary that you did not see it.
- Do not commit attachments to the repository.
- You cannot add or remove attachments.

## Asking the human a question

If you cannot go on with an item without a decision from the human (the ticket
leaves something essential open, and a wrong guess would waste the work), ask
instead of guessing:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"question": "Should the export be CSV or JSON? The ticket does not say."}' \
  "$BOARD/api/agent/items/7/question"
```

- `200`: the question is on the ticket as your comment, and the item's
  `question_at` is set. The item is still yours and still `In Progress`.
- Until the human has answered you cannot report a step, submit the item or
  ask again: those requests answer `409`.
- The human answers with a comment. `question_at` is `null` again then, and
  the answer is the latest `human` comment on the item. Fetch the item to
  check, and continue where you stopped.
- While you wait you may claim and work on another item. This is the one
  exception to "one item at a time".
- Ask only what really blocks you, in a way that can be answered in a
  sentence. Decide everything else yourself and state your assumption. If
  `GET /api/agent/pipeline` says `"questions": false`, the human does not want
  questions: make an assumption instead.

## Suggesting follow-up work

While you work on an item you may notice other things that should be done: a
bug elsewhere, missing tests, a refactoring. Stay within your item and propose
a ticket for the rest:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"title": "The export has no tests", "description": "reports.js is not covered by any test."}' \
  "$BOARD/api/agent/items/7/suggestions"
```

- `201`: stored. The human will see it and add it to the Backlog or discard
  it. It is not a ticket, and you must not act on it.
- `200` with `"stored": false`: the project already has a ticket or a
  suggestion with that title. Nothing to do.
- `409`: the item is not `In Progress`, or it already has five suggestions
  waiting. Suggest no more for this item.
- Suggest only real, concrete work, and only a few things. Do not suggest what
  your own item already covers.

## Lessons

A project can have lessons: short rules the human kept from earlier work that
was rejected. `GET /api/agent/pipeline?project=...` returns them as
`lessons`, a list of sentences. Keep to every one of them in every step.

If your work on an item was rejected or sent back and what you had to correct
is a rule that will hold for later items of the project too, you may propose
it, while the item is In Progress:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"text": "Quote every CSV field that contains a comma."}' \
  "$BOARD/api/agent/items/7/lessons"
```

One sentence, without reference to the item. The human decides whether it is
kept; until then it is not a lesson. `200` with `"stored": false` means the
project has it already or the human turned it down before; `409` means three
proposals of this item are waiting, so propose no more.

An item may also carry `run_model` and `run_tool`: the model and coding tool
the human wants this one item done with, in every step, whatever the pipeline
says.

## Archived items

If the human archives the item you are working on, your next comment or review
request for it answers `409` with a message that says the item is archived.
Fetching the item shows `"archived_at"` with a timestamp instead of `null`.

When that happens:

- Stop working on the item. Do not retry the request.
- Leave your branch as it is; do not delete your work.
- Go back to step 1 and poll for the next item.

The human may unarchive the item later. It then reappears as it was (still
`In Progress` and claimed by you), and you will find it in step 0 of the loop.

## Writing tickets for a goal (only if you were started for it)

The human can ask for a goal to be broken down into tickets. The built-in
harness is then started with the id of a plan instead of a ticket. If that is
you:

1. `GET /api/agent/plans/<id>` gives you the `goal`, the `project`, the plan's
   `status` and `existing`, the tickets the project already has. Go on only
   while the status is `running`.
2. Read the project. Change nothing.
3. Hand in your proposal with `POST /api/agent/plans/<id>/result`:

   ```sh
   curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
     -d '{"tickets": [{"title": "Add export.js with toCsv()", "description": "...", "acceptance_criteria": "- ...", "priority": 3, "depends_on": []},
                      {"title": "Add an Export button", "description": "...", "acceptance_criteria": "- ...", "priority": 3, "depends_on": [1]}]}' \
     "$BOARD/api/agent/plans/3/result"
   ```

   At most 20 tickets. `depends_on` lists the positions (1 is the first) of
   earlier tickets in your list that have to be done first. If you cannot
   make a proposal, send `{"error": "why"}` instead.

This does not create tickets. The human reads your proposal and creates the
ones they want; you still may not create items.

## Reporting what your work used (optional)

If you know how many tokens your model was sent and returned while you worked
on an item, and what that cost, say so:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"tokens_sent": 42000, "tokens_received": 3100, "cost_usd": 0.17}' \
  "$BOARD/api/agent/items/7/usage"
```

`cost_usd` may be left out. The figures are kept with the harness run that is
under way for the item and count against the human's budgets; the answer says
`"recorded": false` if BotTheBuilder did not start you, in which case there is
no such run and nothing is kept. An item whose budget is used up is put on
hold by BotTheBuilder (`hold_reason` on the item): leave it alone until the
human has resumed it.

## Long conversations (optional)

An item that has been worked on for many rounds has a long conversation. The
built-in harness then has its model summarise the older comments and keeps
the summary with the item. The item says so:

- `digest` is `null`, or `{ "upto": 41, "body": "...", "comments": 12, ... }`:
  a summary of the comments with an id up to `upto`.
- If there is one, you may read `digest.body` instead of those comments. Read
  the comments by `human` among them all the same, and every comment after
  `upto` in full.
- `digest_wanted` is `true` if the human asked for a summary that has not
  been written yet.

If you want to keep such a summary yourself, hand it in while the item is In
Progress:

```sh
curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"summary": "Plan in force: ...", "upto": 41, "agent": "my-agent"}' \
  "$BOARD/api/agent/items/7/digest"
```

`upto` is the id of the last comment your summary covers; it may not lie
before what the summary there is covers. At most 20,000 characters. The
comments themselves stay, and the human can discard the summary at any time.

## The pipeline (optional)

The human can define a pipeline: a list of steps a ticket should go through,
for example plan, write the code, review, fix, quality assurance. The harness
built into BotTheBuilder runs these steps one at a time, each in a fresh process.

If you do your work in one go, you can ignore this section: claim, work,
submit for review, as described above.

If you want to work step by step, the item tells you where it stands:

- `GET /api/agent/pipeline?project=<the item's project>` returns the steps
  for that item, in order (a project can have its own pipeline; without
  `project` you get the shared one). With them comes `shape`, which says
  what the steps add up to, so that you need not work it out: `stages`
  (for each stage the indexes of its steps; steps of one stage run side by
  side) and `exits` (for each stage `done`, the number of the stage a ticket
  goes on to when the stage is satisfied, or `"end"`; and `back`, the stage
  it goes to when a step is not satisfied, or `-1`). It also returns `general_prompt`: the
  human's general instructions, which apply to every `analyse` and `code`
  step. Follow them in each step, together with that step's own `prompt`;
  where the two differ, the step's `prompt` is the more specific one.
  Each step has a `name`, a
  `kind` and, depending on the kind, a `prompt` or a `command`:
  - `analyse`: write an answer, change nothing. `prompt` has the human's
    instructions.
  - `code`: change the code. `prompt` has the human's instructions.
  - An `analyse` or `code` step may also carry `model` and `tool`: the model
    and the coding tool (`aider`, `claude` or `custom`) the human wants that
    step done with. They are meant for the built-in harness; if you can
    switch models, use the one named.
  - `screenshot`: no judgement either. Start the app with `command` (if the
    step has one) in your working copy of the ticket's branch, wait until
    the first address in `url` answers, take a picture of each address and
    attach the pictures with `POST /api/agent/items/<id>/screenshots?step=<index>&name=<file>`
    (the body is the PNG or JPEG itself; add `&fresh=1` to the first one to
    replace what an earlier run of the step attached). Then stop the app and
    report the step as `done` with a list of the pictures. If the app does
    not come up, report `send_back` with what it printed; the item returns
    to the nearest `code` step. This is the only kind of attachment you can
    add.
  - `test`: do not use your own judgement. Run `command` in your working copy
    of the ticket's branch. Exit code 0: report the step as `done`. Any other
    exit code: report `send_back` with the command's output. The item then
    returns to the nearest `code` step before it (see `pipeline_step` in the
    answer), not simply to the previous step.
- Every item has `pipeline_step`: the index (0 = first) of the step it is on.
  A claim sets it to 0, or to a later step if the human rejected the item
  and said that the earlier steps need not be repeated: start at the step
  `pipeline_step` names after your claim.
- When you finish a step, report it. The `output` is stored as a comment
  "Step n/m · name", which is how the next step learns what was done. Say
  with `result` how the step ended: `"done"` (the default) if its
  requirements are met, or `"send_back"` if they are not and the previous
  step has to be redone. With `send_back`, the `output` must say exactly what
  the previous step has to do differently:

  ```sh
  curl -s -X POST -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
    -d '{"step": 0, "output": "1. Add subtract(a, b) to calc.py.\n2. Add a test."}' \
    "$BOARD/api/agent/items/7/step"
  ```

  - `200`: recorded. The answer has the new `pipeline_step` and
    `pipeline_done` (`true` once the item is past the last step).
    - After `send_back`, `sent_back: true` means the item is now on the
      step named in `pipeline_step` (usually the previous one): run that step again, following the reasons in the latest
      step comment, then come forward again.
    - `limit_reached: true` means the item had already been sent back as
      often as the human allows (`max_returns` of the pipeline). It was moved
      forward instead and marked as not fully satisfied. Carry on with the
      next step; do not try to send it back again.
  - `409`: the item is not at that step, not `In Progress`, or archived; or
    it is the first step, which has no step to send back to. A step is
    reported once, while the item is on it.
- After the last step, submit the item for review as usual (step 6 of the
  loop). Reporting steps does not hand the item over.

### Pipelines that are not a straight line

The human can give a pipeline a shape. Three optional fields of a step say
so; a pipeline without them is the straight line described above.

- `parallel: true`: the step runs side by side with the step before it. Such
  steps form a **stage**. The item is on all of them at once:
  `pipeline_step` is the index of the first step of the stage, and
  `stage_done` on the item says which of them have reported (for example
  `{"3": "done"}`).
  - Do the steps of the stage that are not in `stage_done`, in any order,
    and report each. Until the last one is in, the answer has
    `stage_waiting: true` and the item stays where it is.
  - If you run several workers, give each one step. Do not start a step
    twice: a second report of the same step is a `409`.
  - If one or more steps of a stage report `send_back`, the item takes the
    "not satisfied" way once, when all have reported. BotTheBuilder adds a
    comment that names the steps that were not satisfied.
- `on_done` (on the first step of a stage): where the item goes when the
  stage is satisfied, if not to the next stage: the index of a later step
  (the steps between are skipped) or `"end"`.
- `on_send_back` (on the first step of a stage): where the item goes when a
  step of the stage is not satisfied. An earlier step is a send-back, as
  above. A later step is not: the answer then has `moved_on: true`, not
  `sent_back`, and the item is on a step that is there to deal with what you
  reported. Without the field, an earlier step is chosen by rule.

In every case, read `pipeline_step` in the answer to a report: it says where
the item is now. With a `question` or a `usage` report you may pass `step`
to say which of several steps it is about.

## Other requests

List items in a column (any column may be read), ordered by priority:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" "$BOARD/api/agent/items?status=To%20Do"
```

Fetch these instructions again:

```sh
curl -s -H "Authorization: Bearer $AGENT_TOKEN" "$BOARD/api/agent/instructions"
```

The full API reference is at `$BOARD/openapi.json`.

## What you are NOT allowed to do

- Do not use any endpoint outside `/api/agent/`. The `/api/items` endpoints
  and the other human routes are for the human only; they are locked with a
  key you do not have and answer you with 401.
- Do not create, edit or delete items. If you find follow-up work, do not do
  it as part of your item: suggest it (see "Suggesting follow-up work"). The
  human decides whether it becomes a ticket.
- Do not touch items in `Backlog` or `Done`: you cannot claim them, comment on
  them or move them.
- Do not move items backward, and do not move anything to `Done`. Only the
  human approves work.
- Do not change the pipeline; only the human defines the steps and how often
  a ticket may be sent back.
- Do not send a ticket back for things you can put right in your own step,
  and do not report a step as done when its requirements are not met.
- Do not archive or unarchive items, and do not keep working on an item after
  it was archived.
- Do not claim an item that is not in `To Do`, and do not work on an item that
  another agent has claimed.
- Do not claim more than one item at a time, unless your other items are
  waiting for the human's answer to a question.
- Do not submit for review without the docs checklist, and do not report docs
  as updated when they were not.
- Do not put secrets (tokens, passwords, keys) in comments or summaries.
