"""The BotTheBuilder API: requests that wait out a restart of the board, the agent routes, attachments, comments."""

import http.client
import json
import os
import re
import time
import urllib.error
import urllib.request

from . import config
from .base import TicketFailed, Unreachable, log


BOARD = {"lost": False}  # set once BotTheBuilder was given up on, so that nothing after that waits for it all over again


def board_request(request, timeout=30):
    """Sends one request to BotTheBuilder. Returns (status, the body as bytes).

    No answer at all (the connection is refused or breaks off: the board is
    being restarted) and an answer that says the server itself has trouble
    (5xx) are waited out: the request is sent again after a pause, for up to
    BOARD_WAIT_SECONDS. Any other answer is the answer, also a 4xx: asking
    again would not change it. Raises Unreachable when the wait is over.
    """
    deadline = time.monotonic() + config.BOARD_WAIT_SECONDS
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
        if BOARD["lost"] or time.monotonic() + config.BOARD_RETRY_SECONDS > deadline:
            BOARD["lost"] = True
            raise Unreachable("BotTheBuilder at %s could not be reached for %g seconds (%s)." % (config.BOTTHEBUILDER_URL, config.BOARD_WAIT_SECONDS, problem))
        if not waiting:
            log("BotTheBuilder at %s cannot be reached (%s); trying again for up to %g seconds" % (config.BOTTHEBUILDER_URL, problem, config.BOARD_WAIT_SECONDS))
            waiting = True
        time.sleep(config.BOARD_RETRY_SECONDS)


def api(method, path, body=None):
    """Calls the agent API. Returns (status, parsed JSON or None)."""
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(config.BOTTHEBUILDER_URL + "/api/agent" + path, data=data, method=method)
    request.add_header("Authorization", "Bearer " + config.AGENT_TOKEN)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    status, raw = board_request(request)
    return status, parse_json(raw)


def download(path):
    """Fetches a file from the agent API. Returns its bytes, or None if the server does not hand it out."""
    request = urllib.request.Request(config.BOTTHEBUILDER_URL + "/api/agent" + path)
    request.add_header("Authorization", "Bearer " + config.AGENT_TOKEN)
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
        suffix = config.IMAGE_SUFFIX.get(entry.get("mime"))
        if not config.IMAGES or not suffix:
            unseen.append(entry["name"])
            continue
        data = download("/items/%d/attachments/%d" % (item["id"], entry["id"]))
        if data is None:
            raise TicketFailed('The attached image "%s" could not be fetched from BotTheBuilder.' % entry["name"])
        os.makedirs(config.ATTACHMENTS_DIR, exist_ok=True)
        stem = re.sub(r"[^A-Za-z0-9._-]+", "-", os.path.splitext(entry["name"])[0]).strip("-.")[:60] or "image"
        path = os.path.join(config.ATTACHMENTS_DIR, "%d-%s%s" % (entry["id"], stem, suffix))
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
    status, _ = api("POST", "/items/%d/comment" % item_id, {"body": text[:8000], "agent": config.AGENT_NAME})
    if status != 201:
        log("could not comment on #%d (HTTP %s)" % (item_id, status))
