"""git: the private clone of the mounted repository, the ticket's branch, merging the base branch, commits, the push."""

import os
import re
import shutil
import subprocess
import time

from . import config
from .base import ConfigError, TicketFailed, log


def git(*args, cwd=config.CLONE, check=True):
    # What git prints is not always UTF-8: a diff shows the bytes of the files, whatever their encoding. A byte that
    # cannot be decoded is replaced, never an error: the text is for prompts and comments.
    result = subprocess.run(["git"] + list(args), cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if check and result.returncode != 0:
        raise TicketFailed("git %s failed:\n%s" % (" ".join(args), result.stdout.strip()))
    return result.stdout.strip()


def prepare_clone():
    """Clones the mounted repository into a private working copy."""
    # The mounted repository usually belongs to another user id.
    subprocess.run(["git", "config", "--global", "--add", "safe.directory", "*"], check=False)
    inside = subprocess.run(["git", "-C", config.REPO_DIR, "rev-parse", "--git-dir"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if inside.returncode != 0:
        raise ConfigError("%s is not a git repository (HARNESS_REPO must point at one): %s" % (config.REPO_DIR, inside.stdout.strip()))
    if not config.BASE_BRANCH:
        config.BASE_BRANCH = git("rev-parse", "--abbrev-ref", "HEAD", cwd=config.REPO_DIR, check=False)
        if config.BASE_BRANCH in ("", "HEAD"):
            raise ConfigError("The repository is not on a branch. Check out a branch or set HARNESS_BASE_BRANCH.")
        if config.BASE_BRANCH.startswith("botthebuilder/"):
            # The human has a ticket's branch checked out, to try the work. That is never the branch tickets start
            # from and are merged into (the same rule as FIND_BASE in launcher.js).
            found = [name for name in ("main", "master") if git("rev-parse", "--verify", "--quiet", "refs/heads/" + name, cwd=config.REPO_DIR, check=False)]
            if not found:
                raise ConfigError(
                    "The repository has a ticket's branch checked out (%s), and has neither a branch main nor a branch master to take as the base branch instead. "
                    "Set the base branch in Settings." % config.BASE_BRANCH
                )
            config.BASE_BRANCH = found[0]

    shutil.rmtree(config.WORK_DIR, ignore_errors=True)
    os.makedirs(config.WORK_DIR)
    cloned = subprocess.run(["git", "clone", "--quiet", config.REPO_DIR, config.CLONE], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if cloned.returncode != 0:
        raise ConfigError("Could not clone %s: %s" % (config.REPO_DIR, cloned.stdout.strip()))
    if git("rev-parse", "--verify", "--quiet", "origin/" + config.BASE_BRANCH, check=False) == "":
        raise ConfigError('Base branch "%s" does not exist in the repository.' % config.BASE_BRANCH)

    name = git("config", "user.name", cwd=config.REPO_DIR, check=False) or "aider (BotTheBuilder)"
    email = git("config", "user.email", cwd=config.REPO_DIR, check=False) or "aider@botthebuilder.invalid"
    git("config", "user.name", name)
    git("config", "user.email", email)
    log("working copy ready, base branch: " + config.BASE_BRANCH)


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
    git("checkout", "--quiet", "-B", branch, "origin/" + (branch if found else config.BASE_BRANCH))
    return branch, bool(found)


def push_branch(branch):
    """Hands the ticket's branch to the mounted repository.

    Other harness containers may be pushing their own tickets' branches into
    the same repository at this moment, and git then finds it locked for an
    instant. That passes, so the push is tried a few times.
    """
    for attempt in range(4):
        pushed = subprocess.run(["git", "push", "--quiet", "origin", branch], cwd=config.CLONE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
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
    behind = int(git("rev-list", "--count", "HEAD..origin/" + config.BASE_BRANCH) or 0)
    if behind == 0:
        return 0, []
    merged = subprocess.run(["git", "merge", "--no-edit", "origin/" + config.BASE_BRANCH], cwd=config.CLONE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if merged.returncode == 0:
        log("merged %s into %s (it was %d commit(s) ahead)" % (config.BASE_BRANCH, branch, behind))
        return behind, []
    conflicted = [path for path in git("diff", "--name-only", "--diff-filter=U").splitlines() if path]
    if not conflicted:
        raise TicketFailed("Merging %s into %s failed:\n%s" % (config.BASE_BRANCH, branch, merged.stdout.strip()[-2000:]))
    git("add", "-A")
    git("commit", "--quiet", "--no-verify", "-m", "Merge %s into %s (conflicts to resolve)" % (config.BASE_BRANCH, branch))
    log("merged %s into %s with conflicts in: %s" % (config.BASE_BRANCH, branch, ", ".join(conflicted)))
    return behind, conflicted


def unresolved_conflicts(paths):
    """Those of `paths` that still contain conflict markers."""
    left = []
    for path in paths:
        try:
            with open(os.path.join(config.CLONE, path), encoding="utf-8", errors="replace") as handle:
                if re.search(r"^(<<<<<<< |>>>>>>> )", handle.read(), flags=re.MULTILINE):
                    left.append(path)
        except OSError:
            pass  # deleted in the resolution
    return left


def is_doc(path):
    lower = path.lower()
    return lower.startswith("docs/") or lower.endswith(config.DOC_SUFFIXES) or os.path.basename(lower) in config.DOC_NAMES


def commit_changes(message):
    """Commits whatever a tool that does not commit by itself left changed in the working copy."""
    git("add", "-A")
    if subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=config.CLONE).returncode != 0:
        git("commit", "--quiet", "--no-verify", "-m", message)
