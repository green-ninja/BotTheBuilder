"""The conversation on a ticket as a prompt carries it, and the summary that replaces its older part when it has grown too long."""

from . import config
from .base import log
from .board import api
from .tools import ask_model


def comment_size(entry):
    """What a comment takes in a prompt, in characters."""
    return len(entry["body"]) + 60


def conversation(item):
    """The conversation on a ticket as a prompt carries it: (the summary of its older part or None, the comments that summary covers, the comments after it)."""
    comments = item.get("comments") or []
    digest = item.get("digest") if (item.get("digest") or {}).get("body") else None
    upto = digest["upto"] if digest else 0
    return digest, [entry for entry in comments if entry["id"] <= upto], [entry for entry in comments if entry["id"] > upto]


def kept(entry):
    """A comment by the human or by GitHub from the summarised stretch, as it is handed on word for word."""
    body = entry["body"]
    return body if len(body) <= config.KEPT_CHARS else body[:config.KEPT_CHARS] + "\n[... cut off after %d characters; the summary above covers the rest ...]" % config.KEPT_CHARS


def conversation_size(item):
    digest, covered, fresh = conversation(item)
    said = sum(len(kept(entry)) + 60 for entry in covered if entry["author"] in config.KEPT_AUTHORS)
    return (len(digest["body"]) if digest else 0) + said + sum(comment_size(entry) for entry in fresh)


def summary_prompt(item, earlier, entries, room):
    """The prompt that has the model write the summary which later steps are given in place of the older comments."""
    cut = lambda text: text if len(text) <= 3000 else text[:3000] + "\n[... cut off ...]"  # noqa: E731
    lines = [
        'You keep the notes on ticket #%d of a project board: "%s".' % (item["id"], item["title"]),
        "A model works on the ticket in steps (plan, code, review and so on). Every step is given the ticket and the",
        "conversation on it, in which each step leaves its result and the human leaves instructions. That conversation",
        "has become too long to hand on in full. Write the summary that the next steps are given in place of its",
        "older part. They will not see the comments themselves, so whatever you leave out is lost to them.",
        "",
        "# What the summary must hold",
        "- The plan in force: what is to be built and how, with the decisions taken and the reason for each. Where a",
        "  later comment changed the plan, only what holds now.",
        "- What has been done: the files, functions, classes and variables that were added or changed, by name, and",
        "  what each is for.",
        "- What was found wrong (by a review, a test, a check, the human) and, for each point, whether it has been",
        "  fixed since. A point that is still open must not be lost.",
        '- Everything "human" asked for or decided, as close to their words as it can be said briefly.',
        "- Assumptions that were stated, and questions that were asked together with their answers.",
        "",
        "# Rules",
        "- Keep names exact: file paths, functions, variables, commands, error messages, numbers.",
        "- Leave out what no longer matters: findings that were fixed and are settled, how a result was arrived at,",
        "  repetitions, pleasantries.",
        "- Add nothing that is not in the conversation. Do not judge the work and do not propose anything.",
        "- At most %d words. Plain text with a few short headings and lists." % max(150, room // 6),
        "- Your answer is the summary and nothing else: no introduction, no closing remark, no STEP RESULT line.",
        "",
        "# Ticket description",
        cut(item["description"] or "(none)"),
        "",
        "# Acceptance criteria",
        cut(item["acceptance_criteria"] or "(none given)"),
    ]
    if earlier:
        lines += [
            "",
            "# The summary so far",
            "It covers the comments before the ones below. Bring it up to date with them: one summary of everything,",
            "not the old one with something appended.",
            "",
            earlier,
        ]
    lines += ["", "# Comments to take into the summary (oldest first)"]
    for head, body in entries:
        lines += ["", head, body]
    return "\n".join(lines) + "\n"


def summary_batches(comments, limit):
    """The comments to summarise as (heading, text) pairs, in batches of at most about `limit` characters. A comment longer than that is cut into pieces."""
    pieces = []
    for entry in comments:
        head = "[%s] %s wrote:" % (entry["created_at"], entry["author"])
        body = entry["body"]
        for start in range(0, max(1, len(body)), limit):
            pieces.append((head if start == 0 else head[:-1] + " (continued):", body[start : start + limit]))
    batches, current, used = [], [], 0
    for piece in pieces:
        size = len(piece[0]) + len(piece[1]) + 2
        if current and used + size > limit:
            batches.append(current)
            current, used = [], 0
        current.append(piece)
        used += size
    if current:
        batches.append(current)
    return batches


def summarise_conversation(item, tool, model):
    """Replaces the older part of a conversation that has grown too long by a summary, which BotTheBuilder keeps with the ticket.

    It happens when what a prompt would carry of the conversation exceeds
    HARNESS_HISTORY_CHARS, or when the human asked for it on the ticket. The
    newest comments stay as they are (as many as fit into half that measure,
    the newest one always; only the newest one if the human asked). The ones
    before them, together with an earlier summary, are summarised by the
    step's own coding tool and model. `item` is changed to carry the new
    summary. If the summary cannot be written, the item is left as it is and
    the step is given the conversation as before.
    """
    digest, _, fresh = conversation(item)
    wanted = bool(item.get("digest_wanted"))
    size = conversation_size(item)
    if not wanted and (config.HISTORY_CHARS <= 0 or size <= config.HISTORY_CHARS):
        return
    measure = config.HISTORY_CHARS if config.HISTORY_CHARS > 0 else config.DEFAULT_HISTORY_CHARS
    keep, used = [], 0
    for entry in reversed(fresh):
        if keep and (wanted or used + comment_size(entry) > measure // 2):
            break
        keep.insert(0, entry)
        used += comment_size(entry)
    old = fresh[: len(fresh) - len(keep)]
    if not old:
        if not wanted:
            log("the conversation on this ticket is %d characters long, but it is the newest comment that makes it so; nothing is summarised" % size)
        return
    why = "the human asked for a summary" if wanted and (config.HISTORY_CHARS <= 0 or size <= config.HISTORY_CHARS) else "the conversation on this ticket is %d characters long (the limit is %d)" % (size, config.HISTORY_CHARS)
    log("%s: summarising %d comment(s)%s; the newest %d stay as they are" % (why, len(old), " together with the summary there was" if digest else "", len(keep)))
    room = min(config.MAX_DIGEST_CHARS, max(1500, measure // 4))
    summary = digest["body"] if digest else ""
    before = len(summary) + sum(comment_size(entry) for entry in old)
    for batch in summary_batches(old, measure):
        code, _, stopped, answer = ask_model(tool, summary_prompt(item, summary, batch, room), model, bare=True)
        answer = "\n".join(line for line in (answer or "").splitlines() if not line.startswith("STEP RESULT:")).strip()
        if stopped or code != 0 or not answer:
            reason = stopped or ("%s exited with code %s" % (config.TOOL_NAMES[tool], code) if code != 0 else "the model wrote nothing")
            log("the summary could not be written (%s); this step is given the conversation as it is" % reason)
            return
        summary = answer[:config.MAX_DIGEST_CHARS]
    if len(summary) >= before:
        log("the summary came out no shorter than what it summarises (%d characters for %d); it is not used" % (len(summary), before))
        return
    upto = old[-1]["id"]
    status, body = api("POST", "/items/%d/digest" % item["id"], {"summary": summary, "upto": upto, "agent": config.AGENT_NAME})
    if status != 200:
        log("the summary could not be stored with the ticket (HTTP %s: %s); it is used for this step only" % (status, (body or {}).get("error")))
    item["digest"] = {"body": summary, "upto": upto}
    log("the summary takes %d characters in place of %d; the conversation is now %d characters in a prompt" % (len(summary), before, conversation_size(item)))
