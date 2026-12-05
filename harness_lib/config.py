"""What the harness is told through its environment, and the limits and paths that go with it.

The other modules read these as `config.NAME`. One of them is set after the
start: BASE_BRANCH, by prepare_clone, when HARNESS_BASE_BRANCH names no branch.
So it must always be read through the module (`config.BASE_BRANCH`): a
`from .config import BASE_BRANCH` would keep the value it had at the start.
"""

import os
import shlex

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
