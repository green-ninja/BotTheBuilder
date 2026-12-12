"""The changes made for a ticket, as a step is told of them.

The diff against the base branch; broken into parts when it is too long to be
read at once; an index of what the parts define, call and use of each other;
and the section of a prompt that carries all this.
"""

import re

from . import config
from .gitrepo import built_on, git, own_diff


def full_diff():
    """The changes the ticket made on its branch, whole: compared with the base branch and with the work it is built on."""
    return git(*own_diff(), check=False)


def against():
    """What the ticket's changes are compared with, in words for a prompt."""
    return "`%s`%s" % (config.BASE_BRANCH, " and the work this ticket is built on" if built_on() else "")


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
            mark = "   <- the part in front of you" if number == current else "   (not read: beyond the limit of %d parts)" % config.DIFF_PARTS if number > len(entries) - unread else ""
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
    return text if len(text) <= config.INDEX_CHARS else text[:config.INDEX_CHARS].rsplit("\n", 1)[0] + "\n[... the index goes on; it was cut off after %d characters ...]" % config.INDEX_CHARS


def branch_changes():
    """The changes made for the ticket so far, as a step is to be told of them.

    Returns a dict: diff (all of it), parts (the texts it is read in when it
    is too long to be shown at once; empty when it is not, or when reading in
    parts is switched off), entries (the index of all parts) and unread (how
    many parts lie beyond the limit and are indexed but not read).
    """
    diff = full_diff()
    changes = {"diff": diff, "parts": [], "entries": [], "unread": 0}
    if len(diff) > config.DIFF_CHARS and config.DIFF_PARTS > 0:
        parts = split_diff(diff, config.DIFF_CHARS)
        changes["entries"] = diff_index(parts)
        changes["unread"] = max(0, len(parts) - config.DIFF_PARTS)
        changes["parts"] = parts[:config.DIFF_PARTS]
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
            "Earlier steps changed these files on the ticket's branch (%d characters of diff against %s). The working" % (len(diff), against()),
            "copy is in that state: build on it and do not start over. This is what the changes define and call.",
            names,
            "",
            render_index(file_index(diff), numbered=False),
        ]
    if not parts:
        if len(diff) > config.DIFF_CHARS:
            diff = diff[:config.DIFF_CHARS] + "\n[... diff cut off after %d characters ...]" % config.DIFF_CHARS
        return ["", "# Changes made for this ticket so far (diff against the base branch)", diff or "(no code has been changed for this ticket yet)"]
    if agentic:
        return [
            "",
            "# Changes made for this ticket so far",
            "The diff against the base branch is %d characters long, too long to show here. Read it yourself, a file at" % len(diff),
            "a time: `%s -- <file>` (without a file name it prints all of it). This index says" % " ".join(["git"] + own_diff()),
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
