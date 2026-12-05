"""What is read from a coding tool's answer and from what it printed.

What the run used (tokens and cost), the model's answer in Aider's chat
history, the verdict of the step, and the follow-up tickets and lessons it
proposes.
"""

import re

from . import config
from .base import log
from .board import api


# What the coding tool of this run has used so far: tokens sent to the model and received from it, and what
# that cost in US dollars (None while no price has been reported, as with a local model).
USAGE = {"tokens_sent": 0, "tokens_received": 0, "cost_usd": None}
SESSION = {"cost_before": 0.0}  # what the calls of Aider before the current one cost, in this run


def token_count(text):
    """A number of tokens as tools print it: "350", "4.2k", "1,234", "1.5M"."""
    match = re.match(r"([\d.,]*\d)\s*([kKmM]?)", text.strip())
    if not match:
        return 0
    try:
        value = float(match.group(1).replace(",", ""))
    except ValueError:
        return 0
    return int(round(value * {"": 1, "k": 1000, "m": 1000000}[match.group(2).lower()]))


def note_aider_usage(line):
    """Adds up what Aider reports after each reply of the model.

    The line reads "Tokens: 4.2k sent, 1.1k received. Cost: $0.02 message,
    $0.05 session." (the cost only for a model whose price Aider knows; with
    prompt caching there are also "cache write" and "cache hit" figures, which
    were sent as well). The session cost is a running total, so the last one
    counts, on top of what earlier calls of Aider in this run cost.
    """
    if "Tokens:" in line:
        for amount, what in re.findall(r"(\d[\d.,]*[kKmM]?) (sent|received|cache write|cache hit)", line.split("Tokens:", 1)[1]):
            USAGE["tokens_received" if what == "received" else "tokens_sent"] += token_count(amount)
        session = re.search(r"\$([\d,]*\.?\d+) session", line)
        if session:
            USAGE["cost_usd"] = SESSION["cost_before"] + float(session.group(1).replace(",", ""))
    return line


def report_usage(item_id, step=None):
    """Tells BotTheBuilder what this run used, so that it is kept with the run and counted against the budgets. `step`: which step the run did (a ticket can be on several at once)."""
    if not USAGE["tokens_sent"] and not USAGE["tokens_received"] and USAGE["cost_usd"] is None:
        return
    status, _ = api("POST", "/items/%d/usage" % item_id, USAGE if step is None else dict(USAGE, step=step))
    if status != 200:
        log("the usage of this run could not be reported (HTTP %s)" % status)
    cost = "" if USAGE["cost_usd"] is None else ", $%.4f" % USAGE["cost_usd"]
    log("this run used %d tokens sent, %d received%s" % (USAGE["tokens_sent"], USAGE["tokens_received"], cost))


def answers_in(history):
    """Splits the text of Aider's chat history file into the answers the model gave.

    In that file the prompt is quoted with "#### " and Aider's own notes with
    "> ". An answer is everything from the first other line up to the note
    "> Tokens: ..." that Aider writes after every reply. Lines inside an answer
    are kept as they are, so an answer may itself contain "#### " headings or
    "> " quotes.
    """
    answers, current = [], None
    for line in history.splitlines():
        if current is None:
            between = line.startswith(("> ", "#### ", "# aider chat started")) or line.strip() in ("", ">", "####")
            if not between:
                current = [line.rstrip()]
        elif line.startswith("> Tokens:"):
            answers.append("\n".join(current).strip())
            current = None
        else:
            current.append(line.rstrip())
    if current:
        answers.append("\n".join(current).strip())
    # Aider records a reasoning model's private thinking inside its own tag. It is not part of the answer.
    answers = [re.sub(r"<(thinking-content-\w+)>.*?(</\1>|\Z)", "", answer, flags=re.DOTALL).strip() for answer in answers]
    return [answer for answer in answers if answer]


def written_answer():
    """The model's answer for an analyse step, taken from Aider's chat history.

    When an answer names files, Aider adds them and asks the model again, so
    there can be several answers. The last one counts, unless it is only a
    brief follow-up to a much longer earlier one.
    """
    try:
        with open(config.CHAT_HISTORY, encoding="utf-8", errors="replace") as handle:
            answers = answers_in(handle.read())
    except OSError:
        return ""
    if not answers:
        return ""
    longest = max(answers, key=len)
    return longest if len(longest) > 1.5 * len(answers[-1]) else answers[-1]


def suggest_follow_ups(item_id, answer):
    """Posts the follow-up work the model proposed ("FOLLOW-UP: title | description" lines) as suggestions for the human."""
    proposals = re.findall(r"^\W*FOLLOW-UP:[ \t]*(\S.*)$", answer, flags=re.MULTILINE | re.IGNORECASE)
    for proposal in proposals[:config.MAX_FOLLOW_UPS]:
        title, _, description = proposal.partition("|")
        title = title.strip(" *`\t")[:200]
        if not title:
            continue
        status, body = api("POST", "/items/%d/suggestions" % item_id, {"title": title, "description": description.strip()[:5000], "agent": config.AGENT_NAME})
        if status == 201:
            log("ticket #%d: suggested a follow-up ticket: %s" % (item_id, title))
        elif status == 200:
            log("ticket #%d: follow-up not stored, the project has it already: %s" % (item_id, title))
        else:
            log("ticket #%d: follow-up not accepted (HTTP %s): %s" % (item_id, status, (body or {}).get("error")))
            break


def propose_lessons(item_id, answer):
    """Posts the rules the model says it learned ("LESSON: ..." lines) as proposals for the human to keep or drop."""
    for text in re.findall(r"^\W*LESSON:[ \t]*(\S.*)$", answer, flags=re.MULTILINE | re.IGNORECASE)[:config.MAX_LESSONS]:
        status, body = api("POST", "/items/%d/lessons" % item_id, {"text": text.strip(" *`\t")[:500]})
        if status == 201:
            log("ticket #%d: proposed a lesson: %s" % (item_id, text.strip()))
        elif status != 200:
            log("ticket #%d: lesson not accepted (HTTP %s): %s" % (item_id, status, (body or {}).get("error")))
            break


def step_verdict(answer):
    """How the model ended the step: "done", "send_back" (also for "NOT SATISFIED") or "question". The last "STEP RESULT:" line counts; none means done."""
    verdicts = re.findall(r"^\W*STEP RESULT\W*(DONE|SEND BACK|NOT SATISFIED|QUESTION)\b", answer, flags=re.MULTILINE | re.IGNORECASE)
    verdict = verdicts[-1].lower().replace(" ", "_") if verdicts else "done"
    return "send_back" if verdict == "not_satisfied" else verdict
