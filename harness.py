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

import codecs
import collections
import http.client
import json
import os
import re
import select
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

BOTTHEBUILDER_URL = os.environ.get("BOTTHEBUILDER_URL", "http://botthebuilder:8000").rstrip("/")
AGENT_TOKEN = os.environ.get("AGENT_TOKEN", "")
AGENT_NAME = os.environ.get("AGENT_NAME", "aider")
REPO_DIR = os.environ.get("HARNESS_REPO_DIR", "/repo")
WORK_DIR = os.environ.get("HARNESS_WORK_DIR", "/tmp/botthebuilder-harness")
BASE_BRANCH = os.environ.get("HARNESS_BASE_BRANCH", "")
AIDER_CMD = shlex.split(os.environ.get("HARNESS_AIDER_CMD", "aider"))
AIDER_ARGS = shlex.split(os.environ.get("HARNESS_AIDER_ARGS", ""))
READ_FILES = [name.strip() for name in os.environ.get("HARNESS_READ", "docs/CONVENTIONS.md").split(",") if name.strip()]
TIMEOUT_MINUTES = float(os.environ.get("HARNESS_TIMEOUT_MINUTES", "60"))
DIFF_CHARS = int(os.environ.get("HARNESS_DIFF_CHARS", "20000"))  # how much of the branch diff a report step is shown in one go
# A diff longer than that is read in parts of that size, up to this many (0: it is cut off instead, as it used to be).
DIFF_PARTS = int(os.environ.get("HARNESS_DIFF_PARTS", "8"))
PART_NOTES_CHARS = 3000  # how much of its notes on one part a step keeps for the parts after it
# When the conversation on a ticket is longer than this, its older part is replaced by a summary (0: never).
HISTORY_CHARS = int(os.environ.get("HARNESS_HISTORY_CHARS", "30000"))
DEFAULT_HISTORY_CHARS = 30000  # the measure for a summary the human asked for while summarising is switched off
MAX_DIGEST_CHARS = 20000  # the longest summary BotTheBuilder keeps
KEPT_AUTHORS = ("human", "github")  # what they wrote is handed on word for word, also from the summarised stretch
KEPT_CHARS = 2000  # ... up to this much of each comment
INDEX_CHARS = 8000  # how much of an index of the changes a prompt carries
EMPTY_DIR = os.path.join(WORK_DIR, "empty")  # where a call that needs no code runs
MAX_OUTPUT_CHARS = int(os.environ.get("HARNESS_MAX_OUTPUT_CHARS", "600000"))  # a step that prints more than this is stopped; 0 = no limit
SERVER_SAMPLING = os.environ.get("HARNESS_SERVER_SAMPLING") == "1"  # leave temperature to the model server
# The step this container is to do, where the ticket is on several at once (steps that run side by side); empty: the
# first step of the ticket's stage that has not reported yet.
STEP = os.environ.get("HARNESS_STEP", "")
TICKET = os.environ.get("HARNESS_TICKET", "")  # the ticket this container was started for; empty = take the next one
# Set instead of HARNESS_TICKET when this container is not to work on a ticket but to write tickets: the plan
# (a goal the human wants broken down) whose proposal it is to hand in.
PLAN = os.environ.get("HARNESS_PLAN", "")
MAX_PLAN_TICKETS = 12
# The coding tool a model step is done with, unless the step names its own:
# "aider" (the model proposes changes, Aider applies them), "claude" (Claude
# Code, which reads files and runs commands on its own until it is done) or
# "custom" (the command in HARNESS_AGENT_CMD, for any other agent).
TOOL = os.environ.get("HARNESS_TOOL", "aider")
TOOL_NAMES = {"aider": "Aider", "claude": "Claude Code", "custom": "The agent command"}
CLAUDE_CMD = shlex.split(os.environ.get("HARNESS_CLAUDE_CMD", "claude"))
AGENT_CMD = shlex.split(os.environ.get("HARNESS_AGENT_CMD", ""))
# What Aider needs in front of a model name of the local LLM server (set by BotTheBuilder when one is in use).
MODEL_PREFIX = os.environ.get("HARNESS_MODEL_PREFIX", "")

CLONE = os.path.join(WORK_DIR, "repo")
CHAT_HISTORY = os.path.join(WORK_DIR, "aider.chat.history.md")
ANSWER_FILE = os.path.join(WORK_DIR, "answer.md")  # where a custom agent command may write its answer
MODEL_SETTINGS = os.path.join(WORK_DIR, "aider.model.settings.yml")
MODEL_METADATA = os.path.join(WORK_DIR, "aider.model.metadata.json")
# Images the human attached to the ticket. They are stored next to the working
# copy, not in it, so that no step can commit them.
ATTACHMENTS_DIR = os.path.join(WORK_DIR, "attachments")
IMAGES = os.environ.get("HARNESS_IMAGES") == "1"  # give attached images to the model
VISION = os.environ.get("HARNESS_VISION") == "1"  # tell Aider the model accepts images; it cannot know that of a local model
# The image formats Aider passes on, by the type BotTheBuilder stores for an attachment.
IMAGE_SUFFIX = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}
# A model that is stuck prints the same few lines again and again. If, among
# the last LOOP_WINDOW substantial lines, no more than LOOP_DISTINCT are
# different from each other, the step is stopped.
LOOP_WINDOW = 200
LOOP_DISTINCT = 30
LOOP_MIN_LINE = 20
OUTPUT_TAIL_LINES = 40
# How long the output of a program is still read after the program itself has ended or was stopped. Something it
# started may hold the output open for much longer (a server left running in the background); that is not waited for.
PIPE_GRACE_SECONDS = 3
MAX_FOLLOW_UPS = 3  # how many follow-up tickets one step may suggest
MAX_LESSONS = 2  # how many lessons one step may propose
COMMAND_TAIL_LINES = 120  # how much of a test step's output is kept for the ticket
COMMAND_OUTPUT_CHARS = 6000
# What a test step's command gets in its environment. The agent token and the
# model provider's keys are not passed on to the project's own code.
COMMAND_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TERM", "TZ", "TMPDIR", "VIRTUAL_ENV")
# The download cache of the project, if BotTheBuilder mounted one: a folder that outlives this container, in which
# package managers keep what they have fetched. Each is told through its own variable where to keep it.
CACHE_DIR = os.environ.get("HARNESS_CACHE_DIR", "")  # set by the launcher when it mounted the cache; empty: there is none
CACHE_ENV = {
    "npm_config_cache": "npm",
    "YARN_CACHE_FOLDER": "yarn",
    "npm_config_store_dir": "pnpm",
    "PIP_CACHE_DIR": "pip",
    "UV_CACHE_DIR": "uv",
    "GOMODCACHE": "go",
    "CARGO_HOME": "cargo",
}
# A screenshot step: how long the app may take to answer after it was started, how long one page may take to
# load, and how many pages one step may take pictures of.
SHOT_WAIT_SECONDS = float(os.environ.get("HARNESS_SHOT_WAIT_SECONDS", "90"))
SHOT_PAGE_SECONDS = 30
MAX_SHOTS = 5
SHOTS_DIR = os.path.join(WORK_DIR, "screenshots")
# Instead of the browser that is built in (Playwright's Chromium, as the harness image has it): a command that is
# given an address and a file name and writes a PNG picture of the page there. A setting of the host only.
SHOT_CMD = shlex.split(os.environ.get("HARNESS_SCREENSHOT_CMD", ""))
CHECK_KINDS = ("test", "screenshot")  # steps without a model, which send the ticket back to a code step
# BotTheBuilder is restarted when it is updated ("docker compose up -d --build"), which takes it away for a
# minute or so in the middle of whatever step is running. A request it does not answer is therefore tried again
# for this long, with this pause between two tries, before the harness gives up.
BOARD_WAIT_SECONDS = float(os.environ.get("HARNESS_BOARD_WAIT_SECONDS", "300"))
BOARD_RETRY_SECONDS = float(os.environ.get("HARNESS_BOARD_RETRY_SECONDS", "5"))
DOC_SUFFIXES = (".md", ".mdx", ".rst", ".adoc")
DOC_NAMES = ("openapi.json", "openapi.yaml", "openapi.yml")


class ConfigError(Exception):
    """The harness cannot run at all (exit code 2)."""


class TicketFailed(Exception):
    """The current ticket could not be completed (exit code 1)."""


class Transient(TicketFailed):
    """The step failed, but for a reason that may pass: the model provider had trouble (exit code 3)."""


class Unreachable(Exception):
    """BotTheBuilder did not answer for as long as the harness waits for it (exit code 3).

    Not a TicketFailed: there is nobody to report the failure to. The exit
    code is the one for "it may pass", so that the supervisor tries this
    ticket's step again later instead of holding every harness container, as
    it does for a configuration problem.
    """


# What a coding tool prints when the model provider, not the task, is the problem: too many requests, an
# overloaded or failing service, a connection that did not come about. Seen in what a failed step printed last,
# it makes the failure one that may pass.
PROVIDER_TROUBLE = re.compile(
    r"RateLimitError|rate.?limit(ed)? (error|exceeded|reached)|\b429\b|overloaded|\b529\b"
    r"|ServiceUnavailableError|InternalServerError|APIConnectionError|APITimeoutError|APIError.*\b50[0234]\b"
    r"|\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)|Connection (refused|reset|timed out|error)"
    r"|temporarily unavailable|Request rejected \(429\)",
    re.IGNORECASE,
)


def failure(message, output=""):
    """The exception for a step that failed: one that may pass if `message` or what the tool printed speaks of provider trouble."""
    found = PROVIDER_TROUBLE.search(message) or PROVIDER_TROUBLE.search(output[-3000:])
    if found:
        return Transient('%s This looks like trouble at the model provider ("%s"), which may pass.' % (message, found.group(0)))
    return TicketFailed(message)


def log(message):
    print("[harness] " + message, flush=True)


# --- BotTheBuilder API -------------------------------------------------------------


BOARD = {"lost": False}  # set once BotTheBuilder was given up on, so that nothing after that waits for it all over again


def board_request(request, timeout=30):
    """Sends one request to BotTheBuilder. Returns (status, the body as bytes).

    No answer at all (the connection is refused or breaks off: the board is
    being restarted) and an answer that says the server itself has trouble
    (5xx) are waited out: the request is sent again after a pause, for up to
    BOARD_WAIT_SECONDS. Any other answer is the answer, also a 4xx: asking
    again would not change it. Raises Unreachable when the wait is over.
    """
    deadline = time.monotonic() + BOARD_WAIT_SECONDS
    waiting = False
    while True:
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                if waiting:
                    log("BotTheBuilder answers again")
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            if error.code < 500:
                return error.code, error.read()
            problem = "it answered HTTP %d" % error.code
        except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
            problem = str(getattr(error, "reason", "") or error)
        if BOARD["lost"] or time.monotonic() + BOARD_RETRY_SECONDS > deadline:
            BOARD["lost"] = True
            raise Unreachable("BotTheBuilder at %s could not be reached for %g seconds (%s)." % (BOTTHEBUILDER_URL, BOARD_WAIT_SECONDS, problem))
        if not waiting:
            log("BotTheBuilder at %s cannot be reached (%s); trying again for up to %g seconds" % (BOTTHEBUILDER_URL, problem, BOARD_WAIT_SECONDS))
            waiting = True
        time.sleep(BOARD_RETRY_SECONDS)


def api(method, path, body=None):
    """Calls the agent API. Returns (status, parsed JSON or None)."""
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(BOTTHEBUILDER_URL + "/api/agent" + path, data=data, method=method)
    request.add_header("Authorization", "Bearer " + AGENT_TOKEN)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    status, raw = board_request(request)
    return status, parse_json(raw)


def download(path):
    """Fetches a file from the agent API. Returns its bytes, or None if the server does not hand it out."""
    request = urllib.request.Request(BOTTHEBUILDER_URL + "/api/agent" + path)
    request.add_header("Authorization", "Bearer " + AGENT_TOKEN)
    status, raw = board_request(request, timeout=120)
    return raw if status == 200 else None


def fetch_attachments(item):
    """Gets the images attached to the ticket, for the model to look at.

    Returns (the image files as (path, name as attached); the names of the
    attachments the model is not shown: videos, which Aider cannot pass on,
    and every attachment if images are not to be given to this model).
    """
    images, unseen = [], []
    for entry in item.get("attachments") or []:
        suffix = IMAGE_SUFFIX.get(entry.get("mime"))
        if not IMAGES or not suffix:
            unseen.append(entry["name"])
            continue
        data = download("/items/%d/attachments/%d" % (item["id"], entry["id"]))
        if data is None:
            raise TicketFailed('The attached image "%s" could not be fetched from BotTheBuilder.' % entry["name"])
        os.makedirs(ATTACHMENTS_DIR, exist_ok=True)
        stem = re.sub(r"[^A-Za-z0-9._-]+", "-", os.path.splitext(entry["name"])[0]).strip("-.")[:60] or "image"
        path = os.path.join(ATTACHMENTS_DIR, "%d-%s%s" % (entry["id"], stem, suffix))
        with open(path, "wb") as handle:
            handle.write(data)
        # A picture the harness took itself in an earlier step is told from what the human attached.
        images.append((path, entry["name"] if entry.get("source") != "agent" else "screenshot of the running app, taken in step %d" % ((entry.get("step") or 0) + 1)))
    return images, unseen


def parse_json(raw):
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


def comment(item_id, text):
    status, _ = api("POST", "/items/%d/comment" % item_id, {"body": text[:8000], "agent": AGENT_NAME})
    if status != 201:
        log("could not comment on #%d (HTTP %s)" % (item_id, status))


# --- git ---------------------------------------------------------------------


def git(*args, cwd=CLONE, check=True):
    # What git prints is not always UTF-8: a diff shows the bytes of the files, whatever their encoding. A byte that
    # cannot be decoded is replaced, never an error: the text is for prompts and comments.
    result = subprocess.run(["git"] + list(args), cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if check and result.returncode != 0:
        raise TicketFailed("git %s failed:\n%s" % (" ".join(args), result.stdout.strip()))
    return result.stdout.strip()


def prepare_clone():
    """Clones the mounted repository into a private working copy."""
    global BASE_BRANCH
    # The mounted repository usually belongs to another user id.
    subprocess.run(["git", "config", "--global", "--add", "safe.directory", "*"], check=False)
    inside = subprocess.run(["git", "-C", REPO_DIR, "rev-parse", "--git-dir"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if inside.returncode != 0:
        raise ConfigError("%s is not a git repository (HARNESS_REPO must point at one): %s" % (REPO_DIR, inside.stdout.strip()))
    if not BASE_BRANCH:
        BASE_BRANCH = git("rev-parse", "--abbrev-ref", "HEAD", cwd=REPO_DIR, check=False)
        if BASE_BRANCH in ("", "HEAD"):
            raise ConfigError("The repository is not on a branch. Check out a branch or set HARNESS_BASE_BRANCH.")
        if BASE_BRANCH.startswith("botthebuilder/"):
            # The human has a ticket's branch checked out, to try the work. That is never the branch tickets start
            # from and are merged into (the same rule as FIND_BASE in launcher.js).
            found = [name for name in ("main", "master") if git("rev-parse", "--verify", "--quiet", "refs/heads/" + name, cwd=REPO_DIR, check=False)]
            if not found:
                raise ConfigError(
                    "The repository has a ticket's branch checked out (%s), and has neither a branch main nor a branch master to take as the base branch instead. "
                    "Set the base branch in Settings." % BASE_BRANCH
                )
            BASE_BRANCH = found[0]

    shutil.rmtree(WORK_DIR, ignore_errors=True)
    os.makedirs(WORK_DIR)
    cloned = subprocess.run(["git", "clone", "--quiet", REPO_DIR, CLONE], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if cloned.returncode != 0:
        raise ConfigError("Could not clone %s: %s" % (REPO_DIR, cloned.stdout.strip()))
    if git("rev-parse", "--verify", "--quiet", "origin/" + BASE_BRANCH, check=False) == "":
        raise ConfigError('Base branch "%s" does not exist in the repository.' % BASE_BRANCH)

    name = git("config", "user.name", cwd=REPO_DIR, check=False) or "aider (BotTheBuilder)"
    email = git("config", "user.email", cwd=REPO_DIR, check=False) or "aider@botthebuilder.invalid"
    git("config", "user.name", name)
    git("config", "user.email", email)
    log("working copy ready, base branch: " + BASE_BRANCH)


def branch_name(item):
    """The name a ticket's branch is given when its work begins: the ticket's number and its title of that moment."""
    slug = re.sub(r"[^a-z0-9]+", "-", item["title"].lower()).strip("-")[:40].strip("-")
    return "botthebuilder/%d-%s" % (item["id"], slug) if slug else "botthebuilder/%d" % item["id"]


def ticket_branches(item_id):
    """The branches the mounted repository has for a ticket (after a fetch): botthebuilder/<id> and botthebuilder/<id>-..."""
    prefix = "refs/remotes/origin/"
    listed = git("for-each-ref", "--format=%(refname)", "%sbotthebuilder/%d" % (prefix, item_id), "%sbotthebuilder/%d-*" % (prefix, item_id))
    return [name[len(prefix):] for name in listed.splitlines() if name.startswith(prefix)]


def checkout_ticket_branch(item):
    """Continues the ticket's branch if an earlier step or round pushed one, else starts it from the base branch.

    Returns (the branch, whether it was there already). The branch is found by
    the ticket's number, not worked out from its title: the name holds the
    title the ticket had when the work began, and the human may have changed
    the title since. A name worked out anew would start a second branch from
    the base branch and leave the work so far behind on the first. Two
    branches for one ticket are not chosen between (the same rule as
    FIND_BRANCH in launcher.js).
    """
    git("fetch", "--quiet", "--prune", "origin")
    git("reset", "--quiet", "--hard")
    git("clean", "-fdq")
    found = ticket_branches(item["id"])
    if len(found) > 1:
        raise TicketFailed(
            "Ticket #%d has more than one branch in the repository (%s), so it is not clear which one holds its work. "
            "Delete the ones that do not (git branch -D <name>), then try again." % (item["id"], " ".join(found))
        )
    branch = found[0] if found else branch_name(item)
    git("checkout", "--quiet", "-B", branch, "origin/" + (branch if found else BASE_BRANCH))
    return branch, bool(found)


def push_branch(branch):
    """Hands the ticket's branch to the mounted repository.

    Other harness containers may be pushing their own tickets' branches into
    the same repository at this moment, and git then finds it locked for an
    instant. That passes, so the push is tried a few times.
    """
    for attempt in range(4):
        pushed = subprocess.run(["git", "push", "--quiet", "origin", branch], cwd=CLONE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        if pushed.returncode == 0:
            return
        if attempt < 3 and re.search(r"lock|another git process", pushed.stdout, flags=re.IGNORECASE):
            time.sleep(2 * (attempt + 1))
            continue
        raise TicketFailed("git push origin %s failed:\n%s" % (branch, pushed.stdout.strip()))


def merge_base(branch):
    """Brings the ticket's branch up to date with the base branch, which may have moved on since the ticket was started.

    Returns (how many commits the branch was behind, the files left with
    conflicts). With conflicts the merge is committed as it is, conflict
    markers included, so that resolving them is an ordinary edit for the model;
    nothing of this leaves the working copy unless the step succeeds.
    """
    behind = int(git("rev-list", "--count", "HEAD..origin/" + BASE_BRANCH) or 0)
    if behind == 0:
        return 0, []
    merged = subprocess.run(["git", "merge", "--no-edit", "origin/" + BASE_BRANCH], cwd=CLONE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if merged.returncode == 0:
        log("merged %s into %s (it was %d commit(s) ahead)" % (BASE_BRANCH, branch, behind))
        return behind, []
    conflicted = [path for path in git("diff", "--name-only", "--diff-filter=U").splitlines() if path]
    if not conflicted:
        raise TicketFailed("Merging %s into %s failed:\n%s" % (BASE_BRANCH, branch, merged.stdout.strip()[-2000:]))
    git("add", "-A")
    git("commit", "--quiet", "--no-verify", "-m", "Merge %s into %s (conflicts to resolve)" % (BASE_BRANCH, branch))
    log("merged %s into %s with conflicts in: %s" % (BASE_BRANCH, branch, ", ".join(conflicted)))
    return behind, conflicted


def unresolved_conflicts(paths):
    """Those of `paths` that still contain conflict markers."""
    left = []
    for path in paths:
        try:
            with open(os.path.join(CLONE, path), encoding="utf-8", errors="replace") as handle:
                if re.search(r"^(<<<<<<< |>>>>>>> )", handle.read(), flags=re.MULTILINE):
                    left.append(path)
        except OSError:
            pass  # deleted in the resolution
    return left


def is_doc(path):
    lower = path.lower()
    return lower.startswith("docs/") or lower.endswith(DOC_SUFFIXES) or os.path.basename(lower) in DOC_NAMES


# --- Aider -------------------------------------------------------------------


def full_diff():
    """The changes on the ticket's branch compared with the base branch, whole."""
    return git("diff", "origin/%s...HEAD" % BASE_BRANCH, check=False)


def split_file(text, limit, first=None):
    """Breaks the diff of one file that is too long for a part into pieces of at most `limit` characters.

    It is cut between hunks where that is enough, and inside a hunk
    otherwise. Every piece starts with the file's header lines, and a hunk
    that is continued gets a header of its own that says at which lines it
    goes on, so that each piece can be read, and indexed, by itself. `first`
    is the room for the first piece, where it goes into a part that already
    holds something. A single line longer than a piece is not cut.
    """
    head, *hunks = re.split(r"(?m)^(?=@@ )", text)
    pieces, current = [], head

    def room():
        return first if first and not pieces else limit

    for hunk in hunks:
        if len(current) + len(hunk) <= room():
            current += hunk
            continue
        if current != head and len(head) + len(hunk) <= limit:
            pieces.append(current)
            current = head + hunk
            continue
        # The hunk itself is too long: it is filled into pieces line by line.
        lines = hunk.splitlines(True)
        start = re.match(r"@@ -(\d+)(?:,\d+)? \+(\d+)", lines[0])
        old, new = (int(start.group(1)), int(start.group(2))) if start else (1, 1)
        opened = False  # whether the piece being filled holds a line of this hunk yet
        for number, line in enumerate(lines[1:]):
            if number == 0:
                if current != head and len(current) + len(lines[0]) + len(line) > room():
                    pieces.append(current)
                    current = head
                current += lines[0]
            elif opened and len(current) + len(line) > room():
                pieces.append(current)
                current = head + "@@ -%d +%d @@ (the same hunk, continued)\n" % (old, new)
            current += line
            opened = True
            old += 0 if line.startswith("+") else 1
            new += 0 if line.startswith("-") else 1
    if current != head or not pieces:
        pieces.append(current)
    return pieces


def split_diff(diff, limit):
    """Breaks a diff into parts of at most `limit` characters: at the borders between files where possible, inside a file where one is too long."""
    parts, current = [], ""
    for text in re.split(r"(?m)^(?=diff --git )", diff):
        if not text.strip():
            continue
        pieces = [text]
        if len(text) > limit:
            # A long file starts in what is left of the current part, if that is room worth having.
            left = limit - len(current)
            pieces = split_file(text, limit, left if current and left >= limit // 4 else None)
        for piece in pieces:
            if current and len(current) + len(piece) > limit:
                parts.append(current)
                current = ""
            current += piece
    if current:
        parts.append(current)
    return parts


# How a line of code names what it defines, in the languages a project is likely to be written in. The first group
# is the name. FUNCTIONS are things that are called, VARIABLES things that hold a value.
FUNCTIONS = [
    re.compile(r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)"),  # JavaScript, TypeScript
    re.compile(r"^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)"),
    re.compile(r"^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)"),  # a class, in most languages
    re.compile(r"^(?:async\s+)?def\s+([A-Za-z_]\w*)"),  # Python, Ruby
    re.compile(r"^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)"),  # Go
    re.compile(r"^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)"),  # Rust
    re.compile(r"^(?:(?:public|private|protected|static|async|override|final)\s+)*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::\s*[\w<>\[\], |]+)?\s*\{$"),  # a method
]
VARIABLES = [
    re.compile(r"^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?="),  # JavaScript, TypeScript
    re.compile(r"^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=(?!=)"),  # a constant, in most languages
]
MODULE_VARIABLE = re.compile(r"^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)")  # Python and the like: an assignment that is not indented
# Words that stand in front of a bracket without being the name of anything called.
NOT_CALLS = frozenset(
    "if for while switch catch return function typeof await new def class elif and or not in is with lambda super sizeof assert raise yield del throw "
    "else do try except finally import from export print case when unless until match fn func let const var async static public private protected".split()
)
INDEX_NAMES = 20  # how many names an index names of one kind before it says "and n more"


def index_part(text):
    """What one part of a diff holds: its files and lines, and the names it defines, removes, calls and mentions.

    Returns a dict: files (a list of dicts with path, added, removed, first,
    last, new, deleted, and the next four for that file alone), functions and
    variables (defined on added lines),
    gone (defined on removed lines), inside (the functions the changed lines
    lie in, as the hunk headers say), calls (called on added lines), names
    (every identifier on added lines, for finding what a part uses of
    another) and lines (for every definition: its file, line number and the
    line itself).
    """
    entry = {"files": [], "functions": set(), "variables": set(), "gone": set(), "inside": set(), "calls": set(), "names": set(), "chars": len(text), "lines": {}}
    current, line_no = None, 0

    def definitions(code, indented):
        for pattern in FUNCTIONS:
            found = pattern.match(code)
            if found and found.group(1) not in NOT_CALLS:
                return "functions", found.group(1)
        for pattern in VARIABLES + ([] if indented else [MODULE_VARIABLE]):
            found = pattern.match(code)
            if found and found.group(1) not in NOT_CALLS:
                return "variables", found.group(1)
        return None, None

    for line in text.splitlines():
        if line.startswith("diff --git "):
            current = {"path": line.rsplit(" b/", 1)[-1], "added": 0, "removed": 0, "first": None, "last": None, "new": False, "deleted": False}
            current.update(functions=set(), variables=set(), inside=set(), gone=set())  # what index_part finds, for this file alone
            entry["files"].append(current)
        elif current is None:
            continue
        elif line.startswith("@@"):
            hunk = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)", line)
            if hunk:
                line_no = int(hunk.group(1))
                kind, name = definitions(hunk.group(2).strip(), True)
                if kind == "functions":
                    entry["inside"].add(name)
                    current["inside"].add(name)
        elif line.startswith(("+++ ", "--- ", "index ", "similarity ", "rename ", "old mode", "new mode", "Binary files")):
            continue
        elif line.startswith("new file mode"):
            current["new"] = True
        elif line.startswith("deleted file mode"):
            current["deleted"] = True
        elif line.startswith("+"):
            code = line[1:]
            current["added"] += 1
            current["first"] = line_no if current["first"] is None else min(current["first"], line_no)
            current["last"] = line_no if current["last"] is None else max(current["last"], line_no)
            kind, name = definitions(code.strip(), code[:1] in (" ", "\t"))
            if kind:
                entry[kind].add(name)
                current[kind].add(name)
                entry["lines"].setdefault(name, (current["path"], line_no, code.strip()[:140]))
            line_no += 1
            entry["names"].update(re.findall(r"[A-Za-z_$][\w$]+", code))
            entry["calls"].update(called for called in re.findall(r"([A-Za-z_$][\w$]+)\s*\(", code) if called not in NOT_CALLS and called != name)
        elif line.startswith("-"):
            current["removed"] += 1
            kind, name = definitions(line[1:].strip(), line[1:2] in (" ", "\t"))
            if kind:
                entry["gone"].add(name)
                current["gone"].add(name)
        else:
            line_no += 1
    return entry


def diff_index(parts):
    """An index of a diff that was broken into parts: for every part what it holds, and how the parts hang together.

    To what index_part finds, this adds for every part: uses (names it
    mentions that another part defines, with that part's number), outside
    (functions it calls that no part defines: code this ticket does not
    change), removes (definitions it takes away that no part puts back) and
    elsewhere (for every name in uses: the part, file, line number and line
    of its definition).
    """
    entries = [index_part(text) for text in parts]
    defined = {}
    for number, entry in enumerate(entries, 1):
        for name in sorted(entry["functions"] | entry["variables"]):
            defined.setdefault(name, number)
    functions = set().union(*[entry["functions"] for entry in entries]) if entries else set()
    for number, entry in enumerate(entries, 1):
        own = entry["functions"] | entry["variables"]
        entry["uses"] = {name: defined[name] for name in entry["names"] if name in defined and name not in own and defined[name] != number}
        entry["elsewhere"] = {name: (part,) + entries[part - 1]["lines"][name] for name, part in entry["uses"].items() if name in entries[part - 1]["lines"]}
        entry["outside"] = entry["calls"] - set(defined)
        entry["removes"] = entry["gone"] - set(defined)
        entry["inside"] -= own
        for item in entry["files"]:
            item["inside"] -= own
            item["removes"] = item["gone"] - set(defined)
    for entry in entries:
        entry["all_functions"] = functions
    return entries


def file_index(diff):
    """The index of a diff file by file, for a reader who is not given it in parts."""
    return diff_index([text for text in re.split(r"(?m)^(?=diff --git )", diff) if text.strip()])


def render_index(entries, current=None, numbered=True, unread=0):
    """The index as text for a prompt. `current` marks the part the reader has in front of them; the last `unread` parts are marked as not read."""

    def listed(names, mark=lambda name: name):
        names = sorted(names)
        shown = ", ".join(mark(name) for name in names[:INDEX_NAMES])
        return shown + (" and %d more" % (len(names) - INDEX_NAMES) if len(names) > INDEX_NAMES else "")

    lines = []
    for number, entry in enumerate(entries, 1):
        call = lambda name, known=entry["all_functions"]: name + "()" if name in known else name  # noqa: E731
        if numbered:
            mark = "   <- the part in front of you" if number == current else "   (not read: beyond the limit of %d parts)" % DIFF_PARTS if number > len(entries) - unread else ""
            lines.append("Part %d of %d (%d characters)%s" % (number, len(entries), entry["chars"], mark))
        for item in entry["files"]:
            where = "new file" if item["new"] else "deleted" if item["deleted"] else ("lines %d-%d" % (item["first"], item["last"]) if item["first"] else "lines removed")
            lines.append("  %s (%s, +%d -%d)" % (item["path"], where, item["added"], item["removed"]))
            if item["functions"] or item["variables"]:
                lines.append("    defines: " + listed(item["functions"] | item["variables"], lambda name, f=item: name + "()" if name in f["functions"] else name))
            if item["inside"]:
                lines.append("    changes inside: " + listed(item["inside"], lambda name: name + "()"))
            if item["removes"]:
                lines.append("    removes: " + listed(item["removes"]))
        if entry["uses"] and numbered:
            lines.append("    uses from other parts: " + listed(entry["uses"], lambda name, e=entry, c=call: "%s [part %d]" % (c(name), e["uses"][name])))
        if entry["outside"]:
            lines.append("    calls, not changed by this ticket: " + listed(entry["outside"], lambda name: name + "()"))
    text = "\n".join(lines)
    return text if len(text) <= INDEX_CHARS else text[:INDEX_CHARS].rsplit("\n", 1)[0] + "\n[... the index goes on; it was cut off after %d characters ...]" % INDEX_CHARS


def branch_changes():
    """The changes made for the ticket so far, as a step is to be told of them.

    Returns a dict: diff (all of it), parts (the texts it is read in when it
    is too long to be shown at once; empty when it is not, or when reading in
    parts is switched off), entries (the index of all parts) and unread (how
    many parts lie beyond the limit and are indexed but not read).
    """
    diff = full_diff()
    changes = {"diff": diff, "parts": [], "entries": [], "unread": 0}
    if len(diff) > DIFF_CHARS and DIFF_PARTS > 0:
        parts = split_diff(diff, DIFF_CHARS)
        changes["entries"] = diff_index(parts)
        changes["unread"] = max(0, len(parts) - DIFF_PARTS)
        changes["parts"] = parts[:DIFF_PARTS]
    return changes


def unread_files(changes):
    """The files of the parts that were indexed but not read."""
    entries = changes["entries"][len(changes["parts"]):]
    return sorted({item["path"] for entry in entries for item in entry["files"]})


def changes_section(changes, analyse, agentic, reading=0, notes=()):
    """The lines of a prompt that tell a step what was changed for its ticket so far.

    A report step is shown the diff. One that is too long is given to an
    agent as an index with the command to read it, and to Aider part by part:
    `reading` is the number of the part the prompt is for (0: the prompt
    after the last part), `notes` what the model noted on the parts before.
    A code step works in the files themselves and is given the index only.
    """
    diff, parts, entries = changes["diff"], changes["parts"], changes["entries"]
    names = "Names followed by () are functions or classes, the others variables."
    if not analyse:
        if not diff.strip():
            return []
        return [
            "",
            "# What has been changed for this ticket so far",
            "Earlier steps changed these files on the ticket's branch (%d characters of diff against `%s`). The working" % (len(diff), BASE_BRANCH),
            "copy is in that state: build on it and do not start over. This is what the changes define and call.",
            names,
            "",
            render_index(file_index(diff), numbered=False),
        ]
    if not parts:
        if len(diff) > DIFF_CHARS:
            diff = diff[:DIFF_CHARS] + "\n[... diff cut off after %d characters ...]" % DIFF_CHARS
        return ["", "# Changes made for this ticket so far (diff against the base branch)", diff or "(no code has been changed for this ticket yet)"]
    if agentic:
        return [
            "",
            "# Changes made for this ticket so far",
            "The diff against the base branch is %d characters long, too long to show here. Read it yourself, a file at" % len(diff),
            "a time: `git diff origin/%s...HEAD -- <file>` (without a file name it prints all of it). This index says" % BASE_BRANCH,
            "what it holds, so that you can read it in an order that makes sense and leave nothing out.",
            names,
            "",
            render_index(file_index(diff), numbered=False),
        ]
    total = len(entries)
    left_out = unread_files(changes)
    lines = ["", "# Changes made for this ticket so far" + (": part %d of %d" % (reading, total) if reading else " (read in %d parts)" % len(parts))]
    if reading:
        lines += [
            "The diff against the base branch is %d characters long, too long to read at once. It was broken into" % len(diff),
            "%d parts. You are given them one after the other and write notes on each; after the last one you write" % total,
            "the result of this step from your notes. This index says what every part holds.",
        ]
    else:
        lines += [
            "The diff against the base branch is %d characters long, too long to read at once. You were given it in" % len(diff),
            "parts and wrote notes on each. The notes are what you have of the diff now: base the result of this step",
            "on them. This index says what every part holds.",
        ]
    lines += [names, "", render_index(entries, current=reading or None, unread=changes["unread"])]
    if left_out:
        lines += [
            "",
            "The parts marked as not read are not given to you. Say in the result of this step that it does not cover",
            "the changes in: %s." % ", ".join(left_out),
        ]
    elsewhere = entries[reading - 1]["elsewhere"] if reading else {}
    if elsewhere:
        lines += ["", "## Defined in other parts and used in this one"]
        for name in sorted(elsewhere)[:INDEX_NAMES]:
            part, path, line_no, code = elsewhere[name]
            lines += ["- `%s`  (%s line %d, part %d)" % (code, path, line_no, part)]
    if notes:
        lines += ["", "## Your notes on the parts before this one" if reading else "## Your notes on the parts"]
        for number, text in enumerate(notes, 1):
            lines += ["", "### Part %d" % number, text]
    if reading:
        lines += ["", "## Part %d of %d" % (reading, total), parts[reading - 1]]
    return lines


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
    return body if len(body) <= KEPT_CHARS else body[:KEPT_CHARS] + "\n[... cut off after %d characters; the summary above covers the rest ...]" % KEPT_CHARS


def conversation_size(item):
    digest, covered, fresh = conversation(item)
    said = sum(len(kept(entry)) + 60 for entry in covered if entry["author"] in KEPT_AUTHORS)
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
    if not wanted and (HISTORY_CHARS <= 0 or size <= HISTORY_CHARS):
        return
    measure = HISTORY_CHARS if HISTORY_CHARS > 0 else DEFAULT_HISTORY_CHARS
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
    why = "the human asked for a summary" if wanted and (HISTORY_CHARS <= 0 or size <= HISTORY_CHARS) else "the conversation on this ticket is %d characters long (the limit is %d)" % (size, HISTORY_CHARS)
    log("%s: summarising %d comment(s)%s; the newest %d stay as they are" % (why, len(old), " together with the summary there was" if digest else "", len(keep)))
    room = min(MAX_DIGEST_CHARS, max(1500, measure // 4))
    summary = digest["body"] if digest else ""
    before = len(summary) + sum(comment_size(entry) for entry in old)
    for batch in summary_batches(old, measure):
        code, _, stopped, answer = ask_model(tool, summary_prompt(item, summary, batch, room), model, bare=True)
        answer = "\n".join(line for line in (answer or "").splitlines() if not line.startswith("STEP RESULT:")).strip()
        if stopped or code != 0 or not answer:
            reason = stopped or ("%s exited with code %s" % (TOOL_NAMES[tool], code) if code != 0 else "the model wrote nothing")
            log("the summary could not be written (%s); this step is given the conversation as it is" % reason)
            return
        summary = answer[:MAX_DIGEST_CHARS]
    if len(summary) >= before:
        log("the summary came out no shorter than what it summarises (%d characters for %d); it is not used" % (len(summary), before))
        return
    upto = old[-1]["id"]
    status, body = api("POST", "/items/%d/digest" % item["id"], {"summary": summary, "upto": upto, "agent": AGENT_NAME})
    if status != 200:
        log("the summary could not be stored with the ticket (HTTP %s: %s); it is used for this step only" % (status, (body or {}).get("error")))
    item["digest"] = {"body": summary, "upto": upto}
    log("the summary takes %d characters in place of %d; the conversation is now %d characters in a prompt" % (len(summary), before, conversation_size(item)))


def stages_of(steps):
    """The stages of a pipeline, in order: for each the indexes of its steps. A step marked "parallel" runs side by side with the one before it. The same rules as public/pipeline.js."""
    stages = []
    for index, step in enumerate(steps):
        if index > 0 and step.get("parallel") is True:
            stages[-1].append(index)
        else:
            stages.append([index])
    return stages


def stage_of(steps, index):
    """The number of the stage that holds step `index`, or -1."""
    for number, stage in enumerate(stages_of(steps)):
        if index in stage:
            return number
    return -1


def automatic_back(steps, number):
    """The stage a ticket returns to when stage `number` is not satisfied and the pipeline does not say where, or -1 (automaticBack in public/pipeline.js)."""
    stages = stages_of(steps)
    kinds = lambda stage: [steps[index]["kind"] for index in stage]  # noqa: E731
    checks = any(kind in CHECK_KINDS for kind in kinds(stages[number]))

    def earlier(wanted):
        for i in range(number - 1, -1, -1):
            if any(wanted(kind) for kind in kinds(stages[i])):
                return i
        return -1

    if checks or len(stages[number]) > 1:
        code = earlier(lambda kind: kind == "code")
        if code >= 0 or checks:
            return code
    return earlier(lambda kind: kind not in CHECK_KINDS)


def stage_exits(steps, number):
    """Where a ticket goes from stage `number`: (the stage it moves on to when satisfied, or "end"; the stage it goes to when not satisfied, or -1)."""
    stages = stages_of(steps)
    head = steps[stages[number][0]]
    done, back = head.get("on_done"), head.get("on_send_back")
    chosen_done = "end" if done == "end" else stage_of(steps, done) if isinstance(done, int) and not isinstance(done, bool) else -1
    chosen_back = stage_of(steps, back) if isinstance(back, int) and not isinstance(back, bool) else -1
    if chosen_done != "end" and chosen_done <= number:
        chosen_done = number + 1 if number + 1 < len(stages) else "end"
    if chosen_back < 0 or chosen_back == number:
        chosen_back = automatic_back(steps, number)
    return chosen_done, chosen_back


def send_back_target(steps, index):
    """The step (the first of its stage) a ticket goes to when step `index` is not satisfied, or -1. The same rule as sendBackTarget in public/pipeline.js."""
    number = stage_of(steps, index)
    if number < 0:
        return -1
    back = stage_exits(steps, number)[1]
    return -1 if back < 0 else stages_of(steps)[back][0]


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
        context = [name for name in READ_FILES if os.path.isfile(os.path.join(CLONE, name))]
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
            said = [entry for entry in covered if entry["author"] in KEPT_AUTHORS]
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
        lines += [
            "",
            "# Merge conflicts to resolve first",
            "The base branch `%s` has changed since this ticket was started. It has been merged into the ticket's" % BASE_BRANCH,
            "branch, and these files have conflicts:",
        ]
        lines += ["- " + path for path in conflicts]
        lines += [
            "They %scontain conflict markers (<<<<<<<, =======, >>>>>>>). Before anything else," % ("" if agentic else "are in the chat and "),
            "resolve every conflict: keep what both sides intended (this ticket's change and the change from `%s`)" % BASE_BRANCH,
            "and remove all the markers. Then do the task of this step.",
        ]
    if reading:
        total = len((changes or {}).get("entries") or [])
        lines += [
            "",
            "# What to write now",
            "Not the result of this step: that comes after the last part. Write your notes on part %d." % reading,
            "- The notes are all you will have of this part when you write the result, so name files, line numbers,",
            "  functions and variables exactly. At most %d words." % max(100, min(PART_NOTES_CHARS, DIFF_CHARS // max(1, total)) // 6),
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
        "  refactoring), do not do it. Propose it instead, each on a line of its own, at most %d, in exactly this form:" % MAX_FOLLOW_UPS,
        "  FOLLOW-UP: <short title> | <one or two sentences on what and why>",
        "  The human decides whether it becomes a ticket. Most steps have nothing to propose; then write no such line.",
        "- If work on this ticket was rejected or sent back, and what had to be corrected is a rule that will hold for",
        "  later tickets of this project too (a convention, a mistake not to repeat), state the rule on a line of its",
        "  own, at most %d, in exactly this form:" % MAX_LESSONS,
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


def aider_command(prompt_file, kind, files=(), images=(), step_model="", bare=False):
    """The command line for Aider. `bare`: for a question that needs no code (a summary), so without the repository, its map and its files."""
    command = AIDER_CMD + [
        "--message-file", prompt_file,
        "--yes-always",
        "--no-check-update",
        "--no-show-release-notes",
        "--no-show-model-warnings",
        "--no-analytics",
        "--no-pretty",
        "--stream",  # the log then shows the model writing, which matters with a slow local model
        "--no-fancy-input",
        # Unattended: never run shell commands or fetch URLs that appear in the conversation.
        "--no-suggest-shell-commands",
        "--no-detect-urls",
        "--disable-playwright",
        # Keep Aider's own files out of the repository.
        "--no-gitignore",
        "--chat-history-file", CHAT_HISTORY,
        "--input-history-file", os.path.join(WORK_DIR, "aider.input.history"),
    ]
    if kind == "analyse":
        command += ["--chat-mode", "ask"]  # answer in words; edit nothing
    if step_model:
        command += ["--model", step_model]  # this step's own model, instead of the one from the settings
    model = step_model or os.environ.get("AIDER_MODEL", "")
    if SERVER_SAMPLING and model:
        # Aider sends temperature 0 unless told otherwise. A local model server
        # has its own sampling settings for its model; let those apply.
        with open(MODEL_SETTINGS, "w", encoding="utf-8") as handle:
            handle.write("- name: %s\n  use_temperature: false\n" % json.dumps(model))
        command += ["--model-settings-file", MODEL_SETTINGS]
    if bare:
        command += ["--no-git", "--map-tokens", "0"]
    for name in () if bare else READ_FILES:
        if os.path.isfile(os.path.join(CLONE, name)):
            command += ["--read", name]
    # Attached images are given read-only: Aider sends them to a model that accepts images.
    for path, _ in images:
        command += ["--read", path]
    if images and VISION and model:
        with open(MODEL_METADATA, "w", encoding="utf-8") as handle:
            json.dump({model: {"supports_vision": True}}, handle)
        command += ["--model-metadata-file", MODEL_METADATA]
    # Files named here are added to the chat for editing (used for files with merge conflicts).
    return command + AIDER_ARGS + ["--file=" + path for path in files]


# When the step this container does has to be over. One deadline for everything the step runs: a step can call its
# coding tool many times (a summary of the conversation first, a long diff part by part, then the step itself),
# and with a time limit for each call it could take many times the limit the human set.
DEADLINE = {"at": None}


def start_clock():
    """Starts the time limit of the step (HARNESS_TIMEOUT_MINUTES) now."""
    DEADLINE["at"] = time.monotonic() + TIMEOUT_MINUTES * 60


def time_left():
    """How many seconds the step has left before its time limit."""
    if DEADLINE["at"] is None:
        start_clock()
    return DEADLINE["at"] - time.monotonic()


def kill_group(process):
    """Kills a program that was started in a process group of its own, and everything it started that is still in that group."""
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        pass  # nothing of it is left


def feed(pipe, text):
    """Writes `text` to the standard input of a program and closes it. Meant for a thread of its own: a program that does not read must not hold the harness up."""
    data = text.encode("utf-8", errors="replace")
    try:
        while data:
            data = data[os.write(pipe.fileno(), data):]
        pipe.close()
    except (OSError, ValueError):
        pass  # the program ended without reading all of it


def read_output(process, take):
    """Hands what a program prints to `take`, line by line, until the program has ended.

    The pipe is read directly and never waited on for longer than a moment,
    instead of line by line through a file object. A program can end, or be
    killed, while something it started still holds its output open: a server
    left running in the background, a process that moved to a session of its
    own and so escaped the kill of the group. A plain read would wait for
    that to close the pipe, possibly for ever. Here, once the program itself
    is gone, reading goes on for PIPE_GRACE_SECONDS (enough for what it had
    printed) and then stops. Line ends are treated as in text mode.
    """
    fd = process.stdout.fileno()
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    pending, gone_at = "", None
    while True:
        ready, _, _ = select.select([fd], [], [], 0.5)
        if ready:
            chunk = os.read(fd, 65536)
            if not chunk:
                break  # everything that could write to the pipe has closed it
            text = pending + decoder.decode(chunk)
            held = "\r" if text.endswith("\r") else ""  # may be the first half of a line end that is still coming
            lines = text[: len(text) - len(held)].replace("\r\n", "\n").replace("\r", "\n").split("\n")
            pending = lines.pop() + held
            for line in lines:
                take(line + "\n")
        if process.poll() is not None:
            gone_at = gone_at or time.monotonic()
            if time.monotonic() - gone_at > PIPE_GRACE_SECONDS:
                log("the program has ended, but something it started keeps its output open; that is not waited for")
                break
    if pending.strip("\r"):
        take(pending.rstrip("\r"))
    process.wait()
    process.stdout.close()


def run_process(command, name, stdin_text=None, show=None, env=None, cwd=None):
    """Runs a coding tool in the working copy (or in `cwd`) and passes what it prints on to the log.

    Returns (exit code or None if it was stopped, last lines of what was
    logged, reason it was stopped or None). It is stopped when the step's time
    limit is over (time_left: one limit for all the calls of a step), when it
    keeps printing the same lines, or when it prints far too much. Stopping
    kills the tool's whole process group, so also what the tool started.
    `show`, if given, turns a line the tool printed into the text to log, or
    None to log nothing for it.
    """
    out_of_time = "The step did not finish within its time limit of %g minutes, and %s was stopped." % (TIMEOUT_MINUTES, name)
    left = time_left()
    if left <= 0:
        return None, "", out_of_time  # an earlier call of this step used the time up
    log("running: " + " ".join(shlex.quote(part) for part in command))
    try:
        # A session of its own makes the tool the head of a process group, which can be killed as a whole. No
        # buffering: the pipes are read and written directly (read_output, feed).
        process = subprocess.Popen(
            command, cwd=cwd or CLONE, env=env, stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0, start_new_session=True
        )
    except OSError as error:
        raise TicketFailed(
            "%s could not be started (%s). The program has to be installed in the harness image (HARNESS_IMAGE); see 'Coding tools' in docs/USER_GUIDE.md." % (name, error)
        )
    stopped = []  # why the tool was stopped, if it was

    def stop(reason):
        if not stopped:
            stopped.append(reason)
            kill_group(process)

    if stdin_text is not None:
        threading.Thread(target=feed, args=(process.stdin, stdin_text), daemon=True).start()
    timer = threading.Timer(left, stop, [out_of_time])
    timer.start()
    tail = []
    recent = collections.deque(maxlen=LOOP_WINDOW)
    printed = [0]

    def take(raw):
        line = raw if show is None else show(raw)
        if line is None:
            return
        if not line.endswith("\n"):
            line += "\n"
        print(line, end="", flush=True)
        tail.extend(line.rstrip().splitlines())
        del tail[:-OUTPUT_TAIL_LINES]
        printed[0] += len(line)
        text = line.strip()
        if len(text) >= LOOP_MIN_LINE:
            recent.append(text)
        if len(recent) == LOOP_WINDOW and len(set(recent)) <= LOOP_DISTINCT:
            stop("The model got stuck repeating the same lines over and over and was stopped.")
        elif MAX_OUTPUT_CHARS and printed[0] > MAX_OUTPUT_CHARS:
            stop("The model wrote more than %d characters without finishing and was stopped." % MAX_OUTPUT_CHARS)

    try:
        read_output(process, take)
    finally:
        timer.cancel()
        kill_group(process)  # nothing the tool started outlives its call
    return (None if stopped else process.returncode), "\n".join(tail).strip(), (stopped[0] if stopped else None)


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


def run_aider(prompt, kind, conflicts=(), images=(), model="", bare=False):
    """Runs Aider once. Returns (exit code or None, last output lines, reason it was stopped or None, the model's answer).

    A step can call it several times (a summary first, a long diff part by
    part). Each call is a conversation of its own: the chat history of the
    one before is removed, so that the answer read from it is this call's.
    """
    prompt_file = os.path.join(WORK_DIR, "prompt.md")
    with open(prompt_file, "w", encoding="utf-8") as handle:
        handle.write(prompt)
    if os.path.exists(CHAT_HISTORY):
        os.remove(CHAT_HISTORY)
    SESSION["cost_before"] = USAGE["cost_usd"] or 0.0
    if bare:
        os.makedirs(EMPTY_DIR, exist_ok=True)
    code, output, stopped = run_process(aider_command(prompt_file, kind, conflicts, images, model, bare), "Aider", show=note_aider_usage, cwd=EMPTY_DIR if bare else None)
    return code, output, stopped, written_answer()


class ClaudeStream:
    """Reads what Claude Code prints in its "stream-json" output format: one JSON object per line.

    Each line becomes readable text for the log: what the model wrote, and
    which tool it used. The last object, of type "result", carries the final
    answer, which is the result of the step, and what the run used (noted in USAGE).
    """

    def __init__(self):
        self.answer = ""
        self.error = None

    def show(self, raw):
        event = parse_json(raw.strip())
        if not isinstance(event, dict):
            return raw  # not JSON: a warning or an error message; show it as it is
        kind = event.get("type")
        if kind == "assistant":
            shown = []
            for block in (event.get("message") or {}).get("content") or []:
                if block.get("type") == "text" and block.get("text"):
                    shown.append(block["text"])
                elif block.get("type") == "tool_use":
                    shown.append("[%s] %s" % (block.get("name"), json.dumps(block.get("input"), ensure_ascii=False)[:300]))
            return "\n".join(shown) or None
        if kind == "result":
            self.answer = event.get("result") or ""
            if event.get("is_error"):
                # A run that failed carries no answer: it says what went wrong under "errors", and how under "subtype".
                self.error = "; ".join(str(entry) for entry in event.get("errors") or []) or self.answer or str(event.get("subtype") or "error")
            usage = event.get("usage") or {}
            USAGE["tokens_sent"] += sum(usage.get(name) or 0 for name in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
            USAGE["tokens_received"] += usage.get("output_tokens") or 0
            if isinstance(event.get("total_cost_usd"), (int, float)):
                USAGE["cost_usd"] = (USAGE["cost_usd"] or 0) + event["total_cost_usd"]
            return "[result: %s, %s turn(s)]" % (event.get("subtype") or "done", event.get("num_turns", "?"))
        return None  # system and tool-result events are not worth a log line


def claude_command(kind, model="", images=()):
    """Claude Code, unattended: the prompt comes on standard input, and only the tools named here may be used."""
    # A report step reads; a code step may also edit files and run commands. Nothing else (no web access, no sub-agents).
    tools = "Read,Glob,Grep" if kind == "analyse" else "Read,Glob,Grep,Edit,Write,Bash"
    command = CLAUDE_CMD + ["--print", "--output-format", "stream-json", "--verbose", "--allowedTools", tools]
    if kind != "analyse":
        command += ["--permission-mode", "acceptEdits"]
    # The model of the harness settings serves every tool. With a local LLM server, though, that setting names
    # a model of the server, which Claude Code cannot use: it then runs with its own default unless the step names one.
    model = model or ("" if MODEL_PREFIX else os.environ.get("AIDER_MODEL", ""))
    if model:
        command += ["--model", model]
    if images:
        command += ["--add-dir", ATTACHMENTS_DIR]  # the attached images lie outside the working copy
    return command


def run_claude(prompt, kind, images=(), model=""):
    """Runs Claude Code for one step. Returns like run_aider."""
    stream = ClaudeStream()
    env = dict(os.environ)
    # Its own files go next to the working copy and vanish with this container; no updates or telemetry from here.
    env.setdefault("CLAUDE_CONFIG_DIR", os.path.join(WORK_DIR, "claude-config"))
    env.setdefault("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
    code, output, stopped = run_process(claude_command(kind, model, images), "Claude Code", stdin_text=prompt, show=stream.show, env=env)
    if stream.error and not stopped:
        raise failure("Claude Code ended with an error: %s" % stream.error[:2000], output)
    return code, output, stopped, stream.answer.strip()


def run_custom(prompt, kind, model=""):
    """Runs the agent command set on the host (HARNESS_AGENT_CMD) for one step. Returns like run_aider.

    The command gets the prompt on standard input and in the file named by
    HARNESS_PROMPT_FILE, and is told the kind of step and the model. Its
    answer is what it writes to the file named by HARNESS_ANSWER_FILE or, if
    it writes none, everything it printed. If it writes a JSON object with
    tokens_sent, tokens_received and optionally cost_usd to the file named by
    HARNESS_USAGE_FILE, that is taken as what the run used.
    """
    if not AGENT_CMD:
        raise ConfigError('The coding tool "custom" needs the command to run: set HARNESS_AGENT_CMD in .env on this machine.')
    prompt_file = os.path.join(WORK_DIR, "prompt.md")
    with open(prompt_file, "w", encoding="utf-8") as handle:
        handle.write(prompt)
    if os.path.exists(ANSWER_FILE):
        os.remove(ANSWER_FILE)
    usage_file = os.path.join(WORK_DIR, "usage.json")
    env = dict(
        os.environ, HARNESS_STEP_KIND=kind, HARNESS_STEP_MODEL=model or os.environ.get("AIDER_MODEL", ""), HARNESS_PROMPT_FILE=prompt_file, HARNESS_ANSWER_FILE=ANSWER_FILE, HARNESS_USAGE_FILE=usage_file
    )
    printed = []

    def show(raw):
        printed.append(raw)
        return raw

    code, output, stopped = run_process(AGENT_CMD, "The agent command", stdin_text=prompt, show=show, env=env)
    try:
        with open(usage_file, encoding="utf-8") as handle:
            used = json.load(handle)
        USAGE["tokens_sent"] += max(0, int(used.get("tokens_sent") or 0))
        USAGE["tokens_received"] += max(0, int(used.get("tokens_received") or 0))
        if isinstance(used.get("cost_usd"), (int, float)) and used["cost_usd"] >= 0:
            USAGE["cost_usd"] = (USAGE["cost_usd"] or 0) + used["cost_usd"]
    except (OSError, ValueError, TypeError, AttributeError):
        pass  # the command reported no usage
    try:
        with open(ANSWER_FILE, encoding="utf-8", errors="replace") as handle:
            answer = handle.read()
    except OSError:
        answer = "".join(printed)[-60000:]
    return code, output, stopped, answer.strip()


def commit_changes(message):
    """Commits whatever a tool that does not commit by itself left changed in the working copy."""
    git("add", "-A")
    if subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=CLONE).returncode != 0:
        git("commit", "--quiet", "--no-verify", "-m", message)


def step_tool(step, item=None):
    """The coding tool for a step: the one the ticket names (a replay does), else the step's own, else the one from the harness settings."""
    tool = (item or {}).get("run_tool") or step.get("tool") or TOOL
    return tool if tool in TOOL_NAMES else "aider"


def ask_model(tool, prompt, model="", bare=False):
    """Has a coding tool answer a prompt without changing any file. Returns like run_aider."""
    if tool == "aider":
        return run_aider(prompt, "analyse", (), (), MODEL_PREFIX + model if model else "", bare)
    if tool == "claude":
        return run_claude(prompt, "analyse", (), model)
    return run_custom(prompt, "analyse", model)


def run_model_step(item, steps, index, may_send_back, may_ask, conflicts=(), images=(), unseen=(), general="", lessons=()):
    """Has the step's coding tool do one analyse or code step.

    Returns (exit code or None if it was stopped, last output lines, reason it
    was stopped or None, the answer the model wrote). Tools that do not commit
    their changes have them committed here.
    """
    step = steps[index]
    tool = step_tool(step, item)
    model = item.get("run_model") or step.get("model") or ""
    summarise_conversation(item, tool, model)
    changes = branch_changes()
    parts = changes["parts"] if step["kind"] == "analyse" and tool == "aider" else []
    notes = []
    if len(parts) > 1:
        # Too long a diff for one prompt: the model reads it part by part and takes notes, then answers from the notes.
        left_out = unread_files(changes)
        log(
            "the changes for this ticket are %d characters long: reading them in %d parts of at most %d%s"
            % (len(changes["diff"]), len(parts), DIFF_CHARS, " (%d more are not read: %s)" % (changes["unread"], ", ".join(left_out)) if left_out else "")
        )
        room = max(600, min(PART_NOTES_CHARS, DIFF_CHARS // len(changes["entries"])))
        for number in range(1, len(parts) + 1):
            log("reading part %d of %d" % (number, len(changes["entries"])))
            prompt = build_prompt(item, steps, index, False, False, (), (), unseen, general, tool, lessons, changes, number, notes)
            code, output, stopped, answer = ask_model(tool, prompt, model)
            if stopped or code != 0:
                return code, output, stopped, ""
            text = "\n".join(line for line in answer.splitlines() if not line.startswith("STEP RESULT:")).strip()
            notes.append(text[:room] if text else "(no notes were written on this part)")
        log("all parts read; writing the result of the step from the notes")
    prompt = build_prompt(item, steps, index, may_send_back, may_ask, conflicts, images, unseen, general, tool, lessons, changes, 0, notes)
    if tool == "aider":
        # A model of the local LLM server is addressed through the same provider as the server's default model.
        code, output, stopped, answer = run_aider(prompt, step["kind"], conflicts, images, MODEL_PREFIX + model if model else "")
        if notes and answer:
            left_out = unread_files(changes)
            note = "_The changes for this ticket (%d characters of diff) were read in %d parts.%s_" % (
                len(changes["diff"]),
                len(parts),
                " %d more part(s) were beyond the limit and were not read: %s." % (changes["unread"], ", ".join(left_out)) if left_out else "",
            )
            answer = "%s\n\n%s" % (note, answer)
        return code, output, stopped, answer
    if tool == "claude":
        result = run_claude(prompt, step["kind"], images, model)
    else:
        result = run_custom(prompt, step["kind"], model)
    if step["kind"] == "code" and result[0] == 0:
        commit_changes("%s (ticket #%d: %s)" % (step["name"], item["id"], item["title"]))
    return result


def use_cache():
    """Points the package managers at the project's download cache, if there is one that can be written to.

    The variables are set for this process, so that everything it starts
    inherits them: the coding tool and the commands it runs, and (through
    command_env) the commands of test and screenshot steps.
    """
    if not CACHE_DIR or not os.path.isdir(CACHE_DIR) or not os.access(CACHE_DIR, os.W_OK):
        if CACHE_DIR and os.path.isdir(CACHE_DIR):
            log("the download cache at %s cannot be written to by this user, so it is not used" % CACHE_DIR)
        return False
    for name, folder in CACHE_ENV.items():
        os.environ[name] = os.path.join(CACHE_DIR, folder)
    log("using the project's download cache at %s" % CACHE_DIR)
    return True


def command_env():
    """The environment for the commands of test and screenshot steps: a short list, without the token and the keys."""
    env = {name: os.environ[name] for name in COMMAND_ENV + tuple(CACHE_ENV) if name in os.environ}
    env["CI"] = "1"
    return env


def run_command(command):
    """Runs the command of a test step in the working copy.

    Returns (exit code, or None if it ran out of time and was stopped; the
    last lines it printed). The command runs in a process group of its own,
    which is killed as a whole when the time is up and when the command ends.
    """
    env = command_env()
    left = time_left()
    if left <= 0:
        return None, ""
    process = subprocess.Popen(["sh", "-c", command], cwd=CLONE, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0, start_new_session=True)
    stopped = []

    def stop():
        stopped.append(True)
        kill_group(process)  # the command and everything it started

    timer = threading.Timer(left, stop)
    timer.start()
    tail = collections.deque(maxlen=COMMAND_TAIL_LINES)

    def take(line):
        print(line, end="" if line.endswith("\n") else "\n", flush=True)
        tail.append(line.rstrip())

    try:
        read_output(process, take)
    finally:
        timer.cancel()
        kill_group(process)  # a server the command left running, say
    return (None if stopped else process.returncode), "\n".join(tail).strip()


def page_answers(url):
    """Whether something answers at `url`. Any HTTP answer counts, also an error page: the app is up."""
    try:
        with urllib.request.urlopen(url, timeout=3):
            return True
    except urllib.error.HTTPError:
        return True
    except (urllib.error.URLError, OSError, ValueError):
        return False


def take_pictures(urls):
    """Opens each address in a headless browser and saves a picture of the whole page.

    Returns [(file, address, problems)], where problems are the errors the
    page logged and what went wrong while loading it. Uses the command in
    HARNESS_SCREENSHOT_CMD if the host set one, else Playwright's Chromium.
    """
    shutil.rmtree(SHOTS_DIR, ignore_errors=True)
    os.makedirs(SHOTS_DIR)
    shots = []
    if SHOT_CMD:
        for number, url in enumerate(urls, 1):
            path = os.path.join(SHOTS_DIR, "%d.png" % number)
            limit = max(1, min(SHOT_PAGE_SECONDS * 4, time_left()))  # its own limit, within what the step has left
            try:
                process = subprocess.Popen(SHOT_CMD + [url, path], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
            except OSError as error:
                raise TicketFailed("The screenshot command (HARNESS_SCREENSHOT_CMD) could not be started: %s" % error)
            try:
                printed = process.communicate(timeout=limit)[0].decode("utf-8", errors="replace").strip()
            except subprocess.TimeoutExpired:
                raise TicketFailed("The screenshot command did not finish within %d seconds for %s and was stopped." % (limit, url))
            finally:
                kill_group(process)  # the command and whatever it started (a browser, say)
            if process.returncode != 0 or not os.path.isfile(path):
                raise TicketFailed("The screenshot command failed for %s (exit code %d):\n%s" % (url, process.returncode, printed[-1500:]))
            shots.append((path, url, [line for line in printed.splitlines() if line][:10]))
        return shots
    try:
        from playwright.sync_api import sync_playwright  # not part of Python: it comes with the Aider image
    except ImportError:
        raise TicketFailed(
            "A screenshot step needs a browser: Playwright with Chromium, as the default harness image has it. This harness image (HARNESS_IMAGE) has none; "
            "add it there, or set HARNESS_SCREENSHOT_CMD in .env to a command that takes pictures."
        )
    with sync_playwright() as playwright:
        # The container is the sandbox: it has no privileges for the browser to build one of its own with.
        browser = playwright.chromium.launch(args=["--no-sandbox"])
        try:
            for number, url in enumerate(urls, 1):
                problems = []
                page = browser.new_page(viewport={"width": 1280, "height": 800})
                page.on("console", lambda message, seen=problems: seen.append("console error: " + message.text) if message.type == "error" else None)
                page.on("pageerror", lambda error, seen=problems: seen.append("script error: " + str(error)))
                try:
                    page.goto(url, wait_until="networkidle", timeout=SHOT_PAGE_SECONDS * 1000)
                except Exception as error:  # a page that keeps loading is still worth a picture
                    problems.append("while loading: " + str(error).splitlines()[0])
                path = os.path.join(SHOTS_DIR, "%d.png" % number)
                page.screenshot(path=path, full_page=True)
                page.close()
                shots.append((path, url, problems[:10]))
        finally:
            browser.close()
    return shots


def run_screenshots(item, step, index):
    """Does a screenshot step: starts the app, takes a picture of each page and attaches the pictures to the ticket.

    Returns (whether the ticket has to go back to the code step, the text of
    the step's result). It goes back when the app does not come up; that is
    for the code to put right. A browser that is missing is a failure of the
    run instead.
    """
    urls = (step.get("url") or "").split()[:MAX_SHOTS]
    command = step.get("command") or ""
    output_path = os.path.join(WORK_DIR, "app-output.log")
    process = None
    if command:
        log("starting the app: " + command)
        process = subprocess.Popen(["sh", "-c", command], cwd=CLONE, env=command_env(), stdin=subprocess.DEVNULL, stdout=open(output_path, "w"), stderr=subprocess.STDOUT, start_new_session=True)

    def printed():
        try:
            with open(output_path, encoding="utf-8", errors="replace") as handle:
                return handle.read().strip()[-COMMAND_OUTPUT_CHARS:]
        except OSError:
            return ""

    try:
        deadline = time.time() + SHOT_WAIT_SECONDS
        while not page_answers(urls[0]):
            ended = process.poll() if process else None
            if ended in (126, 127):
                raise TicketFailed("The command `%s` could not be run (exit code %d). It runs inside the harness container, so the program it calls has to be installed in the harness image (HARNESS_IMAGE)." % (command, ended))
            if ended is not None or time.time() > deadline:
                why = "ended with exit code %d before" % ended if ended is not None else "was started, but after %g seconds" % SHOT_WAIT_SECONDS
                shown = printed()
                started = "The command `%s` %s" % (command, why) if command else "Nothing was started for this step, and after %g seconds" % SHOT_WAIT_SECONDS
                return True, "%s nothing answered at %s, so no screenshot could be taken.%s\n\nFix the code so that the app starts and serves that address." % (
                    started,
                    urls[0],
                    "\n\nWhat it printed:\n```\n%s\n```" % shown if shown else "",
                )
            time.sleep(1)
        shots = take_pictures(urls)
    finally:
        if process and process.poll() is None:
            kill_group(process)  # the app and everything it started
    lines = []
    for number, (path, url, problems) in enumerate(shots, 1):
        name = "step-%d-page-%d.png" % (index + 1, number)
        with open(path, "rb") as handle:
            data = handle.read()
        request = urllib.request.Request(
            "%s/api/agent/items/%d/screenshots?step=%d&name=%s%s" % (BOTTHEBUILDER_URL, item["id"], index, urllib.parse.quote(name), "&fresh=1" if number == 1 else ""), data=data, method="POST"
        )
        request.add_header("Authorization", "Bearer " + AGENT_TOKEN)
        request.add_header("Content-Type", "image/png")
        status, raw = board_request(request, timeout=120)
        if status >= 300:
            raise TicketFailed("The screenshot of %s could not be attached to the ticket (HTTP %s): %s" % (url, status, (parse_json(raw) or {}).get("error")))
        lines.append("- `%s`: %s" % (name, url))
        lines += ["  - " + problem[:300] for problem in problems]
    log("took %d screenshot(s)" % len(shots))
    started = "Started the app with `%s` and took" % command if command else "Took"
    return False, "%s %d screenshot%s, attached to the ticket:\n%s" % (started, len(shots), "" if len(shots) == 1 else "s", "\n".join(lines))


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
        with open(CHAT_HISTORY, encoding="utf-8", errors="replace") as handle:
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
    for proposal in proposals[:MAX_FOLLOW_UPS]:
        title, _, description = proposal.partition("|")
        title = title.strip(" *`\t")[:200]
        if not title:
            continue
        status, body = api("POST", "/items/%d/suggestions" % item_id, {"title": title, "description": description.strip()[:5000], "agent": AGENT_NAME})
        if status == 201:
            log("ticket #%d: suggested a follow-up ticket: %s" % (item_id, title))
        elif status == 200:
            log("ticket #%d: follow-up not stored, the project has it already: %s" % (item_id, title))
        else:
            log("ticket #%d: follow-up not accepted (HTTP %s): %s" % (item_id, status, (body or {}).get("error")))
            break


def propose_lessons(item_id, answer):
    """Posts the rules the model says it learned ("LESSON: ..." lines) as proposals for the human to keep or drop."""
    for text in re.findall(r"^\W*LESSON:[ \t]*(\S.*)$", answer, flags=re.MULTILINE | re.IGNORECASE)[:MAX_LESSONS]:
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


# --- One step ----------------------------------------------------------------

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


def report_step(item_id, label, index, result, send_back):
    """Tells BotTheBuilder what a step concluded and logs what follows from it. Returns like run_step."""
    report = {"step": index, "output": result[:60000], "result": "send_back" if send_back else "done", "agent": AGENT_NAME}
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
        branch, _ = checkout_ticket_branch(item)
        start = git("rev-parse", "HEAD")
        log("ticket #%d: %s, %s (branch %s)" % (item_id, item["title"], label, branch))

        if step["kind"] == "test":
            # No model here: a command decides. Passing moves the ticket on, failing sends it back to the code step.
            command = step.get("command") or ""
            log("running the command: " + command)
            code, output = run_command(command)
            if code is None:
                raise TicketFailed("The command `%s` did not finish within %g minutes and was stopped." % (command, TIMEOUT_MINUTES))
            if code in (126, 127):
                raise TicketFailed(
                    "The command `%s` could not be run (exit code %d). It runs inside the harness container, so the program it calls has to be installed in the harness image (HARNESS_IMAGE)."
                    % (command, code)
                )
            shown = "\n\nLast output:\n```\n%s\n```" % output[-COMMAND_OUTPUT_CHARS:] if output else ""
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
            # A step that changes code first brings the branch up to date with the base branch.
            behind, conflicts = merge_base(branch) if step["kind"] == "code" else (0, [])
            merged = git("rev-parse", "HEAD")
            images, unseen = fetch_attachments(item)
            tool_name = TOOL_NAMES[step_tool(step, item)]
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
                status, body = api("POST", "/items/%d/question" % item_id, {"question": answer[-8000:], "agent": AGENT_NAME, "step": index})
                if status == 409:
                    log("ticket #%d: the question of %s was not accepted: %s" % (item_id, label, (body or {}).get("error")))
                    return "gone"
                if status != 200:
                    raise TicketFailed("Posting the question of %s failed (HTTP %s): %s" % (label, status, (body or {}).get("error")))
                log("ticket #%d: %s asked the human a question; the ticket waits for the answer" % (item_id, label))
                return "asked"

        if step["kind"] not in CHECK_KINDS:
            suggest_follow_ups(item_id, answer)
            propose_lessons(item_id, answer)
        if step["kind"] in CHECK_KINDS:
            pass
        elif step["kind"] == "analyse":
            if not answer:
                raise failure("%s finished without writing an answer." % tool_name, output)
            result = answer
        else:
            left = unresolved_conflicts(conflicts)
            if left:
                raise TicketFailed(
                    "The base branch `%s` was merged into the ticket's branch, but %s left conflict markers in: %s. Nothing was pushed."
                    % (BASE_BRANCH, tool_name, ", ".join(left))
                )
            commits = git("log", "--format=- %s", "%s..HEAD" % merged)
            first_code_step = next(i for i, other in enumerate(steps) if other["kind"] == "code")
            result = "No changes were needed in this step."
            if not commits and index == first_code_step and not send_back and not behind:
                # The first code step has to leave work on the ticket's branch. What counts is what the branch holds
                # against the base branch, not what this run added: a run of this step that had pushed its commits
                # and then could not report them (the board was being restarted) is done again, and rightly finds
                # nothing more to do.
                held = int(git("rev-list", "--count", "origin/%s..HEAD" % BASE_BRANCH) or 0)
                if not held:
                    raise failure("%s finished without committing any change." % tool_name, output)
                result = "No changes were needed in this step. The ticket's branch `%s` already holds %d commit(s) that `%s` does not have." % (branch, held, BASE_BRANCH)
            if commits:
                changed = [path for path in git("diff", "--name-only", "%s..HEAD" % merged).splitlines() if path]
                result = "Committed to `%s`:\n%s\n\nFiles changed in this step:\n%s" % (branch, commits, "\n".join("- " + path for path in changed))
            if behind:
                note = "The base branch `%s` had moved on by %d commit(s) and was merged into `%s` first." % (BASE_BRANCH, behind, branch)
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
    base = "origin/" + BASE_BRANCH
    commits = git("log", "--format=- %s", "%s..HEAD" % base) if existing else ""
    changed = [path for path in git("diff", "--name-only", "%s...HEAD" % base).splitlines() if path] if existing else []
    docs = [path for path in changed if is_doc(path)]
    if commits:
        delivered = [
            "Branch: `%s` (pushed to your repository; based on `%s`)" % (branch, BASE_BRANCH),
            "",
            "Commits on the branch:",
            commits,
            "",
            "Files changed on the branch:",
            "\n".join("- " + path for path in changed) or "- (none)",
            "",
            "How to test: `git checkout %s`, then run the project's tests and check the acceptance criteria." % branch,
            "",
            "When you move this ticket to Done, the branch is merged into `%s`, so the files appear there" % BASE_BRANCH,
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
    if not docs:
        review["docs_skipped_reason"] = "No documentation file was changed on the ticket's branch (no docs/ path, Markdown or OpenAPI file)."
    status, body = api("POST", "/items/%d/review" % item_id, review)
    if status == 200:
        log("ticket #%d submitted for review" % item_id)
    elif status == 409:
        log("ticket #%d was not accepted for review: %s" % (item_id, (body or {}).get("error")))
    else:
        raise TicketFailed("Submitting ticket #%d for review failed (HTTP %s): %s" % (item_id, status, (body or {}).get("error")))


# --- Planning: a goal broken down into tickets -------------------------------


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
        "Then write the tickets: as few as do the job, and at most %d." % MAX_PLAN_TICKETS,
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
    status, plan = api("GET", "/plans/%s" % PLAN)
    if status != 200:
        raise ConfigError("Plan %s cannot be read (HTTP %s)." % (PLAN, status))
    if plan["status"] != "running":
        log("plan %s is not waiting to be written any more (it is %s)" % (PLAN, plan["status"]))
        return
    git("checkout", "--quiet", "--detach", "origin/" + BASE_BRANCH)
    tool = TOOL if TOOL in TOOL_NAMES else "aider"
    prompt = plan_prompt(plan, tool)
    start_clock()
    log("plan %s: writing tickets for the goal with %s" % (PLAN, TOOL_NAMES[tool]))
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
            result["error"] = "%s exited with code %d.\n\nLast output:\n%s" % (TOOL_NAMES[tool], code, output[-2000:])
        else:
            try:
                result["tickets"] = parse_tickets(answer)[:MAX_PLAN_TICKETS]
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
    status, body = api("POST", "/plans/%s/result" % PLAN, result)
    if status == 409:
        log("plan %s: the result was not taken: %s" % (PLAN, (body or {}).get("error")))
    elif status != 200:
        raise ConfigError("Handing in the result of plan %s failed (HTTP %s): %s" % (PLAN, status, (body or {}).get("error")))
    elif body.get("status") == "ready":
        log("plan %s: proposed %d ticket(s)" % (PLAN, len(body.get("tickets") or [])))
    else:
        log("plan %s failed: %s" % (PLAN, body.get("error")))


def take_ticket():
    """Returns the one ticket this container will work on, or None if there is nothing to do."""
    if TICKET:
        # BotTheBuilder started this container for one particular ticket, in that ticket's repository.
        status, item = api("GET", "/items/%s" % TICKET)
        if status != 200:
            raise ConfigError("Ticket #%s cannot be read (HTTP %s)." % (TICKET, status))
        if item["status"] == "In Progress" and item["claimed_by"] == AGENT_NAME and not item.get("question_at"):
            return item
        if item["status"] == "To Do":
            status, claimed = api("POST", "/items/%s/claim" % TICKET, {"agent": AGENT_NAME})
            if status == 200:
                return claimed
        log("ticket #%s is not waiting for this agent any more (it is %s%s)" % (TICKET, item["status"], ", waiting for the human's answer" if item.get("question_at") else ""))
        return None
    # The ticket an earlier container of this agent left In Progress comes first:
    # that is how the pipeline moves from one step to the next.
    _, in_progress = api("GET", "/items?status=In%20Progress")
    for item in in_progress or []:
        if item["claimed_by"] == AGENT_NAME and not item.get("question_at"):
            _, detail = api("GET", "/items/%d" % item["id"])
            return detail

    claimed = None
    for _ in range(3):
        status, item = api("GET", "/next")
        if status == 204:
            return None
        if status != 200:
            raise ConfigError("GET /api/agent/next answered HTTP %s" % status)
        status, claimed = api("POST", "/items/%d/claim" % item["id"], {"agent": AGENT_NAME})
        if status == 200:
            return claimed
        log("could not claim ticket #%d (HTTP %s), trying again" % (item["id"], status))
        time.sleep(2)
    raise ConfigError("Could not claim a ticket after three attempts: %s" % (claimed or {}).get("error"))


def main():
    if not AGENT_TOKEN:
        raise ConfigError("AGENT_TOKEN is not set.")
    status, _ = api("GET", "/pipeline")
    if status == 401:
        raise ConfigError("BotTheBuilder rejected the agent token.")
    if status != 200:
        raise ConfigError("BotTheBuilder did not return a pipeline (HTTP %s)." % status)
    prepare_clone()
    use_cache()
    if PLAN:
        make_plan()
        return

    item = take_ticket()
    if item is None:
        log("Nothing to do. Exiting." if TICKET else "To Do is empty. Exiting.")
        return
    # The steps for this ticket: its project may have a pipeline of its own.
    status, pipeline = api("GET", "/pipeline?project=" + urllib.parse.quote(item.get("project") or "", safe=""))
    steps = (pipeline or {}).get("steps") or []
    if status != 200 or not steps:
        raise ConfigError("BotTheBuilder did not return a pipeline (HTTP %s)." % status)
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
        if STEP:
            if not STEP.isdigit() or int(STEP) not in waiting:
                log("Step %s of ticket #%d is not waiting to be done (the ticket is at step %d). Nothing to do." % (STEP, item["id"], index + 1))
                return
            index = int(STEP)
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
