// Harness launcher: the only part of the system that holds the Docker socket.
//
// It runs as its own container on a private network that only botthebuilder shares.
// It can do exactly three things to the Aider harness containers: start one,
// stop them, and report on them (state and logs). There is a fixed number of
// them at most (HARNESS_MAX_PARALLEL, set on the host), each in a numbered
// slot with a fixed name: `botthebuilder-harness` for the first,
// `botthebuilder-harness-2` and so on for the others.
//
// What a caller may decide is deliberately narrow:
//   - which repository the harness works on, but only by NAME, and only among
//     the git repositories that sit directly inside the one projects folder
//     mounted into this container. No caller can make it mount another path.
//   - settings for Aider and the harness script, as environment variables
//     with allowed names (model, provider keys, base branch, ...).
//   - the agent token.
//   - which slot a harness is started in, by number, within the fixed range.
//   - whether the harness gets the download cache of its repository: a Docker
//     volume whose name the launcher derives from the repository's name.
//   - creating a NEW git repository in the projects folder, by name only. It
//     can never touch a folder that already exists there.
//   - merging the branch of one ticket (botthebuilder/<ticket id>-...) into the base
//     branch of a repository from the projects folder. No other branch.
//   - reading what the branch of one ticket changes compared with the base
//     branch (a diff). The repository is mounted read-only for that.
//   - pushing the branch of one ticket to the repository's own remote
//     `origin`, if that is on GitHub, with a token the caller supplies; and
//     asking which GitHub repository that remote is. No other branch, no
//     other remote, and the repository is mounted read-only for it too.
// Image, user, network, privileges, the command that is run and how much of
// the machine a harness container may use (processes, memory, processors)
// come from this process's own configuration (the host's .env), never from a
// caller.
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';

const CONTAINER = 'botthebuilder-harness';
const REPO_INIT_CONTAINER = 'botthebuilder-repo-init';
const REPO_MERGE_CONTAINER = 'botthebuilder-repo-merge';
const REPO_DIFF_CONTAINER = 'botthebuilder-repo-diff';
const REPO_PUSH_CONTAINER = 'botthebuilder-repo-push';
// The harness image that docker compose builds from Dockerfile.harness. It exists only on this machine.
const LOCAL_HARNESS_IMAGE = 'botthebuilder-harness:local';
const MAX_DIFF_BYTES = 400_000; // how much of a ticket's diff is handed out
const MAX_BUILT_ON = 50; // how many tickets a caller may name as the ones a ticket was built on (as many as it can wait for)
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/; // the full id of a commit, as git prints it
// How long each kind of one-off container may take before it is stopped, in milliseconds. They do small, local
// things, except the push, which talks to GitHub and may have a large branch to send. Without a limit, one that
// stalls (a push on a connection that went dead) would never end, and nothing of its kind could be done again.
const HELPER_TIMEOUT_MS = {
  [REPO_INIT_CONTAINER]: 60_000,
  [REPO_MERGE_CONTAINER]: 120_000,
  [REPO_DIFF_CONTAINER]: 120_000,
  [REPO_PUSH_CONTAINER]: 600_000,
};
const NEW_REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_MAX_SLOTS = 8; // how many harness containers may exist at a time unless the host says otherwise
const MAX_SLOTS_LIMIT = 16;
// How many processes and threads a harness container may have at a time. Far more than a build or a test run needs,
// and few enough that code which keeps starting processes (a fork bomb, by mistake or not) stops there instead of
// taking the machine down with it.
const HARNESS_PIDS_LIMIT = 4096;
const MIN_MEMORY_BYTES = 6 * 1024 * 1024; // the least Docker accepts as a memory limit

/** The name of the harness container in a slot. The first keeps the plain name; the others are numbered from 2. */
export function containerName(slot) {
  return slot === 0 ? CONTAINER : `${CONTAINER}-${slot + 1}`;
}

/**
 * The first line of every helper script that works in a project's repository.
 * A harness container has that repository mounted read-write and runs
 * commands a model wrote, so a hook or a setting may have been planted in it.
 * This switches off, for every git command of the script, the hooks of the
 * repository and the file-system monitor it can name (the two ways a
 * repository's configuration starts a program during the commands the helpers
 * use). Settings given this way win over the repository's own.
 */
const NO_HOOKS = 'export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_CONFIG_KEY_1=core.fsmonitor GIT_CONFIG_VALUE_1=false';

/**
 * How the merge and diff scripts find the base branch: the one given
 * (WORK_BASE, the setting), else the branch the repository has checked out.
 * A ticket's own branch is never taken that way: whoever checks one out to
 * try the work would otherwise make it the base, and approving the ticket
 * would "merge" it into itself, its diff would be empty, and new tickets
 * would start from it. With such a branch checked out and no base set, it is
 * `main` if there is one, else `master`, else a refusal that says what to
 * set. PUSH_SCRIPT and prepare_clone in harness.py follow the same rule.
 */
const NO_BASE = "The repository has a ticket's branch checked out, and has neither a branch main nor a branch master to take as the base branch instead. Set the base branch in Settings.";
const FIND_BASE = `
base="\${WORK_BASE:-$(git symbolic-ref --quiet --short HEAD || true)}"
if [ -z "$base" ]; then echo "The repository is not on a branch, and no base branch is set in the harness settings."; exit 3; fi
if [ -z "\${WORK_BASE:-}" ]; then
  case "$base" in botthebuilder/*)
    if git rev-parse --verify --quiet refs/heads/main >/dev/null; then base=main
    elif git rev-parse --verify --quiet refs/heads/master >/dev/null; then base=master
    else echo "${NO_BASE}"; exit 3; fi ;;
  esac
fi`.trim();

/**
 * How the merge and diff scripts find the branch of a ticket: by its number
 * (botthebuilder/<id> or botthebuilder/<id>-...), so that no branch name
 * comes from outside. The rest of the name is the title the ticket had when
 * the work began. If the repository has two such branches (left by a version
 * that named the branch anew when the title changed, or made by hand), the
 * scripts do not pick one: which holds the work cannot be told, and the
 * wrong one would be merged, shown or published. They refuse and name both.
 * PUSH_SCRIPT and checkout_ticket_branch in harness.py do the same.
 */
const TWO_BRANCHES = 'so it is not clear which one holds its work. Delete the ones that do not (git branch -D <name>), then try again.';
const FIND_BRANCH = `
branch=$(git for-each-ref --format='%(refname:lstrip=2)' "refs/heads/botthebuilder/$TICKET_ID" "refs/heads/botthebuilder/$TICKET_ID-*")
if [ -z "$branch" ]; then echo "RESULT: nothing"; exit 0; fi
if [ "$(printf '%s\\n' "$branch" | awk 'END { print NR }')" -gt 1 ]; then echo "Ticket #$TICKET_ID has more than one branch in the repository ($(printf '%s\\n' "$branch" | paste -s -d ' ' -)), ${TWO_BRANCHES}"; exit 3; fi`.trim();

/**
 * What the one-off container runs to create a repository. The name arrives in
 * the environment variable REPO_NAME and is never part of the script text.
 * `mkdir` without -p fails if anything with that name exists, so an existing
 * folder cannot be touched.
 */
export const CREATE_REPO_SCRIPT = `
cd "\${PROJECTS_DIR:-/projects}"
mkdir -- "$REPO_NAME"
cd -- "$REPO_NAME"
git init --quiet --initial-branch=main
printf '# %s\\n' "$REPO_NAME" > README.md
git add README.md
git -c user.name="BotTheBuilder" -c user.email="botthebuilder@localhost" commit --quiet -m "Initial commit"
`;

/**
 * What the one-off container runs to deliver a ticket: it merges the ticket's
 * branch into the base branch of the repository mounted at /repo. TICKET_ID
 * and WORK_BASE arrive in the environment. The ticket's branch is found by its
 * number (FIND_BRANCH), so no branch name comes from outside.
 *
 * The base branch is WORK_BASE, else the branch checked out, but never a
 * ticket's branch that happens to be checked out (FIND_BASE).
 * If the base branch is the one checked out, the merge happens right in the
 * working tree, so the files appear in the folder; git itself refuses if that
 * would overwrite uncommitted changes. Otherwise only the base branch is
 * moved and the working tree is left alone. The last line printed is
 * "RESULT: merged <branch> into <base>" or "RESULT: nothing".
 *
 * The script is not alone in the repository: the human commits there, and
 * harness containers push ticket branches. So it notes at the start which
 * commits the base branch and the ticket's branch stand at, works with those
 * two, and moves the base branch only if it still stands where it stood
 * (\`git update-ref\` with the old value); a commit that arrived on it
 * meanwhile would otherwise be dropped from the branch without a word. The
 * ticket's branch is removed afterwards only if it still is what was merged.
 *
 * Exit codes: 0 = merged or nothing to merge; 6 = the branch conflicts with
 * the base branch (the last line names the files); 3 and 5 = it could not be
 * merged for another reason (3 also: the ticket has two branches). In every
 * failure nothing is left changed.
 */
export const MERGE_SCRIPT = `
${NO_HOOKS}
cd "\${REPO_DIR:-/repo}"
git config --global --add safe.directory '*'
${FIND_BASE}
if ! old=$(git rev-parse --verify --quiet "refs/heads/$base^{commit}"); then echo "The base branch '$base' does not exist in the repository."; exit 3; fi
${FIND_BRANCH}
tip=$(git rev-parse --verify "refs/heads/$branch^{commit}")
name=$(git config user.name || echo "BotTheBuilder")
email=$(git config user.email || echo "botthebuilder@localhost")
moved() { echo "The base branch $base was changed by something else while the merge was being made (see above). The merge changed nothing; try again."; exit 5; }
if git merge-base --is-ancestor "$tip" "$old"; then
  : # everything on the ticket's branch is already in the base branch
elif [ "$(git symbolic-ref --quiet --short HEAD || true)" = "$base" ]; then
  if ! git -c user.name="$name" -c user.email="$email" merge --quiet --no-edit "$branch" 2>&1; then
    conflicted=$(git diff --name-only --diff-filter=U | tr '\\n' ' ' | sed 's/ *$//')
    git merge --abort 2>/dev/null || true
    if [ -n "$conflicted" ]; then echo "The branch $branch conflicts with $base in: $conflicted. Nothing was changed."; exit 6; fi
    echo "The branch $branch could not be merged into $base (see above). Nothing was changed."
    exit 5
  fi
elif git merge-base --is-ancestor "$old" "$tip"; then
  git update-ref "refs/heads/$base" "$tip" "$old" || moved
else
  if ! tree=$(git merge-tree --write-tree --name-only "$old" "$tip" 2>/dev/null); then
    # On a conflict the output is the tree, then the conflicting files, then an empty line and messages.
    conflicted=$(printf '%s\\n' "$tree" | sed -n '2,/^$/p' | tr '\\n' ' ' | sed 's/ *$//')
    if [ -n "$conflicted" ]; then echo "The branch $branch conflicts with $base in: $conflicted. Nothing was changed."; exit 6; fi
    echo "The branch $branch could not be merged into $base. Nothing was changed."
    exit 5
  fi
  commit=$(GIT_AUTHOR_NAME="$name" GIT_AUTHOR_EMAIL="$email" GIT_COMMITTER_NAME="$name" GIT_COMMITTER_EMAIL="$email" git commit-tree "$tree" -p "$old" -p "$tip" -m "Merge branch '$branch' into $base")
  git update-ref "refs/heads/$base" "$commit" "$old" || moved
fi
if [ "$(git rev-parse --verify --quiet "refs/heads/$branch")" = "$tip" ]; then git branch -D "$branch" >/dev/null 2>&1 || true; fi
echo "RESULT: merged $branch into $base"
`;

/**
 * What the one-off container runs to show a ticket's changes, for the
 * repository mounted read-only at /repo: the diff of the ticket's branch
 * against what it was started from, so that only the ticket's own work shows.
 *
 * What it was started from is the base branch and, for a ticket that was
 * built on work still in Review, the branches of those tickets (BUILT_ON:
 * their numbers; the branches are found by number, as the ticket's own is).
 * Of each of them the ticket's branch holds everything up to the newest
 * commits the two share (one, unless each was merged into the other at some
 * time). Usually one of these commits holds the others, and
 * the diff is against that one: for a ticket built on nothing, exactly
 * \`git diff base...branch\`. If several stand side by side (two tickets it
 * is built on; a base branch that moved on and was merged in), the diff is
 * against their merge, which is made here only to compare with.
 *
 * With SINCE (a commit: where the branch stood when the human last reviewed
 * it) the diff shows what changed since then. It is counted from that commit
 * brought up to date with what the branch holds of the others now, so that
 * work merged in from them meanwhile is not shown as the ticket's.
 *
 * Nothing is written to the repository: the commits made to compare with go
 * to a folder of the container. It prints "RESULT: nothing" if the ticket
 * has no branch, otherwise "RESULT: diff <branch> against <base>", a line
 * "NOTE: <word>" for each thing to know about the diff, one line per changed
 * file (added, removed, path; tab-separated), the line "PATCH:" and the
 * patch, cut off after a fixed size. The notes: "since" (the diff is counted
 * from SINCE), "since-unknown" (that commit is not in the repository, so the
 * diff shows everything), "since-merged" (it is counted from SINCE as it
 * stood, so it also shows what was merged in since) and "base-conflict"
 * (the work the ticket is built on does not merge cleanly, so some of it
 * may show).
 */
export const DIFF_SCRIPT = `
${NO_HOOKS}
cd "\${REPO_DIR:-/repo}"
git config --global --add safe.directory '*'
${FIND_BASE}
if ! git rev-parse --verify --quiet "refs/heads/$base" >/dev/null; then echo "The base branch '$base' does not exist in the repository."; exit 3; fi
${FIND_BRANCH}
head=$(git rev-parse --verify "refs/heads/$branch^{commit}")
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
objects=$(cd "$(git rev-parse --git-path objects)" && pwd)
export GIT_OBJECT_DIRECTORY="$scratch" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
export GIT_AUTHOR_NAME=BotTheBuilder GIT_AUTHOR_EMAIL=botthebuilder@localhost GIT_COMMITTER_NAME=BotTheBuilder GIT_COMMITTER_EMAIL=botthebuilder@localhost
started="refs/heads/$base"
for id in \${BUILT_ON:-}; do
  case "$id" in ''|*[!0-9]*) continue ;; esac
  started="$started $(git for-each-ref --format='%(refname)' "refs/heads/botthebuilder/$id" "refs/heads/botthebuilder/$id-*" | tr '\\n' ' ')"
done
shared=""
for ref in $started; do
  shared="$shared $(git merge-base --all "$ref" "$head" | tr '\\n' ' ')"
done
shared=$(echo $shared)
if [ -z "$shared" ]; then echo "The branch $branch has no commit in common with $base."; exit 3; fi
notes=""
own=""
for part in $(git merge-base --independent $shared); do
  if [ -z "$own" ]; then own=$part; continue; fi
  if ! tree=$(git merge-tree --write-tree "$own" "$part" 2>/dev/null); then
    tree=$(printf '%s\\n' "$tree" | head -n 1)
    notes="base-conflict"
    if ! git cat-file -e "$tree^{tree}" 2>/dev/null; then break; fi
  fi
  own=$(git commit-tree "$tree" -p "$own" -p "$part" -m "What ticket $TICKET_ID was started from")
done
from=$own
if [ -n "\${SINCE:-}" ]; then
  if git cat-file -e "$SINCE^{commit}" 2>/dev/null; then
    notes="$notes since"
    if tree=$(git merge-tree --write-tree "$SINCE" "$own" 2>/dev/null); then from=$tree; else from=$SINCE; notes="$notes since-merged"; fi
  else
    notes="$notes since-unknown"
  fi
fi
echo "RESULT: diff $branch against $base"
for note in $notes; do echo "NOTE: $note"; done
git -c core.quotepath=off diff --no-color --no-ext-diff --no-textconv --numstat "$from" "$head"
echo "PATCH:"
git -c core.quotepath=off diff --no-color --no-ext-diff --no-textconv "$from" "$head" | head -c ${MAX_DIFF_BYTES}
`;
/**
 * What the one-off container runs to publish a ticket's branch: it pushes the
 * branch to the remote \`origin\` of the repository mounted read-only at /repo,
 * provided that remote is a repository on GitHub (GITHUB_URL, normally
 * https://github.com; ssh and https forms of the address are both
 * recognised, and the push always goes over https). TICKET_ID, WORK_BASE and
 * GITHUB_TOKEN arrive in the environment.
 *
 * This is the one helper that holds a secret and has a network, and the
 * repository it reads may hold anything the code a model wrote put there. So
 * no git command is ever run inside that repository, where git would apply
 * its configuration (a \`url.<x>.insteadOf\` that sends the push elsewhere)
 * and run its hooks (a \`pre-push\` that reads the environment):
 *   - the address of \`origin\` is read from the configuration file as a file;
 *   - the branches are asked for the way a remote's are (\`git ls-remote\`,
 *     that is \`git upload-pack\`, which is made to serve repositories nobody
 *     trusts and runs nothing they configure);
 *   - the push is made from an empty repository of the helper's own in /tmp
 *     that borrows the project's objects (\`alternates\`), with hooks off,
 *     and the script works in a folder of its own there from the start;
 *   - the token is handed to git by a credential helper that is defined on
 *     the command line and answers for the expected host only, so it is never
 *     part of a command line, a URL or a file, and no other host is given it.
 * A connection that carries less than 1000 bytes a second for a minute is
 * given up by git itself (http.lowSpeedLimit, http.lowSpeedTime), long before
 * the launcher's own limit for the container.
 *
 * With TICKET_ID empty nothing is pushed: it only says which repository the
 * remote is. The last line printed is "RESULT: remote <owner>/<name>",
 * "RESULT: nothing <owner>/<name>" (the ticket has no branch) or "RESULT:
 * pushed <branch> <base> <commit> <owner>/<name>". Exit code 3: there is no
 * such remote, no base branch, or two branches of the ticket; 5: the push
 * was refused. The base branch and the ticket's branch are found by the
 * rules of FIND_BASE and FIND_BRANCH, from what the repository answers.
 */
export const PUSH_SCRIPT = `
${NO_HOOKS}
repo="\${REPO_DIR:-/repo}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
git config --global --add safe.directory '*'
host="\${GITHUB_URL:-https://github.com}"
host="\${host%/}"
name="\${host#*://}"
url=$(git config --no-includes --file "$repo/.git/config" --get remote.origin.url 2>/dev/null || true)
if [ -z "$url" ]; then echo "The repository has no remote named origin, so there is nowhere to push to."; exit 3; fi
case "$url" in
  "$host"/*) path="\${url#"$host"/}" ;;
  "git@$name:"*) path="\${url#"git@$name:"}" ;;
  "ssh://git@$name/"*) path="\${url#"ssh://git@$name/"}" ;;
  *) echo "The remote origin of the repository is not on $name."; exit 3 ;;
esac
path="\${path%/}"
path="\${path%.git}"
case "$path" in
  */*/*|/*|*..*|"") echo "The remote origin of the repository does not name a repository on $name."; exit 3 ;;
  */*) ;;
  *) echo "The remote origin of the repository does not name a repository on $name."; exit 3 ;;
esac
if [ -z "$TICKET_ID" ]; then echo "RESULT: remote $path"; exit 0; fi
if ! refs=$(git ls-remote --symref "$repo" HEAD 'refs/heads/*'); then echo "The branches of the repository could not be read (see above)."; exit 3; fi
has() { printf '%s\\n' "$refs" | awk -F'\\t' -v ref="refs/heads/$1" '$2 == ref { found = 1 } END { exit !found }'; }
base="\${WORK_BASE:-$(printf '%s\\n' "$refs" | awk -F'\\t' '$2 == "HEAD" && index($1, "ref: refs/heads/") == 1 { print substr($1, 17); exit }')}"
if [ -z "$base" ]; then echo "The repository is not on a branch, and no base branch is set in the harness settings."; exit 3; fi
if [ -z "\${WORK_BASE:-}" ]; then
  case "$base" in botthebuilder/*)
    if has main; then base=main
    elif has master; then base=master
    else echo "${NO_BASE}"; exit 3; fi ;;
  esac
fi
found=$(printf '%s\\n' "$refs" | awk -F'\\t' -v id="$TICKET_ID" 'index($2, "refs/heads/botthebuilder/") == 1 { name = substr($2, 12); if (name == "botthebuilder/" id || index(name, "botthebuilder/" id "-") == 1) print $1 " " name }')
if [ -z "$found" ]; then echo "RESULT: nothing $path"; exit 0; fi
if [ "$(printf '%s\\n' "$found" | awk 'END { print NR }')" -gt 1 ]; then echo "Ticket #$TICKET_ID has more than one branch in the repository ($(printf '%s\\n' "$found" | cut -d ' ' -f 2 | paste -s -d ' ' -)), ${TWO_BRANCHES}"; exit 3; fi
commit="\${found%% *}"
branch="\${found#* }"
git init --quiet --bare "$work/push.git"
printf '%s\\n' "$repo/.git/objects" > "$work/push.git/objects/info/alternates"
git --git-dir="$work/push.git" update-ref "refs/heads/$branch" "$commit"
if ! git --git-dir="$work/push.git" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 -c credential.helper= -c "credential.$host.helper=!f() { test \\"\\$1\\" = get && echo username=x-access-token && echo \\"password=\\$GITHUB_TOKEN\\"; }; f" \
     push --quiet "$host/$path.git" "refs/heads/$branch:refs/heads/$branch" 2>&1; then
  echo "The branch $branch could not be pushed to $name/$path (see above)."
  exit 5
fi
echo "RESULT: pushed $branch $base $commit $path"
`;
const HARNESS_SCRIPT = join(import.meta.dirname, 'harness.py');
// The script's modules: the Python package in the folder of this name beside it. In the container the folder lies
// beside the script again, which is where Python looks for what a script imports.
const HARNESS_PACKAGE = 'harness_lib';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Reads the launcher configuration from environment variables. */
export function readConfig(env = process.env) {
  return {
    // Optional: a repository pinned on the host by absolute path. Used when the
    // caller names none; it may lie outside the projects folder.
    repo: env.HARNESS_REPO || '',
    // Where the projects folder is mounted in this container, and (optionally)
    // its path on the host. If the host path is not given it is looked up.
    projectsMount: env.HARNESS_PROJECTS_MOUNT || '/projects',
    projectsHostDir: env.HARNESS_PROJECTS_HOST_DIR || '',
    // Without a setting: the image docker compose builds, as in docker-compose.yml. Never something to pull:
    // an image from a registry is used only if the host names one.
    image: env.HARNESS_IMAGE || LOCAL_HARNESS_IMAGE,
    // Image for the one-off container that creates a repository (needs sh and
    // git). Default: the image this launcher itself runs in.
    helperImage: env.HARNESS_HELPER_IMAGE || '',
    network: env.HARNESS_NETWORK || 'agent-net',
    user: env.HARNESS_USER || '', // optional "uid:gid" for the harness process
    boardUrl: env.BOTTHEBUILDER_URL || 'http://botthebuilder:8000',
    agentName: env.AGENT_NAME || 'aider',
    // Where ticket branches are pushed for pull requests: the web address of GitHub (or of a GitHub Enterprise server).
    githubUrl: env.HARNESS_GITHUB_URL || 'https://github.com',
    // The most harness containers that may run side by side. How many of them
    // are used is the board's setting; this is the ceiling it cannot exceed.
    maxSlots: Math.min(Math.max(Number.parseInt(env.HARNESS_MAX_PARALLEL, 10) || DEFAULT_MAX_SLOTS, 1), MAX_SLOTS_LIMIT),
    // Optional limits for each harness container, as written in .env ("4g", "2"). They are checked when a
    // container is made (memoryLimit, cpuLimit), so that a mistake refuses the start with a message the board
    // shows, instead of ending this process before it can say anything.
    memory: (env.HARNESS_MEMORY ?? '').trim(),
    cpus: (env.HARNESS_CPUS ?? '').trim(),
    forwarded: forwardedEnv(env),
  };
}

// Settings of the launcher itself; never passed on to the harness.
const LAUNCHER_ONLY = new Set([
  'HARNESS_REPO',
  'HARNESS_IMAGE',
  'HARNESS_NETWORK',
  'HARNESS_USER',
  'HARNESS_MAX_PARALLEL',
  'HARNESS_MEMORY',
  'HARNESS_CPUS',
  'HARNESS_GITHUB_URL',
  'HARNESS_FORWARD_ENV',
  'HARNESS_HELPER_IMAGE',
  'HARNESS_PROJECTS_DIR',
  'HARNESS_PROJECTS_MOUNT',
  'HARNESS_PROJECTS_HOST_DIR',
]);
// Harness settings that only the host's .env may set: what is executed, and
// the paths the harness script works in.
const HOST_ONLY = new Set([...LAUNCHER_ONLY, 'HARNESS_AIDER_CMD', 'HARNESS_CLAUDE_CMD', 'HARNESS_AGENT_CMD', 'HARNESS_SCREENSHOT_CMD', 'HARNESS_REPO_DIR', 'HARNESS_WORK_DIR', 'HARNESS_CACHE_DIR']);

function isForwardable(name) {
  return /^(AIDER|HARNESS|ANTHROPIC|CLAUDE_CODE)_[A-Z0-9_]+$/.test(name) || /^[A-Z][A-Z0-9_]*_API_(KEY|BASE|VERSION)$/.test(name);
}

/**
 * The environment variables from the launcher's own environment (the host's
 * .env) that are handed on to the harness container: Aider's own settings
 * (AIDER_*), harness settings (HARNESS_*), the settings of Claude Code
 * (ANTHROPIC_*, CLAUDE_CODE_*), provider credentials and endpoints
 * (*_API_KEY, *_API_BASE, *_API_VERSION), and anything named in
 * HARNESS_FORWARD_ENV. Nothing else from the launcher's environment leaks in.
 * Returns a { NAME: value } map.
 */
export function forwardedEnv(env) {
  const extra = new Set((env.HARNESS_FORWARD_ENV || '').split(',').map((name) => name.trim()).filter(Boolean));
  return Object.fromEntries(
    Object.entries(env)
      .filter(([name, value]) => value !== '' && !LAUNCHER_ONLY.has(name))
      .filter(([name]) => extra.has(name) || isForwardable(name))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/** A request the launcher understands but will not carry out (answered with HTTP 400). */
export class Refused extends Error {}

/**
 * Checks the settings a caller wants to add to the harness environment.
 * Callers may set Aider, harness and provider variables, but nothing that
 * decides what is executed or mounted.
 */
export function callerEnv(env) {
  if (env === undefined || env === null) return {};
  if (typeof env !== 'object' || Array.isArray(env)) throw new Refused('env must be an object of NAME: value');
  for (const [name, value] of Object.entries(env)) {
    if (!isForwardable(name) || HOST_ONLY.has(name)) throw new Refused(`${name} cannot be set by a caller`);
    if (typeof value !== 'string' || value.length > 10_000 || /[\0\r\n]/.test(value)) throw new Refused(`${name} must be a single-line string`);
  }
  return { ...env };
}

/**
 * The name of the Docker volume that holds the download cache of a
 * repository (what npm, pip and the like have fetched before), so that fresh
 * containers need not fetch it again. One volume per repository: what one
 * project's code leaves there never reaches another project.
 */
export function cacheVolume(repoName) {
  return `botthebuilder-cache-${String(repoName || 'pinned').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)}`;
}

/**
 * HARNESS_MEMORY as Docker wants it: a number of bytes, or null if no limit
 * is set. Written like `docker run --memory`: a number with k, m or g behind
 * it ("512m", "4g", "1.5g"), or plain bytes.
 */
export function memoryLimit(text) {
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(text);
  const bytes = match ? Math.round(Number(match[1]) * 1024 ** ' kmg'.indexOf(match[2].toLowerCase() || ' ')) : Number.NaN;
  if (!(bytes >= MIN_MEMORY_BYTES) || !Number.isSafeInteger(bytes)) {
    throw new Refused(`HARNESS_MEMORY in .env is "${text.slice(0, 40)}", which is not a memory limit. Write a size such as 4g or 512m (at least 6m), or leave it empty for no limit.`);
  }
  return bytes;
}

/** HARNESS_CPUS as Docker wants it: billionths of a processor, or null if no limit is set. Written like `docker run --cpus`: "2", "1.5". */
export function cpuLimit(text) {
  if (!text) return null;
  const cpus = /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  if (!(cpus >= 0.01 && cpus <= 1024)) {
    throw new Refused(`HARNESS_CPUS in .env is "${text.slice(0, 40)}", which is not a number of processors. Write a number such as 2 or 1.5, or leave it empty for no limit.`);
  }
  return Math.round(cpus * 1e9);
}

/** The harness container: the only kind of container this launcher can create for a caller's work. */
export function harnessSpec(config, { agentToken, repoPath, env = {}, cache = null }) {
  const memory = memoryLimit(config.memory);
  const cpus = cpuLimit(config.cpus);
  // The ticket the container is started for, so that it can be told from the others later.
  const ticket = /^[1-9]\d{0,14}$/.test(env.HARNESS_TICKET ?? '') ? env.HARNESS_TICKET : null;
  // And the pipeline step, when it is started for one of several that run side by side on that ticket.
  const step = ticket && /^\d{1,3}$/.test(env.HARNESS_STEP ?? '') ? env.HARNESS_STEP : null;
  const settings = Object.entries({ ...config.forwarded, ...env })
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`);
  return {
    Image: config.image,
    Entrypoint: ['python3', '-u', '/harness/harness.py'],
    Cmd: [],
    WorkingDir: '/tmp',
    ...(config.user ? { User: config.user } : {}),
    // HARNESS_CACHE_DIR tells the harness that a download cache is mounted, and where. Without the volume it is not
    // set: the folder exists in the image either way, and must not be mistaken for a cache.
    Env: [...settings, `BOTTHEBUILDER_URL=${config.boardUrl}`, `AGENT_NAME=${config.agentName}`, `AGENT_TOKEN=${agentToken}`, ...(cache ? ['HARNESS_CACHE_DIR=/cache'] : [])],
    Labels: { 'botthebuilder.role': 'harness', ...(ticket ? { 'botthebuilder.ticket': ticket } : {}), ...(step ? { 'botthebuilder.step': step } : {}) },
    HostConfig: {
      // cache: the name of the repository's cache volume, mounted where the harness looks for it.
      Binds: [`${repoPath}:/repo`, ...(cache ? [`${cache}:/cache`] : [])],
      NetworkMode: config.network,
      // Lets Aider reach an LLM server running on this computer (needed on Linux; Docker Desktop has it built in).
      ExtraHosts: ['host.docker.internal:host-gateway'],
      Init: true, // so that "stop" ends the harness promptly
      AutoRemove: false, // kept after exit so its exit code and logs can be read
      RestartPolicy: { Name: 'no' },
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      // What runs here is written by a model and by the project's own scripts. It may not use up the machine.
      PidsLimit: HARNESS_PIDS_LIMIT,
      // Swap set to the same amount means none on top: the limit is what it says.
      ...(memory ? { Memory: memory, MemorySwap: memory } : {}),
      ...(cpus ? { NanoCpus: cpus } : {}),
    },
  };
}

/**
 * The one-off container that creates a new repository: the launcher's own
 * image, no network, a read-only root, no privileges, and the projects folder
 * as its only mount. It runs CREATE_REPO_SCRIPT and nothing else.
 */
export function repoInitSpec(config, { image, hostDir, name }) {
  return {
    Image: image,
    Entrypoint: ['sh', '-euc', CREATE_REPO_SCRIPT],
    Cmd: [],
    WorkingDir: '/tmp',
    // Run as the same user as the harness, so that the harness can write to the new repository.
    ...(config.user ? { User: config.user } : {}),
    Env: [`REPO_NAME=${name}`, 'HOME=/tmp'],
    Labels: { 'botthebuilder.role': 'repo-init' },
    HostConfig: {
      Binds: [`${hostDir.replace(/\/+$/, '')}:/projects`],
      NetworkMode: 'none',
      AutoRemove: false, // kept until its exit code and output have been read
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': '' },
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
    },
  };
}

/**
 * The one-off container that merges a ticket's branch: like the one that
 * creates a repository, but its only mount is the one repository concerned.
 */
export function mergeSpec(config, { image, repoPath, ticket, base }) {
  return {
    Image: image,
    Entrypoint: ['sh', '-euc', MERGE_SCRIPT],
    Cmd: [],
    WorkingDir: '/tmp',
    ...(config.user ? { User: config.user } : {}),
    Env: [`TICKET_ID=${ticket}`, `WORK_BASE=${base}`, 'HOME=/tmp'],
    Labels: { 'botthebuilder.role': 'repo-merge' },
    HostConfig: {
      Binds: [`${repoPath}:/repo`],
      NetworkMode: 'none',
      AutoRemove: false,
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': '' },
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
    },
  };
}

/**
 * The one-off container that reads a ticket's diff: like the one that merges,
 * but the repository is mounted read-only, so it cannot change anything.
 */
export function diffSpec(config, { image, repoPath, ticket, base, builtOn = [], since = '' }) {
  const spec = mergeSpec(config, { image, repoPath, ticket, base });
  return {
    ...spec,
    Entrypoint: ['sh', '-euc', DIFF_SCRIPT],
    // BUILT_ON: the numbers of the tickets whose work the ticket was started on. SINCE: the commit to count from.
    Env: [...spec.Env, `BUILT_ON=${builtOn.join(' ')}`, `SINCE=${since}`],
    Labels: { 'botthebuilder.role': 'repo-diff' },
    HostConfig: { ...spec.HostConfig, Binds: [`${repoPath}:/repo:ro`] },
  };
}

/**
 * The one-off container that pushes a ticket's branch to GitHub, or asks
 * which GitHub repository the remote is. Unlike the other helpers it has a
 * network, because it has to reach GitHub; the repository is mounted
 * read-only, and the token is in its environment only for as long as it lives.
 */
export function pushSpec(config, { image, repoPath, ticket, base, token }) {
  const spec = mergeSpec(config, { image, repoPath, ticket: ticket ?? '', base });
  return {
    ...spec,
    Entrypoint: ['sh', '-euc', PUSH_SCRIPT],
    Env: [...spec.Env, `GITHUB_URL=${config.githubUrl ?? 'https://github.com'}`, ...(token ? [`GITHUB_TOKEN=${token}`] : []), 'GIT_TERMINAL_PROMPT=0'],
    Labels: { 'botthebuilder.role': 'repo-push' },
    HostConfig: { ...spec.HostConfig, Binds: [`${repoPath}:/repo:ro`], NetworkMode: 'bridge' },
  };
}

// ---------------------------------------------------------------------------
// Docker Engine API over the unix socket
// ---------------------------------------------------------------------------

/** Minimal Docker Engine API client. `request` resolves to { status, body: Buffer }. */
export function dockerClient(socketPath) {
  function request(method, path, { body, type = 'application/json' } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const headers = payload ? { 'Content-Type': type, 'Content-Length': payload.length } : {};
      const req = http.request({ socketPath, method, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  return { request };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function dockerMessage(response) {
  const text = response.body.toString().trim();
  return parseJson(text)?.message ?? (text || `HTTP ${response.status}`);
}

/**
 * The modules of the harness script, by their path beside it (`harness_lib/board.py`): the Python files of its
 * package and nothing else that lies in that folder, such as what Python leaves there when the script is run from
 * the repository.
 */
export function harnessModules(folder = join(import.meta.dirname, HARNESS_PACKAGE)) {
  const names = readdirSync(folder).filter((name) => name.endsWith('.py')).sort();
  return Object.fromEntries(names.map((name) => [`${HARNESS_PACKAGE}/${name}`, readFileSync(join(folder, name))]));
}

/** A tar archive holding one directory with one file, for the "put archive" API. */
export function tarWithFile(directory, name, content) {
  return tarWithFiles(directory, { [name]: content });
}

/**
 * A tar archive holding one directory with these files (`files`: content by path inside the directory), for the
 * "put archive" API. A path may lie in a folder below the directory; the folder gets an entry of its own first.
 */
export function tarWithFiles(directory, files) {
  function header(path, size, type, mode) {
    const block = Buffer.alloc(512);
    block.write(path, 0, 100);
    block.write(`${mode}\0`, 100, 8); // mode
    block.write('0000000\0', 108, 8); // uid
    block.write('0000000\0', 116, 8); // gid
    block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
    block.write('00000000000\0', 136, 12); // mtime
    block.write('        ', 148, 8); // checksum placeholder
    block.write(type, 156, 1);
    block.write('ustar\x0000', 257, 8);
    const sum = block.reduce((total, byte) => total + byte, 0);
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    return block;
  }
  const blocks = [header(`${directory}/`, 0, '5', '0000755')];
  const folders = new Set();
  for (const [name, content] of Object.entries(files)) {
    const steps = name.split('/');
    for (let depth = 1; depth < steps.length; depth += 1) {
      const folder = steps.slice(0, depth).join('/');
      if (!folders.has(folder)) blocks.push(header(`${directory}/${folder}/`, 0, '5', '0000755'));
      folders.add(folder);
    }
    const data = Buffer.from(content);
    const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
    blocks.push(header(`${directory}/${name}`, data.length, '0', '0000644'), data, padding);
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]); // the last: end of archive
}

/** Docker log streams are framed: 8-byte header (stream, 0, 0, 0, length), then the text. */
export function demuxLogs(buffer) {
  const parts = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset + 4);
    parts.push(buffer.subarray(offset + 8, offset + 8 + length));
    offset += 8 + length;
  }
  return Buffer.concat(parts).toString('utf8');
}

// ---------------------------------------------------------------------------
// The launcher
// ---------------------------------------------------------------------------

export function createLauncher({ docker, config, script = () => readFileSync(HARNESS_SCRIPT), modules = () => harnessModules(), selfId = hostname(), helperTimeout = (container) => HELPER_TIMEOUT_MS[container] }) {
  let projectsHostDir = config.projectsHostDir; // looked up once if not configured
  let self = null; // this launcher's own container, as Docker describes it (looked up once)
  // The one-off containers that are running, by name. Each kind has one fixed name, so there is one of a kind at
  // a time; different kinds do not wait for each other (a push that takes long does not keep a ticket's changes
  // from being read).
  const helpersBusy = new Set();
  const maxSlots = config.maxSlots ?? 1;
  // What the launcher itself knows about each slot, beyond what Docker reports.
  const slots = Array.from({ length: maxSlots }, () => ({
    starting: null, // promise while a start is in progress
    phase: '', // what that start is doing right now
    lastError: null, // why the last start failed
    stoppedOnRequest: false, // the current container was stopped through stop()
    ticket: null, // the ticket the start in progress is for
    step: null, // and the step, if it is one of several that run side by side
  }));

  const containerPath = (slot) => `/containers/${containerName(slot)}`;
  function assertSlot(slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= maxSlots) {
      throw new Refused(`slot must be a whole number from 0 to ${maxSlots - 1}: this installation runs at most ${maxSlots} harness container(s) at a time (HARNESS_MAX_PARALLEL).`);
    }
  }

  /**
   * The git repositories a caller may choose from: real directories (no
   * symlinks, no hidden ones) directly inside the mounted projects folder
   * that contain a `.git` directory.
   */
  function listRepos() {
    if (!existsSync(config.projectsMount)) return [];
    return readdirSync(config.projectsMount, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.includes(':'))
      .filter((entry) => lstatSync(join(config.projectsMount, entry.name, '.git'), { throwIfNoEntry: false })?.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en'));
  }

  /** This launcher's own container as Docker describes it, or null outside a container. */
  async function selfInfo() {
    if (self) return self;
    const res = await docker.request('GET', `/containers/${selfId}/json`);
    if (res.status === 200) self = JSON.parse(res.body.toString());
    return self;
  }

  /** The projects folder's path on the host: configured, or read from this container's own mounts. */
  async function hostProjectsDir() {
    if (projectsHostDir || !existsSync(config.projectsMount)) return projectsHostDir;
    const me = await selfInfo();
    if (!me) return '';
    const declared = (me.HostConfig?.Mounts ?? []).find((mount) => mount.Target === config.projectsMount)?.Source;
    const bound = (me.HostConfig?.Binds ?? []).map((bind) => bind.split(':')).find((parts) => parts[1] === config.projectsMount)?.[0];
    const mounted = (me.Mounts ?? []).find((mount) => mount.Destination === config.projectsMount)?.Source;
    projectsHostDir = declared ?? bound ?? mounted ?? '';
    return projectsHostDir;
  }

  /** What the settings dialog needs to offer a choice of repository. */
  async function repos() {
    return { projects_dir: (await hostProjectsDir()) || null, repos: listRepos(), default_repo: config.repo || null };
  }

  /**
   * Creates a new, empty git repository (one commit with a README, on branch
   * main) directly inside the projects folder. The work is done by a one-off
   * container, because the launcher's own mount of that folder is read-only
   * and the files must belong to the user the harness runs as. Only a name
   * that does not exist yet is accepted. Returns the new list of repositories.
   */
  async function createRepo(name) {
    if (typeof name !== 'string' || !NEW_REPO_NAME.test(name)) {
      throw new Refused('A repository name has 1 to 64 letters, digits, dots, hyphens or underscores and starts with a letter or digit.');
    }
    if (!existsSync(config.projectsMount)) throw new Refused('The projects folder is not available to the launcher.');
    if (lstatSync(join(config.projectsMount, name), { throwIfNoEntry: false })) throw new Refused(`"${name}" already exists in the projects folder.`);
    const hostDir = await hostProjectsDir();
    if (!hostDir) throw new Refused('The projects folder is not available to the launcher.');
    const image = await helperImage();
    const { exitCode, output } = await runHelper(REPO_INIT_CONTAINER, repoInitSpec(config, { image, hostDir, name }), { what: 'Creating the repository' });
    if (exitCode !== 0) {
      throw new Refused(`The repository could not be created: ${output || `exit code ${exitCode}`}. If this is a permission problem, set HARNESS_USER to the uid:gid that owns the projects folder.`);
    }
    return repos();
  }

  /** The image for one-off containers: configured, or the one this launcher runs in. */
  async function helperImage() {
    const image = config.helperImage || (await selfInfo())?.Config?.Image;
    if (!image) throw new Refused('The launcher cannot tell which image to use for its helper container. Set HARNESS_HELPER_IMAGE.');
    return image;
  }

  /**
   * Runs one one-off container to the end and returns its exit code and
   * output. It is removed afterwards. `what` names the operation in words,
   * for the message when it does not finish: a container that takes longer
   * than its kind may (helperTimeout) is stopped and removed like one that
   * ended, so that the operation is over, refused, and can be asked for again.
   */
  async function runHelper(container, spec, { tail = 40, what = 'The operation' } = {}) {
    if (helpersBusy.has(container)) throw new Refused('The launcher is busy with another operation of this kind. Try again in a moment.');
    helpersBusy.add(container);
    const path = `/containers/${container}`;
    let timer;
    try {
      await docker.request('DELETE', `${path}?force=true`);
      const created = await docker.request('POST', `/containers/create?name=${container}`, { body: spec });
      if (created.status !== 201) throw new Error(`Could not create the helper container: ${dockerMessage(created)}`);
      const started = await docker.request('POST', `${path}/start`);
      if (started.status !== 204) throw new Error(`Could not start the helper container: ${dockerMessage(started)}`);
      const limit = helperTimeout(container);
      const ended = docker.request('POST', `${path}/wait`);
      ended.catch(() => {}); // if the time runs out first, how this request ends (the container is removed under it) is nobody's concern
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, limit, null);
      });
      const waited = await Promise.race([ended, late]);
      // What it printed until then is not passed on: it was cut off anywhere, and for a push it has not been looked through for credentials.
      if (waited === null) throw new Refused(`${what} did not finish within ${limit / 1000} seconds and was stopped. Nothing is held up by it; try again.`);
      const exitCode = parseJson(waited.body.toString())?.StatusCode;
      const output = demuxLogs((await docker.request('GET', `${path}/logs?stdout=1&stderr=1&tail=${tail}`)).body).trim();
      return { exitCode, output };
    } finally {
      clearTimeout(timer);
      // Removing with force also kills a container that is still running.
      await docker.request('DELETE', `${path}?force=true`).catch(() => {});
      helpersBusy.delete(container);
    }
  }

  /**
   * Merges the branch of one ticket into the base branch of a repository, so
   * that approved work ends up where the human looks for it. The caller names
   * the repository (as for a start), the ticket by number and optionally the
   * base branch; the branch to merge is always that ticket's own botthebuilder/ branch.
   * Returns { merged, branch, base }; merged is false if the ticket has no
   * branch (nothing to deliver, or already delivered and removed).
   */
  async function mergeTicket({ repo, ticket, base = '' } = {}) {
    if (!Number.isInteger(ticket) || ticket < 1) throw new Refused('ticket must be the number of a ticket');
    if (typeof base !== 'string' || (base !== '' && !/^[A-Za-z0-9][\w./-]{0,199}$/.test(base))) throw new Refused('base must be a branch name');
    const repoPath = await resolveRepo(repo);
    const image = await helperImage();
    const { exitCode, output } = await runHelper(REPO_MERGE_CONTAINER, mergeSpec(config, { image, repoPath, ticket, base }), { what: 'The merge' });
    // Exit code 6: the branch conflicts with the base branch. The caller is told, because that is something an agent can put right.
    if (exitCode !== 0) throw Object.assign(new Refused(output || `The merge failed with exit code ${exitCode}.`), { conflict: exitCode === 6 });
    const result = output.split('\n').at(-1).match(/^RESULT: merged (.+) into (.+)$/);
    return result ? { merged: true, branch: result[1], base: result[2] } : { merged: false, branch: null, base: base || null };
  }

  /**
   * What the branch of one ticket changes: its own work, compared with the
   * base branch and with the work of the tickets it was built on. The
   * caller names the repository, the ticket and optionally the base branch,
   * exactly as for a merge; \`built_on\` are the numbers of those tickets
   * (their branches are found by number, like the ticket's own) and \`since\`
   * a commit to count from instead (see DIFF_SCRIPT). Returns { found: false }
   * if the ticket has no branch, else { found, branch, base, files: [{ path,
   * added, removed }], patch, truncated, since, notes }; added and removed
   * are null for a binary file, \`since\` says whether the diff is counted
   * from that commit, and \`notes\` what else there is to know about it.
   */
  async function diffTicket({ repo, ticket, base = '', built_on: builtOn = [], since = '' } = {}) {
    if (!Number.isInteger(ticket) || ticket < 1) throw new Refused('ticket must be the number of a ticket');
    if (typeof base !== 'string' || (base !== '' && !/^[A-Za-z0-9][\w./-]{0,199}$/.test(base))) throw new Refused('base must be a branch name');
    if (!Array.isArray(builtOn) || builtOn.length > MAX_BUILT_ON || builtOn.some((id) => !Number.isInteger(id) || id < 1)) throw new Refused(`built_on must be a list of at most ${MAX_BUILT_ON} ticket numbers`);
    if (typeof since !== 'string' || (since !== '' && !COMMIT_ID.test(since))) throw new Refused('since must be the full id of a commit');
    const repoPath = await resolveRepo(repo);
    const image = await helperImage();
    const { exitCode, output } = await runHelper(REPO_DIFF_CONTAINER, diffSpec(config, { image, repoPath, ticket, base, builtOn, since }), { tail: 'all', what: 'Reading the changes' });
    if (exitCode !== 0) throw new Refused(output.slice(-2000) || `Reading the changes failed with exit code ${exitCode}.`);
    const result = output.match(/^RESULT: diff (.+) against (.+)$/m);
    if (!result) return { found: false, branch: null, base: base || null, files: [], patch: '', truncated: false, since: false, notes: [] };
    const rest = output.slice(result.index + result[0].length + 1);
    const split = rest.match(/^PATCH:$/m);
    const stats = split ? rest.slice(0, split.index) : rest;
    const patch = split ? rest.slice(split.index + split[0].length + 1) : '';
    const count = (value) => (/^\d+$/.test(value) ? Number(value) : null);
    const files = stats
      .split('\n')
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length >= 3)
      .map(([added, removed, ...path]) => ({ path: path.join('\t'), added: count(added), removed: count(removed) }));
    const notes = [...stats.matchAll(/^NOTE: (\S+)$/gm)].map((match) => match[1]);
    return { found: true, branch: result[1], base: result[2], files, patch, truncated: Buffer.byteLength(patch) >= MAX_DIFF_BYTES - 4, since: notes.includes('since'), notes: notes.filter((note) => note !== 'since') };
  }

  /**
   * Pushes the branch of one ticket to the repository's remote \`origin\` on
   * GitHub, with the token the caller supplies, so that a pull request can be
   * opened for it. Without a ticket nothing is pushed and no token is
   * needed: the answer only says which GitHub repository the remote is.
   * Returns { remote: "owner/name", pushed, branch, base, commit }.
   */
  async function pushTicket({ repo, ticket, base = '', token } = {}) {
    const asking = ticket === undefined || ticket === null;
    if (!asking && (!Number.isInteger(ticket) || ticket < 1)) throw new Refused('ticket must be the number of a ticket');
    if (typeof base !== 'string' || (base !== '' && !/^[A-Za-z0-9][\w./-]{0,199}$/.test(base))) throw new Refused('base must be a branch name');
    if (!asking && (typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token))) throw new Refused('token is required: a GitHub token that may push to the repository');
    const repoPath = await resolveRepo(repo);
    const image = await helperImage();
    const { exitCode, output } = await runHelper(REPO_PUSH_CONTAINER, pushSpec(config, { image, repoPath, ticket: asking ? null : ticket, base, token: asking ? null : token }), { what: 'The push' });
    // What git printed may quote the address it pushed to; the token is not in it, but nothing of a URL's credentials would be passed on either.
    const said = output.replace(/\/\/[^/@\s]+@/g, '//');
    if (exitCode !== 0) throw new Refused(said.slice(-1500) || `The push failed with exit code ${exitCode}.`);
    const last = said.split('\n').at(-1);
    const pushed = last.match(/^RESULT: pushed (\S+) (\S+) ([0-9a-f]{7,64}) (\S+\/\S+)$/);
    if (pushed) return { remote: pushed[4], pushed: true, branch: pushed[1], base: pushed[2], commit: pushed[3] };
    const other = last.match(/^RESULT: (?:remote|nothing) (\S+\/\S+)$/);
    if (!other) throw new Refused(said.slice(-1500) || 'The push helper gave no result.');
    return { remote: other[1], pushed: false, branch: null, base: base || null, commit: null };
  }

  /**
   * Turns the caller's choice into the host path to mount. A caller can only
   * name a repository from listRepos(); with no name, the repository pinned in
   * the launcher's own configuration is used.
   */
  async function resolveRepo(name) {
    if (name === undefined || name === null || name === '') {
      if (config.repo) return config.repo;
      throw new Refused('This ticket has no project, and no repository is pinned with HARNESS_REPO, so there is no folder to work in.');
    }
    if (typeof name !== 'string' || !listRepos().includes(name)) {
      throw new Refused(`"${String(name).slice(0, 100)}" is not a git repository directly inside the projects folder.`);
    }
    const hostDir = await hostProjectsDir();
    if (!hostDir) throw new Refused('The projects folder is not available to the launcher.');
    return `${hostDir.replace(/\/+$/, '')}/${name}`;
  }

  /**
   * One slot. state: idle | starting | running | exited
   * (idle = the slot has no harness container; exited keeps exit_code for the caller).
   */
  async function slotStatus(slot) {
    const own = slots[slot];
    const base = {
      slot,
      state: 'idle',
      repo: null, // host path mounted into the current or last harness container of this slot
      ticket: null, // the ticket that container was started for
      step: null, // and the pipeline step, if it is one of several that run side by side on that ticket
      exit_code: null,
      started_at: null,
      finished_at: null,
      stopped: false,
      detail: own.lastError,
    };
    if (own.starting) return { ...base, state: 'starting', ticket: own.ticket, step: own.step, detail: own.phase };
    const res = await docker.request('GET', `${containerPath(slot)}/json`);
    if (res.status === 404) return base;
    if (res.status !== 200) throw new Error(`Docker: ${dockerMessage(res)}`);
    const { State, HostConfig, Config } = JSON.parse(res.body.toString());
    base.repo = HostConfig?.Binds?.[0]?.replace(/:\/repo$/, '') ?? null;
    base.ticket = Number(Config?.Labels?.['botthebuilder.ticket']) || null;
    base.step = /^\d+$/.test(Config?.Labels?.['botthebuilder.step'] ?? '') ? Number(Config.Labels['botthebuilder.step']) : null;
    if (State.Running) return { ...base, state: 'running', started_at: State.StartedAt, detail: null };
    if (State.Status === 'created') return { ...base, detail: own.lastError };
    return {
      ...base,
      state: 'exited',
      exit_code: State.ExitCode,
      started_at: State.StartedAt,
      finished_at: State.FinishedAt,
      stopped: own.stoppedOnRequest,
      detail: State.Error || null,
    };
  }

  /**
   * Everything about the harness: what is the same for all containers, the
   * first slot's state at the top level (which is all there is with one
   * container), and every slot under `slots`.
   */
  async function status() {
    const all = await Promise.all(slots.map((own, slot) => slotStatus(slot)));
    const { slot, ticket, ...first } = all[0];
    return {
      ...first,
      image: config.image,
      agent: config.agentName,
      default_repo: config.repo || null, // repository pinned in the launcher's configuration
      env_names: Object.keys(config.forwarded), // settings the host's .env already provides (names only)
      max_slots: maxSlots,
      slots: all,
    };
  }

  async function pullImage(own) {
    own.phase = `pulling image ${config.image} (this can take several minutes the first time)`;
    // Without an explicit tag Docker would pull every tag of the repository.
    const tagged = /:[^/]+$/.test(config.image) || config.image.includes('@') ? config.image : `${config.image}:latest`;
    const res = await docker.request('POST', `/images/create?fromImage=${encodeURIComponent(tagged)}`);
    if (res.status !== 200) throw new Error(`Could not pull ${tagged}: ${dockerMessage(res)}`);
    // The pull reports progress as JSON lines; a failure is a line with an "error" field.
    const failure = res.body.toString().split('\n').map(parseJson).find((line) => line?.error);
    if (failure) throw new Error(`Could not pull ${tagged}: ${failure.error}`);
  }

  async function launch(slot, settings) {
    const own = slots[slot];
    const path = containerPath(slot);
    own.phase = 'removing the previous harness container';
    const removed = await docker.request('DELETE', `${path}?force=true`);
    if (![204, 404].includes(removed.status)) throw new Error(`Docker: ${dockerMessage(removed)}`);

    own.phase = 'creating the harness container';
    const create = () => docker.request('POST', `/containers/create?name=${containerName(slot)}`, { body: harnessSpec(config, settings) });
    let created = await create();
    if (created.status === 404) {
      // An image that is built here cannot be pulled from anywhere, and must not be looked for on a registry.
      if (config.image === LOCAL_HARNESS_IMAGE) {
        throw new Error(`The harness image ${LOCAL_HARNESS_IMAGE} has not been built yet. Run "docker compose up -d --build" in the BotTheBuilder folder.`);
      }
      await pullImage(own);
      own.phase = 'creating the harness container';
      created = await create();
    }
    if (created.status !== 201) throw new Error(`Could not create the harness container: ${dockerMessage(created)}`);

    // The script and its modules, as they lie in the repository: /harness/harness.py and /harness/harness_lib/*.py.
    const copied = await docker.request('PUT', `${path}/archive?path=/`, { body: tarWithFiles('harness', { 'harness.py': script(), ...modules() }), type: 'application/x-tar' });
    if (copied.status !== 200) throw new Error(`Could not copy the harness into the container: ${dockerMessage(copied)}`);

    own.phase = 'starting the harness container';
    const started = await docker.request('POST', `${path}/start`);
    if (![204, 304].includes(started.status)) throw new Error(`Could not start the harness container: ${dockerMessage(started)}`);
  }

  /**
   * Starts a harness in `slot` unless one is already running or starting
   * there. Returns the status. Throws Refused if the request names a
   * repository, a setting or a slot the launcher does not allow, or a ticket
   * that another harness container is working on already (unless each of
   * them is told a step of its own: HARNESS_STEP).
   */
  async function start({ agentToken, repo, env, slot = 0, cache = false } = {}) {
    if (typeof agentToken !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(agentToken)) throw new Refused('agent_token is required');
    assertSlot(slot);
    if (typeof cache !== 'boolean') throw new Refused('cache must be true or false');
    // The caller only says yes or no; which volume it is follows from the repository.
    const settings = { agentToken, env: callerEnv(env), repoPath: await resolveRepo(repo), cache: cache ? cacheVolume(repo) : null };
    const current = await status();
    if (['running', 'starting'].includes(current.slots[slot].state)) return current;
    const labels = harnessSpec(config, settings).Labels;
    const ticket = Number(labels['botthebuilder.ticket']) || null;
    const step = labels['botthebuilder.step'] === undefined ? null : Number(labels['botthebuilder.step']);
    // One piece of work is never done by two containers at once. A ticket is one piece of work, unless its
    // containers are each told a different step: steps that run side by side are a piece of work each.
    const same = (other) => other.ticket === ticket && (step === null || (other.step ?? null) === null || other.step === step);
    if (ticket !== null && current.slots.some((other) => same(other) && ['running', 'starting'].includes(other.state))) {
      throw new Refused(step === null ? `Ticket #${ticket} is already being worked on by another harness container.` : `Step ${step + 1} of ticket #${ticket} is already being worked on by another harness container.`);
    }
    const own = slots[slot];
    own.lastError = null;
    own.stoppedOnRequest = false;
    own.ticket = ticket;
    own.step = step;
    own.starting = launch(slot, settings)
      .catch((err) => {
        own.lastError = err.message;
        console.error(`start failed: ${err.message}`);
      })
      .finally(() => {
        own.starting = null;
        own.phase = '';
      });
    return status();
  }

  /** Stops every harness container that is running. */
  /** Stops the harness containers: all of them, or only the one in slot `only` (one that hangs, while the others are at work). */
  async function stop(only = null) {
    if (only !== null) assertSlot(only);
    await Promise.all(
      slots.map(async (own, slot) => {
        if (only !== null && slot !== only) return;
        if (own.starting) await own.starting;
        const res = await docker.request('POST', `${containerPath(slot)}/stop?t=10`);
        if (res.status === 204) own.stoppedOnRequest = true;
        else if (![304, 404].includes(res.status)) throw new Error(`Docker: ${dockerMessage(res)}`);
      }),
    );
    return status();
  }

  async function logs(tail = 200, slot = 0) {
    assertSlot(slot);
    const lines = Math.min(Math.max(Number.parseInt(tail, 10) || 200, 1), 5000);
    const res = await docker.request('GET', `${containerPath(slot)}/logs?stdout=1&stderr=1&tail=${lines}`);
    if (res.status === 404) return '';
    if (res.status !== 200) throw new Error(`Docker: ${dockerMessage(res)}`);
    return demuxLogs(res.body);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return parseJson(Buffer.concat(chunks).toString()) ?? {};
  }

  /** HTTP interface for botthebuilder: GET /status, GET /repos, POST /repos, POST /merge, POST /diff, POST /push, POST /start, POST /stop, GET /logs, GET /healthz. */
  async function handle(req, res) {
    const url = new URL(req.url, 'http://launcher');
    const route = `${req.method} ${url.pathname}`;
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    try {
      if (route === 'GET /healthz') return json(200, { ok: true });
      if (route === 'GET /status') return json(200, await status());
      if (route === 'GET /repos') return json(200, await repos());
      if (route === 'POST /repos') return json(201, await createRepo((await readBody(req)).name));
      if (route === 'POST /merge') return json(200, await mergeTicket(await readBody(req)));
      if (route === 'POST /diff') return json(200, await diffTicket(await readBody(req)));
      if (route === 'POST /push') return json(200, await pushTicket(await readBody(req)));
      if (route === 'POST /stop') return json(200, await stop((await readBody(req)).slot ?? null));
      if (route === 'GET /logs') {
        const slot = url.searchParams.has('slot') ? Number(url.searchParams.get('slot')) : 0;
        return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(await logs(url.searchParams.get('tail') ?? undefined, slot));
      }
      if (route === 'POST /start') {
        const body = await readBody(req);
        return json(200, await start({ agentToken: body.agent_token, repo: body.repo, env: body.env, slot: body.slot ?? 0, cache: body.cache ?? false }));
      }
      return json(404, { error: `Not found: ${route}` });
    } catch (err) {
      return json(err instanceof Refused ? 400 : 500, { error: err.message, ...(err.conflict ? { conflict: true } : {}) });
    }
  }

  return { status, repos, createRepo, mergeTicket, diffTicket, pushTicket, start, stop, logs, handle };
}

// ---------------------------------------------------------------------------
// Startup (only when run directly: `node launcher.js`)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8001);
  const socketPath = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
  const config = readConfig();
  const launcher = createLauncher({ docker: dockerClient(socketPath), config });

  const server = http.createServer(launcher.handle).listen(port, host, () => {
    console.log(`harness launcher listening on http://${host}:${port} (docker: ${socketPath})`);
    console.log(`harness: image ${config.image}, at most ${config.maxSlots} at a time, network ${config.network}, projects folder mounted at ${config.projectsMount}${config.repo ? `, pinned repository ${config.repo}` : ''}`);
    try {
      console.log(`harness limits: ${HARNESS_PIDS_LIMIT} processes, memory ${memoryLimit(config.memory) === null ? 'not limited' : config.memory}, processors ${cpuLimit(config.cpus) === null ? 'not limited' : config.cpus}`);
    } catch (err) {
      // Said here as well, because this is where somebody who just edited .env looks. Every start is refused with the same words.
      console.error(`No harness container will be started: ${err.message}`);
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
}
