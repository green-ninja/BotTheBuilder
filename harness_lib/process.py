"""Running a program for a step.

The time limit of the step, the program's process group (so that stopping it
stops what it started), reading what it prints, and the guard against a model
that repeats itself or never ends.
"""

import codecs
import collections
import os
import select
import shlex
import signal
import subprocess
import threading
import time

from . import config
from .base import TicketFailed, log


# When the step this container does has to be over. One deadline for everything the step runs: a step can call its
# coding tool many times (a summary of the conversation first, a long diff part by part, then the step itself),
# and with a time limit for each call it could take many times the limit the human set.
DEADLINE = {"at": None}


def start_clock():
    """Starts the time limit of the step (HARNESS_TIMEOUT_MINUTES) now."""
    DEADLINE["at"] = time.monotonic() + config.TIMEOUT_MINUTES * 60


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
            if time.monotonic() - gone_at > config.PIPE_GRACE_SECONDS:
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
    out_of_time = "The step did not finish within its time limit of %g minutes, and %s was stopped." % (config.TIMEOUT_MINUTES, name)
    left = time_left()
    if left <= 0:
        return None, "", out_of_time  # an earlier call of this step used the time up
    log("running: " + " ".join(shlex.quote(part) for part in command))
    try:
        # A session of its own makes the tool the head of a process group, which can be killed as a whole. No
        # buffering: the pipes are read and written directly (read_output, feed).
        process = subprocess.Popen(
            command, cwd=cwd or config.CLONE, env=env, stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0, start_new_session=True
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
    recent = collections.deque(maxlen=config.LOOP_WINDOW)
    printed = [0]

    def take(raw):
        line = raw if show is None else show(raw)
        if line is None:
            return
        if not line.endswith("\n"):
            line += "\n"
        print(line, end="", flush=True)
        tail.extend(line.rstrip().splitlines())
        del tail[:-config.OUTPUT_TAIL_LINES]
        printed[0] += len(line)
        text = line.strip()
        if len(text) >= config.LOOP_MIN_LINE:
            recent.append(text)
        if len(recent) == config.LOOP_WINDOW and len(set(recent)) <= config.LOOP_DISTINCT:
            stop("The model got stuck repeating the same lines over and over and was stopped.")
        elif config.MAX_OUTPUT_CHARS and printed[0] > config.MAX_OUTPUT_CHARS:
            stop("The model wrote more than %d characters without finishing and was stopped." % config.MAX_OUTPUT_CHARS)

    try:
        read_output(process, take)
    finally:
        timer.cancel()
        kill_group(process)  # nothing the tool started outlives its call
    return (None if stopped else process.returncode), "\n".join(tail).strip(), (stopped[0] if stopped else None)
