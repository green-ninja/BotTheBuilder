"""How a step is done, by its kind.

A model step with its coding tool (a long diff part by part), the command of
a test step, and the pictures of a screenshot step.
"""

import collections
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import config
from .base import TicketFailed, log
from .board import board_request, parse_json
from .diffparts import branch_changes, unread_files
from .gitrepo import commit_changes
from .process import kill_group, read_output, time_left
from .prompts import build_prompt
from .summary import summarise_conversation
from .tools import ask_model, run_aider, run_claude, run_custom, step_tool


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
            % (len(changes["diff"]), len(parts), config.DIFF_CHARS, " (%d more are not read: %s)" % (changes["unread"], ", ".join(left_out)) if left_out else "")
        )
        room = max(600, min(config.PART_NOTES_CHARS, config.DIFF_CHARS // len(changes["entries"])))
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
        code, output, stopped, answer = run_aider(prompt, step["kind"], conflicts, images, config.MODEL_PREFIX + model if model else "")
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
    if not config.CACHE_DIR or not os.path.isdir(config.CACHE_DIR) or not os.access(config.CACHE_DIR, os.W_OK):
        if config.CACHE_DIR and os.path.isdir(config.CACHE_DIR):
            log("the download cache at %s cannot be written to by this user, so it is not used" % config.CACHE_DIR)
        return False
    for name, folder in config.CACHE_ENV.items():
        os.environ[name] = os.path.join(config.CACHE_DIR, folder)
    log("using the project's download cache at %s" % config.CACHE_DIR)
    return True


def command_env():
    """The environment for the commands of test and screenshot steps: a short list, without the token and the keys."""
    env = {name: os.environ[name] for name in config.COMMAND_ENV + tuple(config.CACHE_ENV) if name in os.environ}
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
    process = subprocess.Popen(["sh", "-c", command], cwd=config.CLONE, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0, start_new_session=True)
    stopped = []

    def stop():
        stopped.append(True)
        kill_group(process)  # the command and everything it started

    timer = threading.Timer(left, stop)
    timer.start()
    tail = collections.deque(maxlen=config.COMMAND_TAIL_LINES)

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
    shutil.rmtree(config.SHOTS_DIR, ignore_errors=True)
    os.makedirs(config.SHOTS_DIR)
    shots = []
    if config.SHOT_CMD:
        for number, url in enumerate(urls, 1):
            path = os.path.join(config.SHOTS_DIR, "%d.png" % number)
            limit = max(1, min(config.SHOT_PAGE_SECONDS * 4, time_left()))  # its own limit, within what the step has left
            try:
                process = subprocess.Popen(config.SHOT_CMD + [url, path], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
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
                    page.goto(url, wait_until="networkidle", timeout=config.SHOT_PAGE_SECONDS * 1000)
                except Exception as error:  # a page that keeps loading is still worth a picture
                    problems.append("while loading: " + str(error).splitlines()[0])
                path = os.path.join(config.SHOTS_DIR, "%d.png" % number)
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
    urls = (step.get("url") or "").split()[:config.MAX_SHOTS]
    command = step.get("command") or ""
    output_path = os.path.join(config.WORK_DIR, "app-output.log")
    process = None
    if command:
        log("starting the app: " + command)
        process = subprocess.Popen(["sh", "-c", command], cwd=config.CLONE, env=command_env(), stdin=subprocess.DEVNULL, stdout=open(output_path, "w"), stderr=subprocess.STDOUT, start_new_session=True)

    def printed():
        try:
            with open(output_path, encoding="utf-8", errors="replace") as handle:
                return handle.read().strip()[-config.COMMAND_OUTPUT_CHARS:]
        except OSError:
            return ""

    try:
        deadline = time.time() + config.SHOT_WAIT_SECONDS
        while not page_answers(urls[0]):
            ended = process.poll() if process else None
            if ended in (126, 127):
                raise TicketFailed("The command `%s` could not be run (exit code %d). It runs inside the harness container, so the program it calls has to be installed in the harness image (HARNESS_IMAGE)." % (command, ended))
            if ended is not None or time.time() > deadline:
                why = "ended with exit code %d before" % ended if ended is not None else "was started, but after %g seconds" % config.SHOT_WAIT_SECONDS
                shown = printed()
                started = "The command `%s` %s" % (command, why) if command else "Nothing was started for this step, and after %g seconds" % config.SHOT_WAIT_SECONDS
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
            "%s/api/agent/items/%d/screenshots?step=%d&name=%s%s" % (config.BOTTHEBUILDER_URL, item["id"], index, urllib.parse.quote(name), "&fresh=1" if number == 1 else ""), data=data, method="POST"
        )
        request.add_header("Authorization", "Bearer " + config.AGENT_TOKEN)
        request.add_header("Content-Type", "image/png")
        status, raw = board_request(request, timeout=120)
        if status >= 300:
            raise TicketFailed("The screenshot of %s could not be attached to the ticket (HTTP %s): %s" % (url, status, (parse_json(raw) or {}).get("error")))
        lines.append("- `%s`: %s" % (name, url))
        lines += ["  - " + problem[:300] for problem in problems]
    log("took %d screenshot(s)" % len(shots))
    started = "Started the app with `%s` and took" % command if command else "Took"
    return False, "%s %d screenshot%s, attached to the ticket:\n%s" % (started, len(shots), "" if len(shots) == 1 else "s", "\n".join(lines))
