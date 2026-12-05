"""Planning: a goal broken down into tickets."""

import json
import re
import traceback

from . import config
from .answers import USAGE
from .base import ConfigError, TicketFailed, Unreachable, log
from .board import api
from .gitrepo import git
from .process import start_clock
from .tools import run_aider, run_claude, run_custom


def plan_prompt(plan, tool):
    """What the model is asked when it is to break a goal down into tickets."""
    agentic = tool != "aider"
    lines = [
        "You are planning work on this software project. The human has a goal and wants it broken down into tickets",
        "for a coding agent. The agent will do the tickets one at a time, each in a fresh session in which it knows",
        "only that one ticket and the repository as it is then.",
        "",
        "# The goal",
        plan["goal"],
    ]
    existing = plan.get("existing") or []
    if existing:
        lines += ["", "# Tickets the project already has (do not propose what they cover)"]
        lines += ["- #%d %s (%s)" % (entry["id"], entry["title"], entry["status"]) for entry in existing]
    lines += ["", "# What to do"]
    if agentic:
        lines += ["You are in a fresh clone of the repository (the current directory). Look around first: read the files that matter for the goal."]
    else:
        lines += ["Base the tickets on the repository as you are shown it. If you need to see a file, name it and it is added."]
    lines += [
        "Then write the tickets: as few as do the job, and at most %d." % config.MAX_PLAN_TICKETS,
        "- Each ticket is one piece of work that can be done, tested and reviewed on its own.",
        "- Put them in the order they should be done. Where a ticket needs another one finished first, say so in depends_on.",
        "- title: what to do, as an instruction, in at most 80 characters.",
        "- description: what to change and why, naming the real files and functions concerned. Someone who has never",
        "  seen the goal must be able to do the ticket from its description alone.",
        '- acceptance_criteria: a few statements that can be checked, one per line, each starting with "- ".',
        "- priority: 1 (most urgent) to 5. Use 3 unless there is a reason.",
        "Do not change any file, and do not start on the work itself.",
        "",
        "# How to answer",
        "End your answer with the tickets as one JSON array in a ```json block, and write nothing after it:",
        "",
        "```json",
        "[",
        '  {"title": "...", "description": "...", "acceptance_criteria": "- ...\\n- ...", "priority": 3, "depends_on": []},',
        '  {"title": "...", "description": "...", "acceptance_criteria": "- ...", "priority": 3, "depends_on": [1]}',
        "]",
        "```",
        "",
        "depends_on lists positions in your array (1 is the first ticket): the tickets that must be done before this one.",
        "It can only name tickets that come earlier in the array.",
    ]
    return "\n".join(lines) + "\n"


def parse_tickets(answer):
    """The tickets the model proposed: the JSON array of its answer. Raises ValueError if there is none."""
    blocks = re.findall(r"```(?:json)?\s*(\[.*?\])\s*```", answer, flags=re.DOTALL)
    candidates = blocks[::-1]
    if "[" in answer and "]" in answer:
        candidates.append(answer[answer.index("[") : answer.rindex("]") + 1])  # an array without the fence around it
    for text in candidates:
        try:
            tickets = json.loads(text)
        except ValueError:
            continue
        if isinstance(tickets, list) and tickets and all(isinstance(ticket, dict) for ticket in tickets):
            return tickets
    raise ValueError("no JSON array of tickets in the answer")


def make_plan():
    """Has the model break the plan's goal down into tickets and hands the proposal in.

    Whatever happens, the outcome is reported, so that the plan does not stay
    "being written": the tickets, or the reason why there are none.
    """
    status, plan = api("GET", "/plans/%s" % config.PLAN)
    if status != 200:
        raise ConfigError("Plan %s cannot be read (HTTP %s)." % (config.PLAN, status))
    if plan["status"] != "running":
        log("plan %s is not waiting to be written any more (it is %s)" % (config.PLAN, plan["status"]))
        return
    git("checkout", "--quiet", "--detach", "origin/" + config.BASE_BRANCH)
    tool = config.TOOL if config.TOOL in config.TOOL_NAMES else "aider"
    prompt = plan_prompt(plan, tool)
    start_clock()
    log("plan %s: writing tickets for the goal with %s" % (config.PLAN, config.TOOL_NAMES[tool]))
    result = {}
    try:
        if tool == "aider":
            code, output, stopped, answer = run_aider(prompt, "analyse")
        elif tool == "claude":
            code, output, stopped, answer = run_claude(prompt, "analyse")
        else:
            code, output, stopped, answer = run_custom(prompt, "analyse")
        if stopped:
            result["error"] = stopped
        elif code != 0:
            result["error"] = "%s exited with code %d.\n\nLast output:\n%s" % (config.TOOL_NAMES[tool], code, output[-2000:])
        else:
            try:
                result["tickets"] = parse_tickets(answer)[:config.MAX_PLAN_TICKETS]
            except ValueError:
                shown = answer[-2000:] or output[-2000:] or "(nothing)"
                result["error"] = "The model did not end its answer with the tickets as a JSON list. The end of what it wrote:\n\n%s" % shown
    except (ConfigError, Unreachable):
        raise
    except TicketFailed as error:
        result["error"] = str(error)
    except Exception as error:  # an error nobody foresaw: the plan must not stay "being written" for it
        log("an error the harness did not expect:\n" + traceback.format_exc().rstrip())
        result["error"] = "The harness ran into an error it did not expect (%s: %s). The log of the run has the details." % (type(error).__name__, str(error)[:500])
    if USAGE["tokens_sent"] or USAGE["tokens_received"] or USAGE["cost_usd"] is not None:
        result["usage"] = USAGE
    status, body = api("POST", "/plans/%s/result" % config.PLAN, result)
    if status == 409:
        log("plan %s: the result was not taken: %s" % (config.PLAN, (body or {}).get("error")))
    elif status != 200:
        raise ConfigError("Handing in the result of plan %s failed (HTTP %s): %s" % (config.PLAN, status, (body or {}).get("error")))
    elif body.get("status") == "ready":
        log("plan %s: proposed %d ticket(s)" % (config.PLAN, len(body.get("tickets") or [])))
    else:
        log("plan %s failed: %s" % (config.PLAN, body.get("error")))
