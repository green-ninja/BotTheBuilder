"""The coding tools a model step is done with: Aider, Claude Code, or the command of the host (HARNESS_AGENT_CMD).

Each is run once for a prompt and returns the model's answer.
"""

import json
import os

from . import config
from .answers import SESSION, USAGE, note_aider_usage, written_answer
from .base import ConfigError, failure
from .board import parse_json
from .process import run_process


def aider_command(prompt_file, kind, files=(), images=(), step_model="", bare=False):
    """The command line for Aider. `bare`: for a question that needs no code (a summary), so without the repository, its map and its files."""
    command = config.AIDER_CMD + [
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
        "--chat-history-file", config.CHAT_HISTORY,
        "--input-history-file", os.path.join(config.WORK_DIR, "aider.input.history"),
    ]
    if kind == "analyse":
        command += ["--chat-mode", "ask"]  # answer in words; edit nothing
    if step_model:
        command += ["--model", step_model]  # this step's own model, instead of the one from the settings
    model = step_model or os.environ.get("AIDER_MODEL", "")
    if config.SERVER_SAMPLING and model:
        # Aider sends temperature 0 unless told otherwise. A local model server
        # has its own sampling settings for its model; let those apply.
        with open(config.MODEL_SETTINGS, "w", encoding="utf-8") as handle:
            handle.write("- name: %s\n  use_temperature: false\n" % json.dumps(model))
        command += ["--model-settings-file", config.MODEL_SETTINGS]
    if bare:
        command += ["--no-git", "--map-tokens", "0"]
    for name in () if bare else config.READ_FILES:
        if os.path.isfile(os.path.join(config.CLONE, name)):
            command += ["--read", name]
    # Attached images are given read-only: Aider sends them to a model that accepts images.
    for path, _ in images:
        command += ["--read", path]
    if images and config.VISION and model:
        with open(config.MODEL_METADATA, "w", encoding="utf-8") as handle:
            json.dump({model: {"supports_vision": True}}, handle)
        command += ["--model-metadata-file", config.MODEL_METADATA]
    # Files named here are added to the chat for editing (used for files with merge conflicts).
    return command + config.AIDER_ARGS + ["--file=" + path for path in files]


def run_aider(prompt, kind, conflicts=(), images=(), model="", bare=False):
    """Runs Aider once. Returns (exit code or None, last output lines, reason it was stopped or None, the model's answer).

    A step can call it several times (a summary first, a long diff part by
    part). Each call is a conversation of its own: the chat history of the
    one before is removed, so that the answer read from it is this call's.
    """
    prompt_file = os.path.join(config.WORK_DIR, "prompt.md")
    with open(prompt_file, "w", encoding="utf-8") as handle:
        handle.write(prompt)
    if os.path.exists(config.CHAT_HISTORY):
        os.remove(config.CHAT_HISTORY)
    SESSION["cost_before"] = USAGE["cost_usd"] or 0.0
    if bare:
        os.makedirs(config.EMPTY_DIR, exist_ok=True)
    code, output, stopped = run_process(aider_command(prompt_file, kind, conflicts, images, model, bare), "Aider", show=note_aider_usage, cwd=config.EMPTY_DIR if bare else None)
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
    command = config.CLAUDE_CMD + ["--print", "--output-format", "stream-json", "--verbose", "--allowedTools", tools]
    if kind != "analyse":
        command += ["--permission-mode", "acceptEdits"]
    # The model of the harness settings serves every tool. With a local LLM server, though, that setting names
    # a model of the server, which Claude Code cannot use: it then runs with its own default unless the step names one.
    model = model or ("" if config.MODEL_PREFIX else os.environ.get("AIDER_MODEL", ""))
    if model:
        command += ["--model", model]
    if images:
        command += ["--add-dir", config.ATTACHMENTS_DIR]  # the attached images lie outside the working copy
    return command


def run_claude(prompt, kind, images=(), model=""):
    """Runs Claude Code for one step. Returns like run_aider."""
    stream = ClaudeStream()
    env = dict(os.environ)
    # Its own files go next to the working copy and vanish with this container; no updates or telemetry from here.
    env.setdefault("CLAUDE_CONFIG_DIR", os.path.join(config.WORK_DIR, "claude-config"))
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
    if not config.AGENT_CMD:
        raise ConfigError('The coding tool "custom" needs the command to run: set HARNESS_AGENT_CMD in .env on this machine.')
    prompt_file = os.path.join(config.WORK_DIR, "prompt.md")
    with open(prompt_file, "w", encoding="utf-8") as handle:
        handle.write(prompt)
    if os.path.exists(config.ANSWER_FILE):
        os.remove(config.ANSWER_FILE)
    usage_file = os.path.join(config.WORK_DIR, "usage.json")
    env = dict(
        os.environ, HARNESS_STEP_KIND=kind, HARNESS_STEP_MODEL=model or os.environ.get("AIDER_MODEL", ""), HARNESS_PROMPT_FILE=prompt_file, HARNESS_ANSWER_FILE=config.ANSWER_FILE, HARNESS_USAGE_FILE=usage_file
    )
    printed = []

    def show(raw):
        printed.append(raw)
        return raw

    code, output, stopped = run_process(config.AGENT_CMD, "The agent command", stdin_text=prompt, show=show, env=env)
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
        with open(config.ANSWER_FILE, encoding="utf-8", errors="replace") as handle:
            answer = handle.read()
    except OSError:
        answer = "".join(printed)[-60000:]
    return code, output, stopped, answer.strip()


def step_tool(step, item=None):
    """The coding tool for a step: the one the ticket names (a replay does), else the step's own, else the one from the harness settings."""
    tool = (item or {}).get("run_tool") or step.get("tool") or config.TOOL
    return tool if tool in config.TOOL_NAMES else "aider"


def ask_model(tool, prompt, model="", bare=False):
    """Has a coding tool answer a prompt without changing any file. Returns like run_aider."""
    if tool == "aider":
        return run_aider(prompt, "analyse", (), (), config.MODEL_PREFIX + model if model else "", bare)
    if tool == "claude":
        return run_claude(prompt, "analyse", (), model)
    return run_custom(prompt, "analyse", model)
