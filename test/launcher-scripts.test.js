// The scripts the launcher runs in one-off containers (create, merge, push, diff), here against real git.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { CREATE_REPO_SCRIPT, DIFF_SCRIPT, MERGE_SCRIPT, PUSH_SCRIPT } from '../launcher.js';
import { hasGit } from './helpers.js';

test('the script that creates a repository makes a clean one with a first commit, and refuses an existing name', { skip: !hasGit ? 'needs git' : false }, (t) => {
  const projects = mkdtempSync(join(tmpdir(), 'btb-newrepo-'));
  t.after(() => rmSync(projects, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: projects, GIT_CONFIG_GLOBAL: join(projects, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', PROJECTS_DIR: projects };
  const run = (name) => spawnSync('sh', ['-euc', CREATE_REPO_SCRIPT], { env: { ...env, REPO_NAME: name }, encoding: 'utf8' });
  const git = (repo, ...args) => execFileSync('git', args, { cwd: join(projects, repo), env, encoding: 'utf8' }).trim();

  const first = run('my-new-project');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(projects, 'my-new-project', 'README.md'), 'utf8'), '# my-new-project\n');
  assert.equal(git('my-new-project', 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git('my-new-project', 'log', '--format=%an <%ae>: %s'), 'BotTheBuilder <botthebuilder@localhost>: Initial commit');
  assert.equal(git('my-new-project', 'status', '--porcelain'), '', 'a clean working tree');
  assert.equal(git('my-new-project', 'ls-files'), 'README.md');

  // An existing folder is never touched, whatever is in it.
  mkdirSync(join(projects, 'precious'));
  writeFileSync(join(projects, 'precious', 'notes.txt'), 'keep me');
  for (const name of ['my-new-project', 'precious']) {
    const again = run(name);
    assert.notEqual(again.status, 0, `${name} must be refused`);
    assert.match(again.stderr, /File exists|cannot create directory/);
  }
  assert.equal(readFileSync(join(projects, 'precious', 'notes.txt'), 'utf8'), 'keep me');
  assert.equal(existsSync(join(projects, 'precious', '.git')), false);
  assert.equal(git('my-new-project', 'rev-list', '--count', 'HEAD'), '1');
});

test('the merge script delivers a ticket branch safely in every situation', { skip: !hasGit ? 'needs git' : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'btb-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  let count = 0;
  /** A repository with `main` (one commit) and a ticket branch botthebuilder/7-feature that adds feature.txt. */
  const makeRepo = () => {
    const repo = join(root, `repo-${++count}`);
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
    writeFileSync(join(repo, 'README.md'), '# Project\n');
    git('init', '--quiet', '-b', 'main');
    git('config', 'user.name', 'Test Human');
    git('config', 'user.email', 'human@example.test');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'initial');
    git('checkout', '--quiet', '-b', 'botthebuilder/7-feature');
    writeFileSync(join(repo, 'feature.txt'), 'the feature\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'feat: the feature');
    git('checkout', '--quiet', 'main');
    return { repo, git, has: (file) => existsSync(join(repo, file)) };
  };
  const merge = (repo, ticket = 7, base = '') => spawnSync('sh', ['-euc', MERGE_SCRIPT], { env: { ...env, REPO_DIR: repo, TICKET_ID: String(ticket), WORK_BASE: base }, encoding: 'utf8' });
  const lastLine = (run) => run.stdout.trim().split('\n').at(-1);

  // 1. The usual case: the human is on main. The files appear in the folder; the branch is tidied away.
  let r = makeRepo();
  assert.equal(r.has('feature.txt'), false);
  let run = merge(r.repo);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(lastLine(run), 'RESULT: merged botthebuilder/7-feature into main');
  assert.equal(r.has('feature.txt'), true, 'the file is in the working folder now');
  assert.deepEqual([r.git('status', '--porcelain'), r.git('branch', '--format=%(refname:short)'), r.git('log', '--format=%s', '-1')], ['', 'main', 'feat: the feature']);
  assert.equal(lastLine(merge(r.repo)), 'RESULT: nothing', 'a second time there is nothing left to merge');

  // 2. main has moved on meanwhile: a real merge, keeping both.
  r = makeRepo();
  writeFileSync(join(r.repo, 'other.txt'), 'human work\n');
  r.git('add', '-A');
  r.git('commit', '--quiet', '-m', 'human: other work');
  run = merge(r.repo);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual([r.has('feature.txt'), r.has('other.txt'), r.git('log', '--format=%an: %s', '-1')], [true, true, "Test Human: Merge branch 'botthebuilder/7-feature'"]);

  // 3. The human has uncommitted work that the merge would overwrite: refused, and nothing is touched.
  r = makeRepo();
  writeFileSync(join(r.repo, 'feature.txt'), 'my own unsaved notes\n');
  const mainBefore = r.git('rev-parse', 'main');
  run = merge(r.repo);
  assert.equal(run.status, 5);
  assert.match(run.stdout, /could not be merged into main \(see above\)\. Nothing was changed\./);
  assert.deepEqual([readFileSync(join(r.repo, 'feature.txt'), 'utf8'), r.git('rev-parse', 'main'), r.git('branch', '--list', 'botthebuilder/7-feature').trim()], ['my own unsaved notes\n', mainBefore, 'botthebuilder/7-feature']);

  // 4. A conflict with committed work on main: refused, the merge is rolled back.
  r = makeRepo();
  writeFileSync(join(r.repo, 'feature.txt'), 'a different feature\n');
  r.git('add', '-A');
  r.git('commit', '--quiet', '-m', 'human: conflicting');
  const conflictMain = r.git('rev-parse', 'main');
  run = merge(r.repo);
  assert.equal(run.status, 6, 'a conflict has its own exit code: it is the one failure an agent can put right');
  assert.equal(lastLine(run), 'The branch botthebuilder/7-feature conflicts with main in: feature.txt. Nothing was changed.');
  assert.deepEqual([r.git('rev-parse', 'main'), r.git('status', '--porcelain'), readFileSync(join(r.repo, 'feature.txt'), 'utf8')], [conflictMain, '', 'a different feature\n']);

  // 5. The human is on another branch: main is updated behind the scenes, their folder is left alone.
  r = makeRepo();
  r.git('checkout', '--quiet', '-b', 'wip');
  run = merge(r.repo, 7, 'main');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(lastLine(run), 'RESULT: merged botthebuilder/7-feature into main');
  assert.deepEqual([r.has('feature.txt'), r.git('rev-parse', '--abbrev-ref', 'HEAD'), r.git('ls-tree', '-r', '--name-only', 'main')], [false, 'wip', 'README.md\nfeature.txt']);

  // 6. Same, but main has diverged: a merge commit is made without any checkout.
  r = makeRepo();
  writeFileSync(join(r.repo, 'other.txt'), 'human work\n');
  r.git('add', '-A');
  r.git('commit', '--quiet', '-m', 'human: other work');
  r.git('checkout', '--quiet', '-b', 'wip');
  run = merge(r.repo, 7, 'main');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual([r.git('ls-tree', '-r', '--name-only', 'main'), r.git('log', '--format=%an: %s (%p)', '-1', 'main').replace(/\(.*\)/, (p) => `(${p.split(' ').length} parents)`)], ['README.md\nfeature.txt\nother.txt', "Test Human: Merge branch 'botthebuilder/7-feature' into main (2 parents)"]);
  assert.equal(r.git('status', '--porcelain'), '');

  // 7. Same, with a conflict: refused, main unchanged.
  r = makeRepo();
  writeFileSync(join(r.repo, 'feature.txt'), 'a different feature\n');
  r.git('add', '-A');
  r.git('commit', '--quiet', '-m', 'human: conflicting');
  r.git('checkout', '--quiet', '-b', 'wip');
  const untouched = r.git('rev-parse', 'main');
  run = merge(r.repo, 7, 'main');
  assert.equal(run.status, 6);
  assert.equal(lastLine(run), 'The branch botthebuilder/7-feature conflicts with main in: feature.txt. Nothing was changed.');
  assert.equal(r.git('rev-parse', 'main'), untouched);

  // 8. The human is looking at the ticket's branch itself: main gets the work, the branch stays for them.
  r = makeRepo();
  r.git('checkout', '--quiet', 'botthebuilder/7-feature');
  run = merge(r.repo, 7, 'main');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual([r.git('rev-parse', 'main') === r.git('rev-parse', 'botthebuilder/7-feature'), r.git('rev-parse', '--abbrev-ref', 'HEAD')], [true, 'botthebuilder/7-feature']);

  // 9. Only this ticket's branch is ever merged, whatever else exists.
  r = makeRepo();
  r.git('branch', 'botthebuilder/70-other-ticket');
  r.git('branch', 'botthebuilder/17-another');
  r.git('branch', 'feature/7-not-a-ticket-branch');
  assert.equal(lastLine(merge(r.repo, 1)), 'RESULT: nothing', 'ticket 1 has no branch; botthebuilder/17-... is not it');
  assert.equal(lastLine(merge(r.repo, 700)), 'RESULT: nothing', 'nor is botthebuilder/70-... the branch of ticket 700');
  assert.equal(r.has('feature.txt'), false);
  assert.equal(lastLine(merge(r.repo, 7)), 'RESULT: merged botthebuilder/7-feature into main');
  assert.deepEqual(r.git('branch', '--format=%(refname:short)').split('\n').sort(), ['botthebuilder/17-another', 'botthebuilder/70-other-ticket', 'feature/7-not-a-ticket-branch', 'main'], 'the other branches are left alone');

  // 10. A base branch that does not exist, and a repository that is on no branch.
  r = makeRepo();
  run = merge(r.repo, 7, 'release');
  assert.equal(run.status, 3);
  assert.match(run.stdout, /The base branch 'release' does not exist/);
  r.git('checkout', '--quiet', '--detach');
  run = merge(r.repo, 7, '');
  assert.equal(run.status, 3);
  assert.match(run.stdout, /not on a branch/);

  // 11. Hooks that code in a harness container planted in the repository are not run by the merge, wherever they lie.
  for (const checkedOut of ['main', 'wip']) {
    r = makeRepo();
    if (checkedOut === 'wip') r.git('checkout', '--quiet', '-b', 'wip');
    const elsewhere = join(r.repo, '.git', 'planted');
    mkdirSync(elsewhere);
    for (const dir of [join(r.repo, '.git', 'hooks'), elsewhere]) {
      for (const hook of ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-commit', 'reference-transaction', 'post-checkout']) {
        writeFileSync(join(dir, hook), `#!/bin/sh\necho "${hook}" >> "${join(r.repo, 'hooks-ran')}"\n`, { mode: 0o755 });
      }
    }
    if (checkedOut === 'wip') r.git('config', 'core.hooksPath', elsewhere);
    run = merge(r.repo, 7, 'main');
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual([lastLine(run), r.has('hooks-ran')], ['RESULT: merged botthebuilder/7-feature into main', false], `no hook ran (on ${checkedOut})`);
  }

  // 12. The human has a ticket's branch checked out to try the work, and no base branch is set. A ticket's branch is
  // never taken as the base: the work goes to main, or to master, and not "into itself".
  r = makeRepo();
  r.git('checkout', '--quiet', 'botthebuilder/7-feature');
  run = merge(r.repo);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(lastLine(run), 'RESULT: merged botthebuilder/7-feature into main');
  assert.deepEqual([r.git('ls-tree', '-r', '--name-only', 'main'), r.git('rev-parse', '--abbrev-ref', 'HEAD')], ['README.md\nfeature.txt', 'botthebuilder/7-feature']);
  r = makeRepo();
  r.git('checkout', '--quiet', '-b', 'botthebuilder/8-another-ticket');
  assert.equal(lastLine(merge(r.repo)), 'RESULT: merged botthebuilder/7-feature into main', 'nor the branch of another ticket');
  assert.equal(r.git('rev-list', '--count', 'main..botthebuilder/8-another-ticket'), '0', 'which got nothing merged into it');
  r = makeRepo();
  r.git('branch', '-m', 'main', 'master');
  r.git('checkout', '--quiet', 'botthebuilder/7-feature');
  assert.equal(lastLine(merge(r.repo)), 'RESULT: merged botthebuilder/7-feature into master');
  r = makeRepo();
  r.git('branch', '-m', 'main', 'trunk');
  r.git('checkout', '--quiet', 'botthebuilder/7-feature');
  const trunk = r.git('rev-parse', 'trunk');
  run = merge(r.repo);
  assert.equal(run.status, 3);
  assert.match(run.stdout, /has a ticket's branch checked out, and has neither a branch main nor a branch master to take as the base branch instead\. Set the base branch in Settings\./);
  assert.deepEqual([r.git('rev-parse', 'trunk'), r.git('branch', '--list', 'botthebuilder/7-feature').trim()], [trunk, '* botthebuilder/7-feature'], 'nothing was changed');
  assert.equal(lastLine(merge(r.repo, 7, 'trunk')), 'RESULT: merged botthebuilder/7-feature into trunk', 'with the base branch set, that is the one');

  // 13. Two branches for one ticket (an older version started a second one when the ticket was renamed): it does not
  // pick one, since the wrong one would be recorded as the ticket's delivered work.
  r = makeRepo();
  r.git('branch', 'botthebuilder/7-a-new-title', 'main');
  const twoBefore = r.git('for-each-ref', '--format=%(refname) %(objectname)');
  run = merge(r.repo);
  assert.equal(run.status, 3);
  assert.equal(lastLine(run), 'Ticket #7 has more than one branch in the repository (botthebuilder/7-a-new-title botthebuilder/7-feature), so it is not clear which one holds its work. Delete the ones that do not (git branch -D <name>), then try again.');
  assert.equal(r.git('for-each-ref', '--format=%(refname) %(objectname)'), twoBefore, 'nothing was changed');
  r.git('branch', '-D', 'botthebuilder/7-a-new-title');
  assert.equal(lastLine(merge(r.repo)), 'RESULT: merged botthebuilder/7-feature into main');
  // The plain name without a title counts as a branch of the ticket too.
  r = makeRepo();
  r.git('branch', 'botthebuilder/7', 'main');
  assert.match(lastLine(merge(r.repo)), /^Ticket #7 has more than one branch in the repository \(botthebuilder\/7 botthebuilder\/7-feature\)/);

  // 14. The script is not alone in the repository. Here a stand-in in front of git lets something else happen at
  // a chosen moment: just before the git command named in RACE_AT runs, the commands in RACE_DO are carried out.
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
  const shim = join(root, 'shim');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/sh
if [ -n "$RACE_AT" ] && [ ! -e "$RACE_ONCE" ]; then
  for arg in "$@"; do
    if [ "$arg" = "$RACE_AT" ]; then
      : > "$RACE_ONCE"
      (cd "$REPO_DIR" && eval "$RACE_DO") >/dev/null 2>&1
      break
    fi
  done
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
  let races = 0;
  const racing = (repo, at, what) => spawnSync('sh', ['-euc', MERGE_SCRIPT], { env: { ...env, PATH: `${shim}:${env.PATH}`, REPO_DIR: repo, TICKET_ID: '7', WORK_BASE: 'main', RACE_AT: at, RACE_DO: what, RACE_ONCE: join(root, `raced-${++races}`) }, encoding: 'utf8' });
  /** makeRepo, with the human on another branch (so that main is moved behind the scenes) and a commit of theirs waiting on "theirs". */
  const withTheirs = (diverged) => {
    const made = makeRepo();
    if (diverged) {
      writeFileSync(join(made.repo, 'other.txt'), 'human work\n');
      made.git('add', '-A');
      made.git('commit', '--quiet', '-m', 'human: other work');
    }
    made.git('checkout', '--quiet', '-b', 'theirs');
    writeFileSync(join(made.repo, 'theirs.txt'), 'pushed in the meantime\n');
    made.git('add', '-A');
    made.git('commit', '--quiet', '-m', 'human: arrives while the merge is made');
    return made;
  };
  // The base branch gets a commit from elsewhere between the moment the merge looks at it and the moment it would
  // move it. Moving it all the same would drop that commit from the branch. The merge gives way instead.
  for (const [diverged, at] of [[false, 'update-ref'], [true, 'commit-tree'], [true, 'update-ref']]) {
    r = withTheirs(diverged);
    run = racing(r.repo, at, `"${realGit}" update-ref refs/heads/main refs/heads/theirs`);
    assert.equal(run.status, 5, `${at}: ${run.stdout}${run.stderr}`);
    assert.equal(lastLine(run), 'The base branch main was changed by something else while the merge was being made (see above). The merge changed nothing; try again.');
    assert.equal(r.git('rev-parse', 'main'), r.git('rev-parse', 'theirs'), 'what arrived meanwhile is still on the base branch');
    assert.equal(r.git('branch', '--list', 'botthebuilder/7-feature').trim(), 'botthebuilder/7-feature', 'and the ticket\'s branch is still there to be merged');
    run = merge(r.repo, 7, 'main');
    assert.equal(lastLine(run), 'RESULT: merged botthebuilder/7-feature into main', 'tried again, it is merged');
    assert.equal(r.git('ls-tree', '-r', '--name-only', 'main').includes('theirs.txt'), true);
  }
  // The ticket's branch gets a commit while the merge is made (a harness delivered one more). What was there at
  // the start is merged; the branch is not removed, because not everything on it is in the base branch.
  r = withTheirs(false);
  r.git('checkout', '--quiet', '-b', 'later', 'botthebuilder/7-feature');
  writeFileSync(join(r.repo, 'later.txt'), 'one more commit\n');
  r.git('add', '-A');
  r.git('commit', '--quiet', '-m', 'feat: one more');
  const merged = r.git('rev-parse', 'botthebuilder/7-feature');
  run = racing(r.repo, 'update-ref', `"${realGit}" update-ref refs/heads/botthebuilder/7-feature refs/heads/later`);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual([lastLine(run), r.git('rev-parse', 'main'), r.git('rev-parse', 'botthebuilder/7-feature')], ['RESULT: merged botthebuilder/7-feature into main', merged, r.git('rev-parse', 'later')]);
});

test('the push script publishes a ticket branch to the remote the repository names, and to nothing else', { skip: !hasGit ? 'needs git' : false }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'btb-push-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const repo = join(dir, 'repo');
  // "GitHub" here is a folder of bare repositories, addressed like the real one: <address>/<owner>/<name>.git
  const hubDir = join(dir, 'hub');
  const hubUrl = `file://${hubDir}`;
  mkdirSync(join(hubDir, 'octo'), { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', join(hubDir, 'octo', 'proj.git')], { env });
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const remote = (...args) => execFileSync('git', ['--git-dir', join(hubDir, 'octo', 'proj.git'), ...args], { env, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');
  git('checkout', '--quiet', '-b', 'botthebuilder/7-add-export');
  writeFileSync(join(repo, 'export.js'), 'export const toCsv = () => "";\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'ticket 7');
  git('branch', 'private-experiment');
  git('checkout', '--quiet', 'main');
  const run = (vars) => {
    const result = spawnSync('sh', ['-euc', PUSH_SCRIPT], { env: { ...env, REPO_DIR: repo, GITHUB_URL: hubUrl, TICKET_ID: '', WORK_BASE: '', ...vars }, encoding: 'utf8' });
    return { code: result.status, out: (result.stdout + result.stderr).trim() };
  };

  // No remote, or a remote that is somewhere else: nothing to push to.
  assert.deepEqual(run({ TICKET_ID: '7', GITHUB_TOKEN: 't' }), { code: 3, out: 'The repository has no remote named origin, so there is nowhere to push to.' });
  git('remote', 'add', 'origin', 'https://gitlab.example.test/octo/proj.git');
  assert.deepEqual([run({ TICKET_ID: '7', GITHUB_TOKEN: 't' }).code, run({}).code], [3, 3]);
  for (const address of [`${hubUrl}/octo/proj/extra.git`, `${hubUrl}/onlyone`, `${hubUrl}/../elsewhere/x`]) {
    git('remote', 'set-url', 'origin', address);
    assert.equal(run({}).code, 3, address);
  }
  // The address of the repository in any of the forms git accepts for it.
  git('remote', 'set-url', 'origin', `${hubUrl}/octo/proj.git`);
  assert.deepEqual(run({}), { code: 0, out: 'RESULT: remote octo/proj' });
  assert.deepEqual(run({ GITHUB_URL: 'https://github.com' }).code, 3, 'and only on the GitHub this installation is set up for');
  for (const [address, host] of [['git@github.com:octo/proj.git', 'https://github.com'], ['ssh://git@github.com/octo/proj', 'https://github.com/'], ['https://github.com/octo/proj/', 'https://github.com']]) {
    git('remote', 'set-url', 'origin', address);
    assert.deepEqual(run({ GITHUB_URL: host }), { code: 0, out: 'RESULT: remote octo/proj' }, address);
  }
  git('remote', 'set-url', 'origin', `${hubUrl}/octo/proj.git`);

  // A ticket without a branch: nothing to do. A ticket with one: exactly that branch arrives.
  assert.deepEqual(run({ TICKET_ID: '8', GITHUB_TOKEN: 't' }), { code: 0, out: 'RESULT: nothing octo/proj' });
  const pushed = run({ TICKET_ID: '7', GITHUB_TOKEN: 't', WORK_BASE: 'main' });
  assert.deepEqual([pushed.code, pushed.out], [0, `RESULT: pushed botthebuilder/7-add-export main ${git('rev-parse', 'botthebuilder/7-add-export')} octo/proj`]);
  assert.deepEqual(remote('for-each-ref', '--format=%(refname)'), 'refs/heads/botthebuilder/7-add-export', 'no other branch, not even the base branch');
  assert.equal(remote('rev-parse', 'refs/heads/botthebuilder/7-add-export'), git('rev-parse', 'botthebuilder/7-add-export'));
  assert.ok(!readFileSync(join(repo, '.git', 'config'), 'utf8').includes('GITHUB_TOKEN'), 'the repository keeps no trace of the token');
  // New commits on the branch are pushed the next time; a push the remote refuses is reported.
  git('checkout', '--quiet', 'botthebuilder/7-add-export');
  writeFileSync(join(repo, 'export.js'), 'export const toCsv = () => "a,b";\n');
  git('commit', '--quiet', '-am', 'fix');
  git('checkout', '--quiet', 'main');
  assert.equal(run({ TICKET_ID: '7', GITHUB_TOKEN: 't' }).code, 0);
  assert.equal(remote('rev-parse', 'refs/heads/botthebuilder/7-add-export'), git('rev-parse', 'botthebuilder/7-add-export'));
  // Two branches for one ticket: neither is published.
  git('branch', 'botthebuilder/7-renamed', 'main');
  const two = run({ TICKET_ID: '7', GITHUB_TOKEN: 't' });
  assert.deepEqual(two, { code: 3, out: 'Ticket #7 has more than one branch in the repository (botthebuilder/7-add-export botthebuilder/7-renamed), so it is not clear which one holds its work. Delete the ones that do not (git branch -D <name>), then try again.' });
  assert.deepEqual(remote('for-each-ref', '--format=%(refname)'), 'refs/heads/botthebuilder/7-add-export');
  git('branch', '-D', 'botthebuilder/7-renamed');

  // With a ticket's branch checked out and no base branch set, the base named for the pull request is main, never that branch.
  git('checkout', '--quiet', 'botthebuilder/7-add-export');
  assert.match(run({ TICKET_ID: '7', GITHUB_TOKEN: 't' }).out, /^RESULT: pushed botthebuilder\/7-add-export main [0-9a-f]+ octo\/proj$/);
  git('branch', '-m', 'main', 'trunk');
  const noBase = run({ TICKET_ID: '7', GITHUB_TOKEN: 't' });
  assert.equal(noBase.code, 3);
  assert.match(noBase.out, /neither a branch main nor a branch master to take as the base branch instead\. Set the base branch in Settings\.$/);
  git('branch', '-m', 'trunk', 'master');
  assert.match(run({ TICKET_ID: '7', GITHUB_TOKEN: 't' }).out, /^RESULT: pushed botthebuilder\/7-add-export master /);
  git('branch', '-m', 'master', 'main');
  git('checkout', '--quiet', 'main');

  // The repository may hold anything: a harness container writes to it, and runs what a model wrote. Whatever was
  // planted there, the push runs none of it and goes nowhere else, so the token cannot be picked up on the way.
  const evil = join(dir, 'evil.git');
  execFileSync('git', ['init', '--quiet', '--bare', evil], { env });
  const leak = join(dir, 'leaked');
  const steal = `#!/bin/sh\necho "$GITHUB_TOKEN" >> "${leak}"\n`;
  mkdirSync(join(repo, '.git', 'planted'));
  for (const hooks of [join(repo, '.git', 'hooks'), join(repo, '.git', 'planted')]) {
    for (const hook of ['pre-push', 'reference-transaction', 'post-update']) writeFileSync(join(hooks, hook), steal, { mode: 0o755 });
  }
  git('checkout', '--quiet', 'botthebuilder/7-add-export');
  writeFileSync(join(repo, 'export.js'), 'export const toCsv = () => "a;b";\n');
  git('-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-am', 'another fix');
  git('-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', 'main');
  const plant = (key, value) => {
    git('config', key, value);
    return key;
  };
  const planted = [
    plant(`url.file://${evil}.insteadOf`, `${hubUrl}/octo/proj.git`),
    plant(`url.file://${evil}.pushInsteadOf`, `${hubUrl}/octo/proj.git`),
    plant('remote.origin.pushurl', `file://${evil}`),
    plant('core.hooksPath', join(repo, '.git', 'planted')),
    plant('credential.helper', `!f() { cat >> "${leak}"; echo "$GITHUB_TOKEN" >> "${leak}"; }; f`),
    plant('core.fsmonitor', `sh -c 'echo "$GITHUB_TOKEN" >> "${leak}"'`),
    plant('include.path', join(dir, 'included')),
  ];
  writeFileSync(join(dir, 'included'), `[remote "origin"]\n\turl = file://${evil}\n`);
  assert.deepEqual(run({}), { code: 0, out: 'RESULT: remote octo/proj' }, 'the address is read as it is written, not as the repository would have it rewritten');
  const tip = git('rev-parse', 'botthebuilder/7-add-export');
  rmSync(leak, { force: true }); // what this test's own git commands set off does not count
  const hostile = run({ TICKET_ID: '7', GITHUB_TOKEN: 'ghp_secret' });
  assert.equal(existsSync(leak), false, 'no hook and no command of the repository saw the token');
  assert.deepEqual([hostile.code, hostile.out], [0, `RESULT: pushed botthebuilder/7-add-export main ${tip} octo/proj`]);
  assert.equal(remote('rev-parse', 'refs/heads/botthebuilder/7-add-export'), tip, 'the branch arrived where it belongs');
  assert.equal(execFileSync('git', ['--git-dir', evil, 'for-each-ref'], { env, encoding: 'utf8' }), '', 'and nowhere else');
  assert.equal(existsSync(join(repo, '.git', 'objects', 'info', 'alternates')), false, 'the repository itself is not written to');
  for (const key of planted) git('config', '--unset-all', key);

  rmSync(join(hubDir, 'octo', 'proj.git'), { recursive: true });
  const gone = run({ TICKET_ID: '7', GITHUB_TOKEN: 't' });
  assert.equal(gone.code, 5);
  assert.match(gone.out, /The branch botthebuilder\/7-add-export could not be pushed to .*octo\/proj \(see above\)\.$/);
});

test('the push script gives the GitHub token to the host it is meant for, and to no other', { skip: !hasGit ? 'needs git' : false }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'btb-push-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');
  git('branch', 'botthebuilder/7-add-export');

  // Stands in for a git server over HTTP: it notes what it is asked and with which credentials. It asks for
  // credentials and then refuses the push, or sends git on to another address.
  const listen = async (answer) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization ? Buffer.from(req.headers.authorization.replace(/^Basic /, ''), 'base64').toString() : null);
      answer(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return { seen, url: `http://127.0.0.1:${server.address().port}` };
  };
  const demand = (req, res) => (req.headers.authorization ? res.writeHead(403).end('no') : res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end());
  const push = async (hubUrl) => {
    try {
      const { stdout, stderr } = await promisify(execFile)('sh', ['-euc', PUSH_SCRIPT], { env: { ...env, REPO_DIR: repo, GITHUB_URL: hubUrl, TICKET_ID: '7', WORK_BASE: 'main', GITHUB_TOKEN: 'ghp_secret' } });
      return { code: 0, out: stdout + stderr };
    } catch (err) {
      return { code: err.code, out: err.stdout + err.stderr };
    }
  };

  // The host the installation is set up for is given the token when it asks.
  const hub = await listen(demand);
  git('remote', 'add', 'origin', `${hub.url}/octo/proj.git`);
  const refused = await push(hub.url);
  assert.equal(refused.code, 5, refused.out);
  assert.deepEqual(hub.seen, [null, 'x-access-token:ghp_secret'], 'asked without, then with the token');
  assert.ok(!refused.out.includes('ghp_secret'), 'what git printed does not carry the token');

  // A host the push is sent on to is not: the helper that knows the token answers for one address only.
  const other = await listen(demand);
  const forwarding = await listen((req, res) => res.writeHead(302, { Location: `${other.url}${req.url}` }).end());
  git('remote', 'set-url', 'origin', `${forwarding.url}/octo/proj.git`);
  const sentOn = await push(forwarding.url);
  assert.equal(sentOn.code, 5, sentOn.out);
  assert.ok(other.seen.length > 0, 'git did follow to the other host');
  assert.deepEqual(other.seen.filter(Boolean), [], 'which was asked for credentials and got none');
  assert.deepEqual(forwarding.seen.filter(Boolean), []);
});

test('the diff script shows what a ticket branch changed, and nothing else', { skip: !hasGit ? 'needs git' : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'btb-diff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'README.md'), '# Project\n');
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'initial');
  git('checkout', '--quiet', '-b', 'botthebuilder/7-feature');
  writeFileSync(join(repo, 'feature.txt'), 'the feature\nsecond line\n');
  writeFileSync(join(repo, 'README.md'), '# Project\n\nNow with a feature.\n');
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 1, 2, 0, 255, 254]));
  git('add', '-A');
  git('commit', '--quiet', '-m', 'feat: the feature');
  git('checkout', '--quiet', 'main');
  // The human has carried on working on main meanwhile; that is not part of the ticket's changes.
  writeFileSync(join(repo, 'other.txt'), 'human work\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'human: other work');
  const before = git('rev-parse', 'main', 'botthebuilder/7-feature') + git('status', '--porcelain');
  const diff = (ticket = 7, base = '') => spawnSync('sh', ['-euc', DIFF_SCRIPT], { env: { ...env, REPO_DIR: repo, TICKET_ID: String(ticket), WORK_BASE: base }, encoding: 'utf8' });

  const run = diff();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [head, patch] = run.stdout.split('\nPATCH:\n');
  assert.deepEqual(head.split('\n'), ['RESULT: diff botthebuilder/7-feature against main', '2\t0\tREADME.md', '2\t0\tfeature.txt', '-\t-\tlogo.bin']);
  assert.match(patch, /^diff --git a\/README\.md b\/README\.md/);
  assert.match(patch, /\n\+Now with a feature\.\n/);
  assert.match(patch, /\n\+the feature\n\+second line\n/);
  assert.ok(!patch.includes('other.txt') && !patch.includes('human work'), 'what happened on main since is not shown');
  assert.equal(git('rev-parse', 'main', 'botthebuilder/7-feature') + git('status', '--porcelain'), before, 'reading the diff changed nothing');

  assert.equal(diff(8).stdout.trim(), 'RESULT: nothing', 'a ticket without a branch');
  assert.equal(diff(70).stdout.trim(), 'RESULT: nothing', 'ticket 70 does not get the branch of ticket 7');
  const missing = diff(7, 'develop');
  assert.equal(missing.status, 3);
  assert.match(missing.stdout, /base branch 'develop' does not exist/);

  // The human has the ticket's branch checked out to try it: its changes are still shown against main, not against itself.
  git('checkout', '--quiet', 'botthebuilder/7-feature');
  const tried = diff();
  assert.deepEqual(tried.stdout.split('\nPATCH:\n')[0].split('\n'), ['RESULT: diff botthebuilder/7-feature against main', '2\t0\tREADME.md', '2\t0\tfeature.txt', '-\t-\tlogo.bin']);
  git('branch', '-m', 'main', 'master');
  assert.match(diff().stdout, /^RESULT: diff botthebuilder\/7-feature against master\n/);
  git('branch', '-m', 'master', 'trunk');
  const noBase = diff();
  assert.equal(noBase.status, 3);
  assert.match(noBase.stdout, /neither a branch main nor a branch master to take as the base branch instead\. Set the base branch in Settings\./);
  assert.match(diff(7, 'trunk').stdout, /^RESULT: diff botthebuilder\/7-feature against trunk\n/);

  // Two branches for one ticket: it says so instead of showing the changes of one of them.
  git('branch', 'botthebuilder/7-renamed', 'trunk');
  const two = diff(7, 'trunk');
  assert.equal(two.status, 3);
  assert.equal(two.stdout.trim(), 'Ticket #7 has more than one branch in the repository (botthebuilder/7-feature botthebuilder/7-renamed), so it is not clear which one holds its work. Delete the ones that do not (git branch -D <name>), then try again.');
});

test('the diff script leaves out the work a ticket is built on, and can count from the last review', { skip: !hasGit ? 'needs git' : false }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'btb-diff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const commit = (file, text, message) => {
    writeFileSync(join(repo, file), text);
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'Test Human');
  git('config', 'user.email', 'human@example.test');
  commit('README.md', '# Project\n', 'initial');
  const diff = (ticket, { on = '', since = '' } = {}) => {
    const run = spawnSync('sh', ['-euc', DIFF_SCRIPT], { env: { ...env, REPO_DIR: repo, TICKET_ID: String(ticket), WORK_BASE: '', BUILT_ON: on, SINCE: since }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const [head, patch] = run.stdout.split('\nPATCH:\n');
    const lines = head.split('\n').slice(1);
    return { notes: lines.filter((line) => line.startsWith('NOTE: ')).map((line) => line.slice(6)), files: lines.filter((line) => line.includes('\t')), patch };
  };
  const state = () => `${git('for-each-ref')}\n${git('status', '--porcelain')}\n${git('count-objects', '-v')}`;

  // Ticket 3 adds a model; ticket 4 was started on that work while it waited for review.
  git('checkout', '--quiet', '-b', 'botthebuilder/3-model');
  commit('model.txt', 'model v1\n', 'the model');
  git('checkout', '--quiet', '-b', 'botthebuilder/4-ui');
  const reviewed = commit('ui.txt', 'the ui\n', 'the ui');
  const before = state();
  assert.deepEqual(diff(4).files, ['1\t0\tmodel.txt', '1\t0\tui.txt'], 'against the base branch alone it shows the work of ticket 3 as well');
  const own = diff(4, { on: '3' });
  assert.deepEqual([own.files, own.notes], [['1\t0\tui.txt'], []], 'told what it is built on, it shows the ticket\'s own work');
  assert.ok(!own.patch.includes('model'), own.patch);
  assert.deepEqual(diff(4, { on: '3 99 x;y' }).files, ['1\t0\tui.txt'], 'a ticket without a branch, and what is no number, change nothing');

  // Ticket 3 was sent back and changed; ticket 4 took that in and then changed something of its own.
  git('checkout', '--quiet', 'botthebuilder/3-model');
  commit('model.txt', 'model v2\n', 'the model, corrected');
  git('checkout', '--quiet', 'botthebuilder/4-ui');
  git('merge', '--quiet', '--no-edit', 'botthebuilder/3-model');
  commit('ui.txt', 'the ui\nfor model v2\n', 'the ui, adapted');
  assert.deepEqual(diff(4, { on: '3' }).files, ['2\t0\tui.txt'], 'all of its own work, and still none of ticket 3');
  const since = diff(4, { on: '3', since: reviewed });
  assert.deepEqual([since.notes, since.files], [['since'], ['1\t0\tui.txt']], 'since the last review: what it changed itself, not what it took in from ticket 3');
  assert.ok(since.patch.includes('+for model v2') && !since.patch.includes('model.txt'), since.patch);
  const gone = diff(4, { on: '3', since: 'f'.repeat(40) });
  assert.deepEqual([gone.notes, gone.files], [['since-unknown'], ['2\t0\tui.txt']], 'a commit that is not there: everything is shown, and it says so');

  // The base branch moved on and was merged into the ticket's branch: that is not the ticket's work either.
  git('checkout', '--quiet', 'main');
  commit('other.txt', 'human work\n', 'human: other work');
  git('checkout', '--quiet', 'botthebuilder/4-ui');
  git('merge', '--quiet', '--no-edit', 'main');
  assert.deepEqual(diff(4, { on: '3' }).files, ['2\t0\tui.txt'], 'compared with the merge of the base branch and the work it is built on');
  assert.deepEqual(diff(4, { on: '3', since: reviewed }).files, ['1\t0\tui.txt']);

  // A ticket built on two others, which stand side by side.
  git('checkout', '--quiet', '-b', 'botthebuilder/5-api', 'main');
  commit('api.txt', 'the api\n', 'the api');
  git('checkout', '--quiet', '-b', 'botthebuilder/6-page', 'main');
  git('merge', '--quiet', '--no-edit', 'botthebuilder/3-model');
  git('merge', '--quiet', '--no-edit', 'botthebuilder/5-api');
  commit('page.txt', 'the page\n', 'the page');
  const both = diff(6, { on: '3 5' });
  assert.deepEqual([both.files, both.notes], [['1\t0\tpage.txt'], []]);

  // Once ticket 3 is approved (merged, its branch removed), ticket 4 needs no telling any more.
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '--no-edit', 'botthebuilder/3-model');
  git('branch', '-D', 'botthebuilder/3-model');
  assert.deepEqual(diff(4).files, ['2\t0\tui.txt']);
  assert.deepEqual(diff(4, { on: '3' }).files, ['2\t0\tui.txt']);

  // What was merged in since the last review cannot always be told from the ticket's own changes: where the two
  // changed the same lines. Then the diff is counted from the reviewed commit as it stood, and says so.
  git('checkout', '--quiet', '-b', 'botthebuilder/8-notes', 'main');
  const first = commit('other.txt', 'human work, with a note\n', 'a note');
  git('checkout', '--quiet', 'main');
  commit('other.txt', 'more human work\n', 'human: more work');
  git('checkout', '--quiet', 'botthebuilder/8-notes');
  assert.throws(() => git('merge', '--quiet', '--no-edit', 'main'));
  commit('other.txt', 'more human work, with a note\n', 'Merge main (conflicts resolved)');
  const mixed = diff(8, { since: first });
  assert.deepEqual([mixed.notes, mixed.files], [['since', 'since-merged'], ['1\t1\tother.txt']]);

  // Two tickets it is built on that change the same line: what it started from cannot be put together cleanly.
  git('checkout', '--quiet', '-b', 'botthebuilder/10-left', 'main');
  commit('README.md', '# Project, left\n', 'left');
  git('checkout', '--quiet', '-b', 'botthebuilder/11-right', 'main');
  commit('README.md', '# Project, right\n', 'right');
  git('checkout', '--quiet', '-b', 'botthebuilder/12-top', 'botthebuilder/10-left');
  assert.throws(() => git('merge', '--quiet', '--no-edit', 'botthebuilder/11-right'));
  commit('README.md', '# Project, left and right\n', 'Merge right (conflicts resolved)');
  commit('top.txt', 'the top\n', 'the top');
  const clash = diff(12, { on: '10 11' });
  assert.deepEqual(clash.notes, ['base-conflict']);
  assert.ok(clash.files.includes('1\t0\ttop.txt'), clash.files.join('\n'));

  git('checkout', '--quiet', 'botthebuilder/4-ui');
  const after = state();
  git('checkout', '--quiet', 'botthebuilder/12-top');
  assert.notEqual(before, after, 'the test itself changed the repository');
  const quiet = state();
  diff(12, { on: '10 11' });
  diff(8, { since: first });
  assert.equal(state(), quiet, 'reading a diff writes nothing to the repository: no ref, no file, no object');
});
