"""One run of the harness: one step of one ticket.

Which ticket and which step, the step from the ticket's branch to its report
on the board, what is said on the ticket when it fails, and the hand-over for
review after the last step.
"""

import time
import traceback
import urllib.parse

from . import config
from .answers import propose_lessons, report_usage, step_verdict, suggest_follow_ups
from .base import ConfigError, TicketFailed, Transient, Unreachable, failure, log
from .board import api, comment, fetch_attachments
from .gitrepo import built_on, checkout_ticket_branch, git, is_doc, merge_started_from, own_commits, own_diff, prepare_clone, push_branch, unresolved_conflicts
from .pipeline import send_back_target, stage_of, stages_of, use as use_shape
from .plan import make_plan
from .process import start_clock
from .steps import run_command, run_model_step, run_screenshots, use_cache
from .tools import step_tool


POSITION = {"step": 0}  # the step the ticket stands at after this container's step was reported

# What the comment on a failed step tells the human about what happens next.
AFTER_FAILURE = (
    "The ticket is still In Progress at this step, and BotTheBuilder has set it aside (on hold) and goes on with other tickets. "
    "Fix the cause or add guidance in a comment and press Resume in the ticket to retry the step, or move the ticket yourself."
)
AFTER_TRANSIENT = (
    "The ticket is still In Progress at this step. BotTheBuilder tries the step again by itself after a pause, "
    "as often as the harness settings allow, before it sets the ticket aside."
)


def failed_on_ticket(item_id, where, caught, output=""):
    """Says on the ticket why the harness stopped on it, and returns the TicketFailed the run is to end with.

    `caught` is whatever was raised. A TicketFailed says itself what went
    wrong. Anything else is an error nobody foresaw: a fault of the harness
    itself, a file it could not read or write, a tool that printed something
    in a form it does not know. It is reported on the ticket all the same,
    because a run that ends without a word there leaves the human with a
    ticket that stopped for no reason they can see; the traceback goes to the
    log of the run.
    """
    failed = caught
    if not isinstance(caught, TicketFailed):
        log("an error the harness did not expect:\n" + "".join(traceback.format_exception(type(caught), caught, caught.__traceback__)).rstrip())
        failed = TicketFailed(
            "The harness ran into an error it did not expect (%s: %s). The log of this run has the details; the fault may well be in BotTheBuilder and not in the ticket."
            % (type(caught).__name__, str(caught)[:500])
        )
    detail = "\n\nLast output:\n```\n%s\n```" % output[-3000:] if output else ""
    comment(item_id, "The harness stopped on this ticket at %s: %s%s\n\n%s" % (where, failed, detail, AFTER_TRANSIENT if isinstance(failed, Transient) else AFTER_FAILURE))
    return failed


def in_words(sources):
    """What was merged into the ticket's branch, as the start of a sentence: "The base branch `main`", "The base
    branch `main` and the work of ticket #3 (`botthebuilder/3-...`)"."""
    names = [source["name"] for source in sources]
    names = names[:1] + [name[0].lower() + name[1:] for name in names[1:]]
    return names[0] if len(names) == 1 else "%s and %s" % (", ".join(names[:-1]), names[-1])


def report_step(item_id, label, index, result, send_back):
    """Tells BotTheBuilder what a step concluded and logs what follows from it. Returns like run_step."""
    report = {"step": index, "output": result[:60000], "result": "send_back" if send_back else "done", "agent": config.AGENT_NAME}
    status, body = api("POST", "/items/%d/step" % item_id, report)
    if status == 409:
        # The human moved or archived the ticket meanwhile. Nothing more to do here.
        log("ticket #%d: %s was not accepted: %s" % (item_id, label, (body or {}).get("error")))
        return "gone"
    if status != 200:
        raise TicketFailed("Reporting %s of ticket #%d failed (HTTP %s): %s" % (label, item_id, status, (body or {}).get("error")))
    POSITION["step"] = body.get("pipeline_step") or 0
    if body.get("stage_waiting"):
        log("ticket #%d: %s %s; the ticket waits for the steps that run beside it" % (item_id, label, "was not satisfied" if send_back else "done"))
        return "waits"
    if body.get("sent_back"):
        if send_back:
            log("ticket #%d: %s was not satisfied and sent the ticket back to step %d" % (item_id, label, POSITION["step"] + 1))
        else:
            log("ticket #%d: %s done, but a step beside it was not satisfied: the ticket goes back to step %d" % (item_id, label, POSITION["step"] + 1))
        return "back"
    if body.get("moved_on"):
        log("ticket #%d: %s %s: the ticket goes on to step %d" % (item_id, label, "was not satisfied" if send_back else "done, but a step beside it was not satisfied", POSITION["step"] + 1))
    elif body.get("limit_reached"):
        log("ticket #%d: %s was not satisfied, but the send-back limit is used up; moving on" % (item_id, label))
    else:
        log("ticket #%d: %s done" % (item_id, label))
    return "next"


def run_step(item, steps, index, max_returns, questions=False, general="", lessons=()):
    """Runs one pipeline step for a claimed ticket and reports it.

    Returns "next" (the ticket moved on), "back" (it was sent back a step),
    "waits" (the step is done, and the ticket waits for the steps that run
    beside it), "asked" (the step asked the human a question; the ticket
    waits) or "gone" (the human took the ticket away meanwhile). POSITION
    says where the ticket stands afterwards. Raises TicketFailed if the
    step could not be completed, whatever the reason, after it has said so
    on the ticket (failed_on_ticket).
    """
    item_id = item["id"]
    step = steps[index]
    label = 'step %d/%d "%s"' % (index + 1, len(steps), step["name"])
    # A step may be "not satisfied" if that leads somewhere: back to an earlier step, unless the human switched
    # send-backs off, or on to a later one.
    target = send_back_target(steps, index)
    may_send_back = target >= 0 and (target > index or max_returns > 0)
    output = ""
    start_clock()
    try:
        branch, existing = checkout_ticket_branch(item)
        start = git("rev-parse", "HEAD")
        log("ticket #%d: %s, %s (branch %s)" % (item_id, item["title"], label, branch))
        # A step that changes code first brings the branch up to date with what it is started from: the base
        # branch and the work of the tickets it is built on. Every other step only makes sure that this work is
        # in its working copy, which it is not before the first step that writes code.
        sources, conflicts = merge_started_from(branch, step["kind"] == "code")
        behind = sum(source["behind"] for source in sources) if step["kind"] == "code" else 0

        if step["kind"] == "test":
            # No model here: a command decides. Passing moves the ticket on, failing sends it back to the code step.
            command = step.get("command") or ""
            log("running the command: " + command)
            code, output = run_command(command)
            if code is None:
                raise TicketFailed("The command `%s` did not finish within %g minutes and was stopped." % (command, config.TIMEOUT_MINUTES))
            if code in (126, 127):
                raise TicketFailed(
                    "The command `%s` could not be run (exit code %d). It runs inside the harness container, so the program it calls has to be installed in the harness image (HARNESS_IMAGE)."
                    % (command, code)
                )
            shown = "\n\nLast output:\n```\n%s\n```" % output[-config.COMMAND_OUTPUT_CHARS:] if output else ""
            send_back = code != 0
            if send_back:
                result = "The command `%s` failed with exit code %d.%s\n\nFix the code so that this command passes." % (command, code, shown)
            else:
                result = "The command `%s` passed.%s" % (command, shown)
            answer = ""
        elif step["kind"] == "screenshot":
            # No model here either: the app is started and pictures of its pages are attached to the ticket.
            send_back, result = run_screenshots(item, step, index)
            answer = ""
        else:
            merged = git("rev-parse", "HEAD")
            images, unseen = fetch_attachments(item)
            tool_name = config.TOOL_NAMES[step_tool(step, item)]
            try:
                code, output, stopped, answer = run_model_step(item, steps, index, may_send_back, questions, conflicts, images, unseen, general, lessons)
            finally:
                report_usage(item_id, index)  # also when the step failed or was stopped: it was used all the same
            if stopped:
                raise TicketFailed(stopped)
            if code != 0:
                raise failure("%s exited with code %d." % (tool_name, code), output)
            verdict = step_verdict(answer)
            send_back = may_send_back and verdict == "send_back"
            if questions and verdict == "question":
                # The step needs a decision from the human. Whatever it changed is dropped with this container;
                # the step runs again from the start once the answer is on the ticket.
                status, body = api("POST", "/items/%d/question" % item_id, {"question": answer[-8000:], "agent": config.AGENT_NAME, "step": index})
                if status == 409:
                    log("ticket #%d: the question of %s was not accepted: %s" % (item_id, label, (body or {}).get("error")))
                    return "gone"
                if status != 200:
                    raise TicketFailed("Posting the question of %s failed (HTTP %s): %s" % (label, status, (body or {}).get("error")))
                log("ticket #%d: %s asked the human a question; the ticket waits for the answer" % (item_id, label))
                return "asked"

        if step["kind"] not in config.CHECK_KINDS:
            suggest_follow_ups(item_id, answer)
            propose_lessons(item_id, answer)
        if step["kind"] in config.CHECK_KINDS:
            pass
        elif step["kind"] == "analyse":
            if not answer:
                raise failure("%s finished without writing an answer." % tool_name, output)
            result = answer
        else:
            left = unresolved_conflicts(conflicts)
            if left:
                raise TicketFailed(
                    "%s %s merged into the ticket's branch, but %s left conflict markers in: %s. Nothing was pushed."
                    % (in_words(sources), "was" if len(sources) == 1 else "were", tool_name, ", ".join(left))
                )
            commits = git("log", "--format=- %s", "%s..HEAD" % merged)
            first_code_step = next(i for i, other in enumerate(steps) if other["kind"] == "code")
            result = "No changes were needed in this step."
            if not commits and index == first_code_step and not send_back and not (existing and behind):
                # The first code step has to leave work on the ticket's branch. What counts is what the branch holds
                # of its own (against the base branch, and against the work it is built on, which was merged in
                # above and is not the ticket's), not what this run added: a run of this step that had pushed its
                # commits and then could not report them (the board was being restarted) is done again, and rightly
                # finds nothing more to do.
                held = int(git("rev-list", "--count", "--no-merges", *own_commits()) or 0)
                if not held:
                    raise failure("%s finished without committing any change." % tool_name, output)
                result = "No changes were needed in this step. The ticket's branch `%s` already holds %d commit(s) that `%s` does not have." % (branch, held, config.BASE_BRANCH)
            if commits:
                changed = [path for path in git("diff", "--name-only", "%s..HEAD" % merged).splitlines() if path]
                result = "Committed to `%s`:\n%s\n\nFiles changed in this step:\n%s" % (branch, commits, "\n".join("- " + path for path in changed))
            if sources:
                note = " ".join(
                    ("%s had moved on by %d commit(s) and was merged into `%s` first." if source["ticket"] is None else "%s holds %d commit(s) that this ticket's branch did not have yet and was merged into `%s` first.")
                    % (source["name"], source["behind"], branch)
                    for source in sources
                )
                if conflicts:
                    note += " That gave conflicts in %s, which were resolved in this step." % ", ".join("`%s`" % path for path in conflicts)
                result = "%s\n\n%s" % (note, result)
            if git("rev-parse", "HEAD") != start:
                push_branch(branch)
            if send_back:
                # The reason for sending back is what the model wrote; that is what the previous step needs to read.
                result = "%s\n\n%s" % (answer[-6000:], result if commits else "No code was changed in this step.")
        return report_step(item_id, label, index, result, send_back)
    except (ConfigError, Unreachable):
        raise  # not this ticket's failure, or nobody to tell
    except Exception as caught:  # on purpose everything: see failed_on_ticket
        raise failed_on_ticket(item_id, label, caught, output)


def submit_for_review(item, steps):
    """After the last step: hands the ticket to the human with a summary and the docs checklist."""
    item_id = item["id"]
    branch, existing = checkout_ticket_branch(item)
    # What the ticket itself did: the work it is built on is on its branch too, and is another ticket's.
    commits = git("log", "--format=- %s", *own_commits()) if existing else ""
    changed = [path for path in git(*(own_diff() + ["--name-only"])).splitlines() if path] if existing else []
    docs = [path for path in changed if is_doc(path)]
    if commits:
        others = sorted({source["ticket"] for source in built_on()})
        numbers = ", ".join("#%d" % other for other in others)
        stacked = [
            "Built on the work of %s, which is in Review and not on `%s` yet. The branch holds that work too; what is" % (numbers, config.BASE_BRANCH),
            "listed here, and the changes shown for this ticket, leave it out. Approve %s first." % numbers,
        ] if others else []
        delivered = [
            "Branch: `%s` (pushed to your repository; based on `%s`)" % (branch, config.BASE_BRANCH),
        ] + stacked + [
            "",
            "Commits on the branch:",
            commits,
            "",
            "Files changed on the branch:",
            "\n".join("- " + path for path in changed) or "- (none)",
            "",
            "How to test: `git checkout %s`, then run the project's tests and check the acceptance criteria." % branch,
            "",
            "When you move this ticket to Done, the branch is merged into `%s`, so the files appear there" % config.BASE_BRANCH,
            "(unless you switched that off in the harness settings).",
        ]
    else:
        delivered = ["No code was changed for this ticket, so there is no branch to check out."]
    # How the pipeline went for this ticket, as BotTheBuilder recorded it.
    _, current = api("GET", "/items/%d" % item_id)
    current = current or {}
    notes = []
    if current.get("pipeline_unresolved"):
        notes += [
            "WARNING: not every step was satisfied. A step wanted to send the ticket back again, but the limit of send-backs",
            'was used up, so the pipeline moved on. Look for "NOT SATISFIED" in the comments above before you approve.',
            "",
        ]
    elif current.get("pipeline_returns"):
        notes += ["The ticket was sent back a step %d time(s) on the way, and every step was satisfied in the end." % current["pipeline_returns"], ""]
    summary = "\n".join(
        ["The harness finished ticket #%d: all %d pipeline steps are done." % (item_id, len(steps)), ""]
        + notes
        + delivered
        + ["", "The result of each step is in the comments above."]
    )
    review = {"summary": summary, "docs_updated": bool(docs), "docs_files": docs}
    if existing:
        # Where the branch stands now: what the human is later shown as changed "since the last review" is counted from here.
        review["head"] = git("rev-parse", "HEAD")
    if not docs:
        review["docs_skipped_reason"] = "No documentation file was changed on the ticket's branch (no docs/ path, Markdown or OpenAPI file)."
    status, body = api("POST", "/items/%d/review" % item_id, review)
    if status == 200:
        log("ticket #%d submitted for review" % item_id)
    elif status == 409:
        log("ticket #%d was not accepted for review: %s" % (item_id, (body or {}).get("error")))
    else:
        raise TicketFailed("Submitting ticket #%d for review failed (HTTP %s): %s" % (item_id, status, (body or {}).get("error")))


def take_ticket():
    """Returns the one ticket this container will work on, or None if there is nothing to do."""
    if config.TICKET:
        # BotTheBuilder started this container for one particular ticket, in that ticket's repository.
        status, item = api("GET", "/items/%s" % config.TICKET)
        if status != 200:
            raise ConfigError("Ticket #%s cannot be read (HTTP %s)." % (config.TICKET, status))
        if item["status"] == "In Progress" and item["claimed_by"] == config.AGENT_NAME and not item.get("question_at"):
            return item
        if item["status"] == "To Do":
            status, claimed = api("POST", "/items/%s/claim" % config.TICKET, {"agent": config.AGENT_NAME})
            if status == 200:
                return claimed
        log("ticket #%s is not waiting for this agent any more (it is %s%s)" % (config.TICKET, item["status"], ", waiting for the human's answer" if item.get("question_at") else ""))
        return None
    # The ticket an earlier container of this agent left In Progress comes first:
    # that is how the pipeline moves from one step to the next.
    _, in_progress = api("GET", "/items?status=In%20Progress")
    for item in in_progress or []:
        if item["claimed_by"] == config.AGENT_NAME and not item.get("question_at"):
            _, detail = api("GET", "/items/%d" % item["id"])
            return detail

    claimed = None
    for _ in range(3):
        status, item = api("GET", "/next")
        if status == 204:
            return None
        if status != 200:
            raise ConfigError("GET /api/agent/next answered HTTP %s" % status)
        status, claimed = api("POST", "/items/%d/claim" % item["id"], {"agent": config.AGENT_NAME})
        if status == 200:
            return claimed
        log("could not claim ticket #%d (HTTP %s), trying again" % (item["id"], status))
        time.sleep(2)
    raise ConfigError("Could not claim a ticket after three attempts: %s" % (claimed or {}).get("error"))


def main():
    if not config.AGENT_TOKEN:
        raise ConfigError("AGENT_TOKEN is not set.")
    status, _ = api("GET", "/pipeline")
    if status == 401:
        raise ConfigError("BotTheBuilder rejected the agent token.")
    if status != 200:
        raise ConfigError("BotTheBuilder did not return a pipeline (HTTP %s)." % status)
    prepare_clone()
    use_cache()
    if config.PLAN:
        make_plan()
        return

    item = take_ticket()
    if item is None:
        log("Nothing to do. Exiting." if config.TICKET else "To Do is empty. Exiting.")
        return
    # The steps for this ticket: its project may have a pipeline of its own.
    status, pipeline = api("GET", "/pipeline?project=" + urllib.parse.quote(item.get("project") or "", safe=""))
    steps = (pipeline or {}).get("steps") or []
    if status != 200 or not steps:
        raise ConfigError("BotTheBuilder did not return a pipeline (HTTP %s)." % status)
    # Which steps run side by side and where a ticket goes from each: the board works that out and sends it along.
    shape = (pipeline or {}).get("shape") or {}
    if not isinstance(shape.get("stages"), list) or not isinstance(shape.get("exits"), list):
        raise ConfigError("BotTheBuilder sent a pipeline without its shape: the board is older than this harness. Rebuild both with \"docker compose up -d --build\".")
    use_shape(shape)
    max_returns = (pipeline or {}).get("max_returns") or 0
    questions = bool((pipeline or {}).get("questions"))
    general = (pipeline or {}).get("general_prompt") or ""
    lessons = [text for text in (pipeline or {}).get("lessons") or [] if isinstance(text, str)]
    index = item.get("pipeline_step") or 0
    if index < len(steps):
        # The ticket is at a stage: one step, or several that run side by side. This container does one of them:
        # the one it was started for, else the first that has not reported.
        reported = item.get("stage_done") or {}
        waiting = [step for step in stages_of(steps)[stage_of(steps, index)] if str(step) not in reported]
        if config.STEP:
            if not config.STEP.isdigit() or int(config.STEP) not in waiting:
                log("Step %s of ticket #%d is not waiting to be done (the ticket is at step %d). Nothing to do." % (config.STEP, item["id"], index + 1))
                return
            index = int(config.STEP)
        elif not waiting:
            log("Every step ticket #%d is on has reported. Nothing to do." % item["id"])
            return
        else:
            index = waiting[0]
        outcome = run_step(item, steps, index, max_returns, questions, general, lessons)
        if outcome in ("gone", "asked", "waits", "back"):
            if outcome in ("waits", "back"):
                log("Exiting so that the next step gets a fresh container.")
            return
        index = POSITION["step"]
    if index >= len(steps):
        try:
            submit_for_review(item, steps)
        except (ConfigError, Unreachable):
            raise
        except Exception as caught:  # as in run_step: the ticket says why it was not handed over
            raise failed_on_ticket(item["id"], "the hand-over for review", caught)
        log("Done with ticket #%d." % item["id"])
    # One step per container, on purpose: nothing from this step (files, Aider's
    # conversation, caches) can reach the next one except through the ticket.
    log("Exiting so that the next step gets a fresh container.")
