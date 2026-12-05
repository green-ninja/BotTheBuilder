#!/usr/bin/env python3
"""Aider harness for BotTheBuilder.

Runs inside the Aider container that the launcher starts. It does exactly ONE
pipeline step of ONE ticket and then exits, so that every step gets a
brand-new container: a new filesystem, a new clone of the repository and a new
Aider process with no memory of earlier steps or tickets. BotTheBuilder starts the
next container for the next step.

    my In Progress ticket (if any), else next -> claim
    -> run the ticket's current pipeline step with Aider
    -> report the step (its result becomes a comment on the ticket)
    -> after the last step: submit the ticket for review

A step is one of three kinds. An "analyse" step asks Aider for a written
answer (a plan, a review, a QA report) and changes nothing. A "code" step lets
Aider change the code, and its commits are pushed. A "test" step does not use
the model at all: it runs a command (the project's tests, say) in the working
copy. Nor does a "screenshot" step: it starts the app, opens its pages in a
headless browser and attaches pictures of them to the ticket, for the human
and for later steps to look at. What one step produced reaches the next only through the ticket's
comments and the ticket's branch.

A step that finds its requirements unmet can send the ticket back to an
earlier step: a model step by ending its answer with "STEP RESULT: SEND BACK",
a test step by its command failing. BotTheBuilder decides whether that is still
allowed (there is a limit per ticket) and which step runs next; this script
only reports what the step concluded.

A model step that cannot go on without a decision from the human can end its
answer with "STEP RESULT: QUESTION" (unless the human switched that off). The
question is posted on the ticket, the ticket waits, and the same step runs
again, in a new container, once the human has answered.

It never touches the working tree of the mounted repository. It works in its
own clone and hands the ticket back as a branch `botthebuilder/<id>-<title>` pushed into
the mounted repository.

Exit codes: 0 = the step was completed (or there was nothing to do), 1 = the
step failed (the ticket stays In Progress at that step, with a comment that
says why), 2 = configuration problem, 3 = the step failed in a way that may
pass by itself (the model provider had trouble, or BotTheBuilder did not
answer for minutes), so it is worth trying again later.

Python standard library only; it must run on the Python of the Aider image.
"""

import sys

# The modules are in the folder harness_lib beside this file; Python looks there because the folder of the script it
# is started with comes first on its search path. A container runs this once, so nothing is kept as bytecode
# (which also keeps a run from the repository, as in the tests, from leaving __pycache__ there).
sys.dont_write_bytecode = True

from harness_lib.base import ConfigError, TicketFailed, Transient, Unreachable, log  # noqa: E402
from harness_lib.run import main  # noqa: E402


if __name__ == "__main__":
    try:
        main()
    except Unreachable as error:
        log("FAILED, BUT IT MAY PASS: %s" % error)
        sys.exit(3)
    except Transient as error:
        log("FAILED, BUT IT MAY PASS: %s" % error)
        sys.exit(3)
    except TicketFailed as error:
        log("FAILED: %s" % error)
        sys.exit(1)
    except ConfigError as error:
        log("CONFIGURATION PROBLEM: %s" % error)
        sys.exit(2)
