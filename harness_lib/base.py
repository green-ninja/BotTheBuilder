"""What every module of the harness uses: the exceptions a run ends with, and the log."""

import re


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
