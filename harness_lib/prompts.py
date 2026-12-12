"""The prompt for one model step."""

import os

from . import config
from .diffparts import branch_changes, changes_section
from .gitrepo import built_on
from .pipeline import send_back_target, stage_exits, stage_of, stages_of
from .summary import conversation, kept


def after_done(steps, index):
    """What a prompt says happens to the ticket when the step is satisfied."""
    number = stage_of(steps, index)
    stages = stages_of(steps)
    done = stage_exits(steps, number)[0]
    beside = " once the steps that run beside this one are done too" if len(stages[number]) > 1 else ""
    if done == "end":
        return "The ticket then moves on to the next step." if number + 1 >= len(stages) and not beside else "The ticket is then handed to the human for review%s." % beside
    if done == number + 1:
        return "The ticket then moves on to the next step%s." % beside
    return 'The ticket then goes on to step %d ("%s")%s; the steps between are skipped.' % (stages[done][0] + 1, steps[stages[done][0]]["name"], beside)


def build_prompt(item, steps, index, may_send_back, may_ask=False, conflicts=(), images=(), unseen=(), general="", tool="aider", lessons=(), changes=None, reading=0, notes=()):
    """The prompt for one model step.

    `changes` is what branch_changes found (it is looked up if not given).
    With `reading` set, the prompt is for one part of a diff that is read in
    parts: it asks for notes on that part instead of the step's result.
    `notes` are the notes on the parts read so far.
    """
    step = steps[index]
    analyse = step["kind"] == "analyse"
    # Aider is handed files and answers once. The other tools are agents: they look around and act by themselves.
    agentic = tool != "aider"
    lines = [
        "You are working on ticket #%d from the project board." % item["id"],
        'This is step %d of %d of the work on this ticket: "%s".' % (index + 1, len(steps), step["name"]),
    ]
    if agentic:
        lines += [
            "",
            "# How you work here",
            "You are running unattended in a fresh clone of the project's repository (the current directory), on this",
            "ticket's branch. Nobody can answer you while you work. Find and read the files you need yourself.",
        ]
        context = [name for name in config.READ_FILES if os.path.isfile(os.path.join(config.CLONE, name))]
        if context:
            lines += ["Read these first; they hold for all work in this repository: %s." % ", ".join(context)]
        if analyse:
            lines += ["Do not change any file in this step. The last message you write is the result of this step."]
        else:
            lines += [
                "Run the project's tests, or whatever else shows that your change works, and keep going until it does.",
                "Do not commit, push, switch branches or rewrite history: when you finish, everything you changed is",
                "committed to the ticket's branch for you. The last message you write is the result of this step: say",
                "briefly what you did.",
            ]
    if general.strip():
        # What the human wants every step to keep in mind comes first; the step's own instructions follow and build on it.
        lines += ["", "# General instructions (they apply to every step of the work on this ticket)", general.strip()]
    if lessons:
        # What earlier tickets of this project taught: the human rejected work for these reasons before.
        lines += ["", "# Lessons from earlier tickets of this project (keep to every one of them)"]
        lines += ["- " + lesson for lesson in lessons]
    lines += [
        "",
        "# Your task in this step",
        step["prompt"],
        "",
        "# Ticket title",
        item["title"],
        "",
        "# Ticket description",
        item["description"] or "(none)",
        "",
        "# Acceptance criteria",
        item["acceptance_criteria"] or "(none given)",
    ]
    digest, covered, fresh = conversation(item)
    if digest or fresh:
        lines += ["", "# Conversation on this ticket so far (oldest first)"]
        if digest:
            # The older part of a long conversation is handed on as a summary; what the human said in it also word for word.
            lines += ["", "The first %d comment(s) are not shown in full, to save room. This is a summary of them:" % len(covered), "", digest["body"].strip()]
            said = [entry for entry in covered if entry["author"] in config.KEPT_AUTHORS]
            if said:
                lines += ["", 'What "human" and "github" wrote in those comments, word for word:']
                for entry in said:
                    lines += ["", "[%s] %s wrote:" % (entry["created_at"], entry["author"]), kept(entry)]
            if fresh:
                lines += ["", "The comments since then, in full:"]
        for entry in fresh:
            lines += ["", "[%s] %s wrote:" % (entry["created_at"], entry["author"]), entry["body"]]
        lines += [
            "",
            'Comments that begin with "Step n/m" are the results of earlier steps; build on them.',
            'If the latest of them says the ticket was "sent back to step %d", you are repeating this step' % (index + 1),
            "because the step after it was not satisfied: do exactly what that comment asks for.",
            'Comments by "human" are instructions. If a "human" comment comes after earlier work, that work',
            "was rejected and the comment says what to fix: address every point of it in this step.",
            'The same goes for comments by "github": they pass on what a reviewer or a failed check said about the',
            "pull request of this ticket.",
            'Comments by "BotTheBuilder" are the board\'s own: they say what happened to the ticket. If one says that a',
            "ticket this one is built on was sent back, that work has changed since: check what was done for this",
            "ticket against it and adapt it where it no longer fits.",
        ]
    stacked = built_on()
    if stacked:
        # The ticket was started while tickets it waits for were still in Review: their work is on its branch.
        lines += [
            "",
            "# Work this ticket is built on",
            "This ticket waits for other tickets whose work is finished and in review, but not on the base branch",
            "`%s` yet:" % config.BASE_BRANCH,
        ]
        lines += [
            "- ticket #%d, branch `%s`%s" % (source["ticket"], source["ref"][len("origin/"):], " (NOT in the working copy of this step: it conflicts with the rest, and is merged in by the next step that writes code)" if source["skipped"] else "")
            for source in stacked
        ]
        lines += [
            "That work has been merged into this ticket's branch, so it is in the working copy: build on it. It is not",
            "part of this ticket. Do not redo, rework or revert it, and do not report it as a change of this ticket;",
            "what is shown below as changed for this ticket leaves it out. If something in it is wrong for this",
            "ticket, say so in your answer.",
        ]
    lines += changes_section(changes or branch_changes(), analyse, agentic, reading, notes)
    if images:
        lines += [
            "",
            "# Images attached to the ticket",
            "These images belong to the ticket. %s look at them." % ("They are files on this machine; open each one and" if agentic else "They are part of this conversation as image files;"),
            "Those the human attached are part of the task (a screenshot of the problem, a mock-up of what is wanted,",
            "and so on). Those marked as screenshots of the running app show what the work on this ticket looks like so far:",
        ]
        lines += ['- %s (attached as "%s")' % (path if agentic else os.path.basename(path), name) for path, name in images]
        lines += ["They are for you to look at. Do not add them to the repository or refer to their path in the code."]
    if unseen:
        lines += [
            "",
            "# Attachments you cannot see",
            "These files are attached to the ticket but are not shown to you: %s." % ", ".join(unseen),
            "Do not guess what they contain. Work from the text of the ticket, and say so in your answer if the",
            "ticket cannot be done properly without them.",
        ]
    if conflicts:
        lines += ["", "# Merge conflicts to resolve first"]
        if stacked:
            lines += [
                "The base branch `%s`, or the work this ticket is built on, has changed since this ticket's branch last" % config.BASE_BRANCH,
                "took it in. It has been merged into the ticket's branch, and these files have conflicts:",
            ]
        else:
            lines += [
                "The base branch `%s` has changed since this ticket was started. It has been merged into the ticket's" % config.BASE_BRANCH,
                "branch, and these files have conflicts:",
            ]
        lines += ["- " + path for path in conflicts]
        lines += [
            "They %scontain conflict markers (<<<<<<<, =======, >>>>>>>). Before anything else," % ("" if agentic else "are in the chat and "),
            "resolve every conflict: keep what both sides intended (this ticket's change and the change from %s)" % ("what was merged in" if stacked else "`%s`" % config.BASE_BRANCH),
            "and remove all the markers. Then do the task of this step.",
        ]
    if reading:
        total = len((changes or {}).get("entries") or [])
        lines += [
            "",
            "# What to write now",
            "Not the result of this step: that comes after the last part. Write your notes on part %d." % reading,
            "- The notes are all you will have of this part when you write the result, so name files, line numbers,",
            "  functions and variables exactly. At most %d words." % max(100, min(config.PART_NOTES_CHARS, config.DIFF_CHARS // max(1, total)) // 6),
            "- Note everything in this part that bears on your task in this step: what is wrong, missing or against",
            "  the plan or the acceptance criteria, with the place and the reason. Do not list what is fine.",
            "- What can only be judged together with another part (a function called here and defined there, a",
            "  variable set there), note as an open point and name that part; the index says where each name is",
            "  defined. If this part settles an open point of your earlier notes, say so.",
            "- If there is nothing to note on this part, write: Nothing to note.",
            "- Do not change any file. Write no STEP RESULT, FOLLOW-UP or LESSON line.",
        ]
        return "\n".join(lines) + "\n"
    lines += ["", "# Rules"]
    if analyse:
        lines += [
            "- Do not change any file. Your written answer is the result of this step and is passed on to the next step.",
            "- Be brief and concrete. Do not list things that are fine, and do not speculate about problems you cannot point to.",
        ]
        if agentic:
            lines += ["- Write the complete answer in your last message; what you wrote before it is not passed on."]
        else:
            lines += [
                "- Write the complete answer in one message. If files are added to the chat after your answer, reply with the",
                "  complete answer again, improved by what you now see. Never reply with only a short acknowledgement.",
            ]
    else:
        lines += [
            "- Documentation is part of the change: update every documentation file the change affects.",
            "- Add or update tests where the project has tests.",
        ]
    lines += [
        "- Stay within this ticket. If you notice other work that should be done (a bug elsewhere, missing tests, a",
        "  refactoring), do not do it. Propose it instead, each on a line of its own, at most %d, in exactly this form:" % config.MAX_FOLLOW_UPS,
        "  FOLLOW-UP: <short title> | <one or two sentences on what and why>",
        "  The human decides whether it becomes a ticket. Most steps have nothing to propose; then write no such line.",
        "- If work on this ticket was rejected or sent back, and what had to be corrected is a rule that will hold for",
        "  later tickets of this project too (a convention, a mistake not to repeat), state the rule on a line of its",
        "  own, at most %d, in exactly this form:" % config.MAX_LESSONS,
        "  LESSON: <the rule, in one sentence, without reference to this ticket>",
        "  The human decides whether it is kept. Write no such line for something that only concerns this ticket.",
    ]
    if may_ask:
        lines += ["- Decide open points yourself wherever you reasonably can: make an assumption and state it."]
    else:
        lines += ["- Do not ask questions. Make reasonable assumptions and state them."]
    if may_send_back or may_ask:
        lines += [
            "",
            "# How to finish this step",
            "The last line of your answer must be exactly one of these lines:",
            "",
            "STEP RESULT: DONE",
            "    if the requirements of this step are met. %s" % after_done(steps, index),
        ]
    if may_send_back:
        target = send_back_target(steps, index)
        previous = steps[target]["name"]
        if target > index:
            # "Not satisfied" leads on, to a step that is there to deal with what this one found.
            lines += [
                "",
                "STEP RESULT: NOT SATISFIED",
                "    if they are not met. Above that line, say precisely what is wrong or missing, so that it can be",
                '    put right. The ticket then goes on to step %d ("%s"), which is given what you wrote.' % (target + 1, previous),
            ]
        else:
            which = "previous step" if target == index - 1 else "earlier step %d" % (target + 1)
            lines += [
                "",
                "STEP RESULT: SEND BACK",
                '    if they are not met and cannot be met within this step, because the work of the %s ("%s")' % (which, previous),
                "    has to be redone first. Above that line, say precisely what that step must do differently.",
                "    The ticket then returns to that step. Do this only when it is really necessary.",
            ]
    if may_ask:
        lines += [
            "",
            "STEP RESULT: QUESTION",
            "    if you cannot do this step without a decision from the human: something essential is not said in the",
            "    ticket or the conversation, and a wrong guess would waste the work. Above that line, ask your question",
            "    (or questions) so that it can be answered in a sentence, with the options you see. Change no file.",
            "    The ticket then waits, and this step runs again with the human's answer. Use this rarely: if an answer",
            "    by \"human\" to an earlier question is in the conversation, do not ask the same thing again.",
        ]
    return "\n".join(lines) + "\n"
