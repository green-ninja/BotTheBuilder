// The launcher sidecar (launcher.js) against a stand-in for the Docker daemon on a unix socket.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CREATE_REPO_SCRIPT, DIFF_SCRIPT, MERGE_SCRIPT, PUSH_SCRIPT, Refused, cacheVolume, pushSpec, callerEnv, containerName, cpuLimit, createLauncher, demuxLogs, diffSpec, dockerClient, forwardedEnv, harnessModules, harnessSpec, memoryLimit, mergeSpec, readConfig, repoInitSpec, tarWithFile, tarWithFiles } from '../launcher.js';
import { ROOT, python, start, fakeLauncher } from './helpers.js';

/** A stand-in Docker daemon on a unix socket that implements what the launcher uses. */
async function fakeDocker(t, { imagePresent = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'btbd-'));
  const socketPath = join(dir, 'docker.sock');
  // containers: the harness containers that exist, by name. `container` is the first one, which is all most tests need.
  const daemon = { socketPath, requests: [], containers: {}, specs: {}, created: [], archives: [], pulls: [], imagePresent, live: {}, helpers: [], merges: [], diffs: [], repoInit: () => ({ exit: 0 }), repoMerge: () => ({ exit: 0, output: 'RESULT: nothing\n' }), repoDiff: () => ({ exit: 0, output: 'RESULT: nothing\n' }), pushes: [], repoPush: () => ({ exit: 0, output: 'RESULT: remote octo/proj\n' }) };
  Object.defineProperty(daemon, 'container', {
    get: () => daemon.containers['botthebuilder-harness'] ?? null,
    set: (value) => {
      if (value) daemon.containers['botthebuilder-harness'] = value;
      else delete daemon.containers['botthebuilder-harness'];
    },
  });
  // live: the one-off containers that exist, by name. `helper` is the newest of them, or null if there is none.
  Object.defineProperty(daemon, 'helper', { get: () => Object.values(daemon.live).at(-1) ?? null });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://docker');
    const route = `${req.method} ${url.pathname}`;
    daemon.requests.push(`${req.method} ${req.url}`);
    const send = (status, payload) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(payload === undefined ? '' : JSON.stringify(payload));
    const missing = () => send(404, { message: 'No such container: botthebuilder-harness' });

    // The one-off containers: `daemon.repoInit(spec)` and so on play what each does and say how it ends
    // ({ exit, output }), or that it does not end at all ({ hang: true }: it runs until it is removed).
    const helperName = ['botthebuilder-repo-init', 'botthebuilder-repo-merge', 'botthebuilder-repo-diff', 'botthebuilder-repo-push'].find((name) => url.searchParams.get('name') === name || url.pathname.startsWith(`/containers/${name}`));
    const helper = daemon.live[helperName];
    if (route === 'POST /containers/create' && helperName) {
      if (helper) return send(409, { message: `Conflict. The container name "/${helperName}" is already in use` });
      daemon.live[helperName] = { spec: JSON.parse(body.toString()), exit: null };
      ({ 'botthebuilder-repo-init': daemon.helpers, 'botthebuilder-repo-merge': daemon.merges, 'botthebuilder-repo-diff': daemon.diffs, 'botthebuilder-repo-push': daemon.pushes })[helperName].push(daemon.live[helperName].spec);
      return send(201, { Id: 'helper1' });
    }
    if (helperName && req.method === 'DELETE') {
      // Whoever waits for a container that is removed is told that it is gone.
      helper?.waiting?.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: `No such container: ${helperName}` }));
      delete daemon.live[helperName];
      return send(204);
    }
    if (helperName && !helper) return send(404, { message: `No such container: ${helperName}` });
    if (helperName && route.endsWith('/start')) {
      Object.assign(helper, ({ 'botthebuilder-repo-init': daemon.repoInit, 'botthebuilder-repo-merge': daemon.repoMerge, 'botthebuilder-repo-diff': daemon.repoDiff, 'botthebuilder-repo-push': daemon.repoPush })[helperName](helper.spec));
      return send(204);
    }
    if (helperName && route.endsWith('/wait')) {
      if (!helper.hang) return send(200, { StatusCode: helper.exit });
      helper.waiting = res;
      return undefined;
    }
    if (helperName && route.endsWith('/logs')) {
      const text = Buffer.from(helper.output ?? '');
      const header = Buffer.alloc(8);
      header[0] = 2;
      header.writeUInt32BE(text.length, 4);
      return res.writeHead(200).end(Buffer.concat([header, text]));
    }
    if (route === 'POST /containers/create') {
      const name = url.searchParams.get('name');
      if (!/^botthebuilder-harness(-[2-9]|-1[0-6])?$/.test(name)) return send(400, { message: 'unexpected container name' });
      if (!daemon.imagePresent) return send(404, { message: 'No such image: test/aider:1' });
      if (daemon.containers[name]) return send(409, { message: `Conflict. The container name "/${name}" is already in use` });
      daemon.created.push(JSON.parse(body.toString()));
      daemon.specs[name] = daemon.created.at(-1);
      daemon.containers[name] = { Running: false, Status: 'created', ExitCode: 0, StartedAt: '', FinishedAt: '', Error: '' };
      return send(201, { Id: 'abc123' });
    }
    if (route === 'POST /images/create') {
      daemon.pulls.push(url.searchParams.get('fromImage'));
      daemon.imagePresent = true;
      return res.writeHead(200).end('{"status":"Pulling"}\n{"status":"Done"}\n');
    }
    if (route === 'GET /containers/launcher-self/json') return send(200, daemon.self ?? {});
    const [, name, action = ''] = /^\/containers\/(botthebuilder-harness(?:-\d+)?)(?:\/(.*))?$/.exec(url.pathname) ?? [];
    if (!name) return send(404, { message: `unexpected request ${route}` });
    const container = daemon.containers[name];
    if (!container) return send(404, { message: `No such container: ${name}` });
    const what = `${req.method} ${action}`;
    if (what === 'GET json') return send(200, { State: container, HostConfig: daemon.specs[name].HostConfig, Config: { Labels: daemon.specs[name].Labels } });
    if (what === 'DELETE ') {
      delete daemon.containers[name];
      return send(204);
    }
    if (what === 'PUT archive') {
      daemon.archives.push({ path: url.searchParams.get('path'), type: req.headers['content-type'], body });
      return send(200);
    }
    if (what === 'POST start') {
      Object.assign(container, { Running: true, Status: 'running', StartedAt: '2026-11-29T12:00:00Z' });
      return send(204);
    }
    if (what === 'POST stop') {
      if (!container.Running) return send(304);
      Object.assign(container, { Running: false, Status: 'exited', ExitCode: 143, FinishedAt: '2026-11-29T12:05:00Z' });
      return send(204);
    }
    if (what === 'GET logs') {
      const frame = (stream, text) => {
        const header = Buffer.alloc(8);
        header[0] = stream;
        header.writeUInt32BE(Buffer.byteLength(text), 4);
        return Buffer.concat([header, Buffer.from(text)]);
      };
      // The first container prints what the older tests expect; the others say which one they are.
      const ticket = daemon.specs[name].Labels?.['botthebuilder.ticket'] ?? '7';
      return res.writeHead(200).end(Buffer.concat([frame(1, `[harness] ticket #${ticket}\n`), frame(2, name === 'botthebuilder-harness' ? 'warning: ünïcode\n' : `from ${name}\n`)]));
    }
    return send(404, { message: `unexpected request ${route}` });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return daemon;
}

const LAUNCHER_ENV = {
  HARNESS_PROJECTS_MOUNT: '/nonexistent-projects-folder',
  HARNESS_REPO: '/Users/me/code/project',
  HARNESS_IMAGE: 'test/aider:1',
  HARNESS_BASE_BRANCH: 'main',
  HARNESS_FORWARD_ENV: 'MY_PROXY, EMPTY_ONE',
  AIDER_MODEL: 'sonnet',
  ANTHROPIC_API_KEY: 'sk-test',
  OPENAI_API_BASE: 'http://llm.local/v1',
  MY_PROXY: 'http://proxy:3128',
  EMPTY_ONE: '',
  PATH: '/usr/bin',
  DB_PATH: '/data/data.db',
  NODE_ENV: 'production',
  SECRET_UNRELATED: 'do-not-forward',
};

async function settled(launcher) {
  for (let i = 0; i < 200; i++) {
    const status = await launcher.status();
    if (!status.slots.some((slot) => slot.state === 'starting')) return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('launcher never finished starting');
}

test('the launcher runs several containers for one ticket only when each is told a step of its own', async (t) => {
  const daemon = await fakeDocker(t);
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({ ...LAUNCHER_ENV, HARNESS_MAX_PARALLEL: '4' }), script: () => '' });
  const start = (env, slot) => launcher.start({ agentToken: 'tok', env, slot });
  // Steps that run side by side: the same ticket in two containers, each with its step.
  await start({ HARNESS_TICKET: '5', HARNESS_STEP: '1' }, 0);
  await start({ HARNESS_TICKET: '5', HARNESS_STEP: '2' }, 1);
  const status = await settled(launcher);
  assert.deepEqual(status.slots.map((slot) => [slot.slot, slot.state, slot.ticket, slot.step]), [[0, 'running', 5, 1], [1, 'running', 5, 2], [2, 'idle', null, null], [3, 'idle', null, null]]);
  assert.deepEqual(daemon.specs['botthebuilder-harness-2'].Labels, { 'botthebuilder.role': 'harness', 'botthebuilder.ticket': '5', 'botthebuilder.step': '2' });
  assert.ok(daemon.created[1].Env.includes('HARNESS_STEP=2'), 'the harness is told which step is its own');
  // The same step twice is the same work twice; and a container without a step would take whatever is waiting.
  await assert.rejects(() => start({ HARNESS_TICKET: '5', HARNESS_STEP: '2' }, 2), (err) => err instanceof Refused && /^Step 3 of ticket #5 is already being worked on by another harness container\.$/.test(err.message));
  await assert.rejects(() => start({ HARNESS_TICKET: '5' }, 2), (err) => err instanceof Refused && /^Ticket #5 is already being worked on by another harness container\.$/.test(err.message));
  assert.equal(daemon.created.length, 2);
  // Another ticket, and a third step of this one, are welcome.
  await start({ HARNESS_TICKET: '6' }, 2);
  await start({ HARNESS_TICKET: '5', HARNESS_STEP: '3' }, 3);
  assert.deepEqual((await settled(launcher)).slots.map((slot) => [slot.ticket, slot.step]), [[5, 1], [5, 2], [6, null], [5, 3]]);
  // A step without a ticket means nothing, and is not a label.
  assert.deepEqual(harnessSpec(readConfig(LAUNCHER_ENV), { agentToken: 'tok', repoPath: '/r', env: { HARNESS_STEP: '2' } }).Labels, { 'botthebuilder.role': 'harness' });
  assert.deepEqual(harnessSpec(readConfig(LAUNCHER_ENV), { agentToken: 'tok', repoPath: '/r', env: { HARNESS_TICKET: '5', HARNESS_STEP: 'x' } }).Labels, { 'botthebuilder.role': 'harness', 'botthebuilder.ticket': '5' });
});

test('launcher creates exactly one fixed, locked-down harness container', async (t) => {
  const daemon = await fakeDocker(t);
  const config = readConfig(LAUNCHER_ENV);
  const modules = () => ({ 'harness_lib/__init__.py': '', 'harness_lib/run.py': 'def main():\n    pass\n' });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => 'print("harness")\n', modules });

  assert.equal((await launcher.status()).state, 'idle');
  await assert.rejects(() => launcher.start(), /agent_token is required/);
  await assert.rejects(() => launcher.start({ agentToken: 'bad token with spaces' }), /agent_token is required/);
  assert.equal(daemon.created.length, 0);

  await launcher.start({ agentToken: 'tok-123' });
  await launcher.start({ agentToken: 'tok-123' }); // pressed twice: still one start
  const running = await settled(launcher);
  assert.deepEqual([running.state, running.started_at, running.repo, running.image], ['running', '2026-11-29T12:00:00Z', '/Users/me/code/project', 'test/aider:1']);
  await launcher.start({ agentToken: 'tok-123' });
  await settled(launcher);
  assert.equal(daemon.created.length, 1, 'a running harness is never created a second time');

  const spec = daemon.created[0];
  assert.deepEqual(spec, harnessSpec(config, { agentToken: 'tok-123', repoPath: '/Users/me/code/project' }));
  assert.equal(spec.Image, 'test/aider:1');
  assert.deepEqual(spec.Entrypoint, ['python3', '-u', '/harness/harness.py']);
  assert.deepEqual(spec.HostConfig.Binds, ['/Users/me/code/project:/repo'], 'the only mount is the repository pinned in the launcher configuration');
  assert.equal(spec.HostConfig.NetworkMode, 'agent-net');
  assert.deepEqual([spec.HostConfig.Privileged, spec.HostConfig.CapDrop, spec.HostConfig.SecurityOpt], [false, ['ALL'], ['no-new-privileges:true']]);
  assert.equal(spec.HostConfig.RestartPolicy.Name, 'no');
  assert.equal(JSON.stringify(spec).includes('docker.sock'), false, 'the harness never gets the Docker socket');
  assert.deepEqual(spec.Env, [
    'AIDER_MODEL=sonnet',
    'ANTHROPIC_API_KEY=sk-test',
    'HARNESS_BASE_BRANCH=main',
    'MY_PROXY=http://proxy:3128',
    'OPENAI_API_BASE=http://llm.local/v1',
    'BOTTHEBUILDER_URL=http://botthebuilder:8000',
    'AGENT_NAME=aider',
    'AGENT_TOKEN=tok-123',
  ]);

  // The harness script is copied into the container before it starts, with its modules in their folder beside it.
  assert.deepEqual([daemon.archives[0].path, daemon.archives[0].type], ['/', 'application/x-tar']);
  const listing = spawnSync('tar', ['-tvf', '-'], { input: daemon.archives[0].body, encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /^d.*harness\/\n-rw-r--r--.*\s17\s.*harness\/harness\.py\nd.*harness\/harness_lib\/\n-rw-r--r--.*\s0\s.*harness\/harness_lib\/__init__\.py\n-rw-r--r--.*\s21\s.*harness\/harness_lib\/run\.py\n$/);
  const extracted = (name) => spawnSync('tar', ['-xOf', '-', name], { input: daemon.archives[0].body, encoding: 'utf8' }).stdout;
  assert.equal(extracted('harness/harness.py'), 'print("harness")\n');
  assert.equal(extracted('harness/harness_lib/run.py'), 'def main():\n    pass\n');
  const order = daemon.requests.filter((request) => !request.startsWith('GET'));
  assert.deepEqual(order, ['DELETE /containers/botthebuilder-harness?force=true', 'POST /containers/create?name=botthebuilder-harness', 'PUT /containers/botthebuilder-harness/archive?path=/', 'POST /containers/botthebuilder-harness/start']);

  assert.equal(await launcher.logs(), '[harness] ticket #7\nwarning: ünïcode\n');

  const stopped = await launcher.stop();
  assert.deepEqual([stopped.state, stopped.exit_code, stopped.stopped, stopped.finished_at], ['exited', 143, true, '2026-11-29T12:05:00Z']);
  assert.equal((await launcher.stop()).state, 'exited', 'stopping twice is harmless');

  // Starting again replaces the old container; it is not "stopped by you" any more.
  await launcher.start({ agentToken: 'tok-456' });
  assert.deepEqual([(await settled(launcher)).state, daemon.created.length], ['running', 2]);
  assert.equal(daemon.created[1].Env.at(-1), 'AGENT_TOKEN=tok-456');
  daemon.container = { ...daemon.container, Running: false, Status: 'exited', ExitCode: 1 };
  const failed = await launcher.status();
  assert.deepEqual([failed.state, failed.exit_code, failed.stopped], ['exited', 1, false]);
});

test('the launcher runs several harness containers side by side, each in a numbered slot, and never more than the host allows', async (t) => {
  const daemon = await fakeDocker(t);
  assert.deepEqual(
    [readConfig({}).maxSlots, readConfig({ HARNESS_MAX_PARALLEL: '99' }).maxSlots, readConfig({ HARNESS_MAX_PARALLEL: 'many' }).maxSlots],
    [8, 16, 8],
    'the ceiling is set on the host, within sane bounds',
  );
  const config = readConfig({ ...LAUNCHER_ENV, HARNESS_MAX_PARALLEL: '3' });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => '' });
  assert.deepEqual([0, 1, 2].map(containerName), ['botthebuilder-harness', 'botthebuilder-harness-2', 'botthebuilder-harness-3']);
  const before = await launcher.status();
  assert.deepEqual([before.max_slots, before.slots.map((slot) => slot.state)], [3, ['idle', 'idle', 'idle']]);

  await launcher.start({ agentToken: 'tok', env: { HARNESS_TICKET: '7' } });
  await launcher.start({ agentToken: 'tok', env: { HARNESS_TICKET: '9' }, slot: 2 });
  const status = await settled(launcher);
  assert.deepEqual(status.slots.map((slot) => [slot.slot, slot.state, slot.ticket]), [[0, 'running', 7], [1, 'idle', null], [2, 'running', 9]]);
  assert.deepEqual([status.state, status.started_at], ['running', '2026-11-29T12:00:00Z'], 'the top level still describes the first container');
  assert.deepEqual(Object.keys(daemon.containers).sort(), ['botthebuilder-harness', 'botthebuilder-harness-3']);
  assert.deepEqual(daemon.specs['botthebuilder-harness-3'].Labels, { 'botthebuilder.role': 'harness', 'botthebuilder.ticket': '9' });
  assert.deepEqual(daemon.specs['botthebuilder-harness-3'].HostConfig, daemon.specs['botthebuilder-harness'].HostConfig, 'every one of them is the same locked-down container');
  assert.ok(!LAUNCHER_ENV.HARNESS_MAX_PARALLEL && !daemon.created[0].Env.some((entry) => entry.startsWith('HARNESS_MAX_PARALLEL')), 'the ceiling is the launcher\'s own business');

  // A caller picks the slot by number and nothing else; outside the range it is refused.
  for (const slot of [3, -1, 1.5, '1']) {
    await assert.rejects(() => launcher.start({ agentToken: 'tok', slot }), (err) => err instanceof Refused && /at most 3 harness container/.test(err.message), String(slot));
  }
  // One ticket is never worked on by two containers at once.
  await assert.rejects(() => launcher.start({ agentToken: 'tok', env: { HARNESS_TICKET: '7' }, slot: 1 }), (err) => err instanceof Refused && /Ticket #7 is already being worked on/.test(err.message));
  // Nor when the second is told a step and the first is not: only containers that each have their own step share a ticket.
  await assert.rejects(() => launcher.start({ agentToken: 'tok', env: { HARNESS_TICKET: '7', HARNESS_STEP: '2' }, slot: 1 }), (err) => err instanceof Refused && /Step 3 of ticket #7 is already being worked on/.test(err.message));
  assert.equal(daemon.created.length, 2);

  assert.equal(await launcher.logs(10, 2), '[harness] ticket #9\nfrom botthebuilder-harness-3\n');
  assert.equal(await launcher.logs(10, 1), '', 'a slot without a container has printed nothing');
  await assert.rejects(() => launcher.logs(10, 3), Refused);

  // Over HTTP, as botthebuilder uses it.
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const viaHttp = await fetch(`${base}/start`, { method: 'POST', body: JSON.stringify({ agent_token: 'tok', env: { HARNESS_TICKET: '11' }, slot: 1 }) });
  assert.equal(viaHttp.status, 200);
  assert.deepEqual((await settled(launcher)).slots.map((slot) => slot.ticket), [7, 11, 9]);
  assert.equal(await (await fetch(`${base}/logs?tail=5&slot=1`)).text(), '[harness] ticket #11\nfrom botthebuilder-harness-2\n');
  assert.equal((await fetch(`${base}/start`, { method: 'POST', body: JSON.stringify({ agent_token: 'tok', slot: 7 }) })).status, 400);

  // Stop with a slot ends only that container (one that hangs, while the others are at work), as the board asks for it.
  const one = await (await fetch(`${base}/stop`, { method: 'POST', body: JSON.stringify({ slot: 2 }) })).json();
  assert.deepEqual(one.slots.map((slot) => [slot.state, slot.stopped]), [['running', false], ['running', false], ['exited', true]]);
  assert.equal((await fetch(`${base}/stop`, { method: 'POST', body: JSON.stringify({ slot: 9 }) })).status, 400, 'a slot there is not');

  // Stop without one ends all of them.
  daemon.containers['botthebuilder-harness-2'] = { ...daemon.containers['botthebuilder-harness-2'], Running: false, Status: 'exited', ExitCode: 0 };
  const stopped = await launcher.stop();
  assert.deepEqual(stopped.slots.map((slot) => [slot.state, slot.exit_code, slot.stopped]), [['exited', 143, true], ['exited', 0, false], ['exited', 143, true]]);
});

test('launcher refuses to start without a repository and pulls a missing image', async (t) => {
  // No projects folder in this test: only a repository pinned in the configuration can be used.
  const daemon = await fakeDocker(t, { imagePresent: false });
  const unset = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({}), script: () => '' });
  await assert.rejects(() => unset.start({ agentToken: 'tok' }), (err) => err instanceof Refused && /has no project, and no repository is pinned/.test(err.message));
  assert.deepEqual(daemon.requests, [], 'Docker is not even contacted');

  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({ HARNESS_REPO: '/repo/on/host', HARNESS_IMAGE: 'test/aider' }), script: () => '' });
  assert.equal((await launcher.start({ agentToken: 'tok' })).state, 'starting');
  assert.equal((await settled(launcher)).state, 'running');
  assert.deepEqual(daemon.pulls, ['test/aider:latest'], 'an untagged image is pulled as :latest, not every tag');
  assert.equal(daemon.created.length, 1);

  // A Docker daemon that cannot be reached is an error, not "idle".
  const broken = createLauncher({ docker: dockerClient(join(tmpdir(), 'no-such-docker.sock')), config: readConfig(LAUNCHER_ENV), script: () => '' });
  await assert.rejects(() => broken.status());

  // The HTTP face of the launcher.
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body });
    return [res.status, await res.text()];
  };
  assert.deepEqual(await call('GET', '/healthz'), [200, '{"ok":true}']);
  assert.equal(JSON.parse((await call('GET', '/status'))[1]).state, 'running');
  assert.equal((await call('GET', '/logs?tail=10'))[1], '[harness] ticket #7\nwarning: ünïcode\n');
  assert.equal((await call('POST', '/start', 'not json'))[0], 400, 'a start without a token is refused');
  assert.deepEqual(JSON.parse((await call('GET', '/repos'))[1]), { projects_dir: null, repos: [], default_repo: '/repo/on/host' });
  assert.equal(JSON.parse((await call('POST', '/stop'))[1]).state, 'exited');
  assert.equal((await call('POST', '/containers/create'))[0], 404, 'there is no way to ask for anything else');
  assert.equal((await call('DELETE', '/status'))[0], 404);
});

test('the harness image is built locally with Node.js added, and a missing local image is never pulled', async (t) => {
  // The compose file builds the image and hands its name to the launcher; .env can still name another.
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /harness-image:\n\s+build:\n\s+context: \.\n\s+dockerfile: Dockerfile\.harness/);
  assert.match(compose, /image: botthebuilder-harness:local\n\s+entrypoint: \["true"\]/, 'the build-only service runs nothing');
  assert.match(compose, /HARNESS_IMAGE: \$\{HARNESS_IMAGE:-botthebuilder-harness:local\}/);
  assert.equal(readConfig({}).image, 'botthebuilder-harness:local', 'the launcher by itself assumes the same image as the compose file gives it');
  const dockerfile = readFileSync(join(ROOT, 'Dockerfile.harness'), 'utf8');
  // The Aider image is a fixed version, the same wherever it is named: harness.py reads what Aider prints, so a
  // rebuild must not bring another Aider unnoticed.
  const aiderImage = dockerfile.match(/^ARG AIDER_IMAGE=(\S+)$/m)[1];
  assert.match(aiderImage, /^paulgauthier\/aider-full:v\d+\.\d+\.\d+$/, 'a version, not "latest"');
  assert.ok(compose.includes(`AIDER_IMAGE: \${HARNESS_BASE_IMAGE:-${aiderImage}}`), 'docker-compose.yml builds on the same one');
  for (const file of ['.env.example', 'README.md', 'docs/TECHNICAL.md']) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    assert.ok(text.includes(aiderImage), `${file} names it`);
    assert.doesNotMatch(text, /aider-full:latest/, `${file} does not name "latest"`);
  }
  assert.match(dockerfile, /^FROM node:26\.13\.1-slim AS node$/m, 'the same Node.js version BotTheBuilder runs on');
  assert.match(dockerfile, /^FROM \$\{AIDER_IMAGE\}$/m);
  assert.match(dockerfile, /COPY --from=node \/usr\/local\/bin\/node /);
  assert.match(dockerfile, /\nUSER appuser\n[\s\S]*pip install [^\n]*pytest==\d+\.\d+\.\d+[\s\S]*aider --version\n$/, 'pytest is added as the unprivileged user, at a fixed version, and Aider must still start');
  assert.doesNotMatch(dockerfile.split('USER appuser')[1], /^USER /m, 'and the image stays on that user');

  const daemon = await fakeDocker(t, { imagePresent: false });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({ HARNESS_REPO: '/repo/on/host', HARNESS_IMAGE: 'botthebuilder-harness:local' }), script: () => '' });
  await launcher.start({ agentToken: 'tok' });
  const status = await settled(launcher);
  assert.equal(status.state, 'idle');
  assert.match(status.detail, /The harness image botthebuilder-harness:local has not been built yet\. Run "docker compose up -d --build"/);
  assert.deepEqual(daemon.pulls, [], 'nothing was looked for on a registry');
});

test('a harness container cannot use up the machine: a limit on processes always, on memory and processors if the host sets them', async (t) => {
  const daemon = await fakeDocker(t);
  // Unless the host says otherwise: a generous limit on processes, which stops a fork bomb and nothing else.
  const plain = readConfig(LAUNCHER_ENV);
  assert.deepEqual([plain.memory, plain.cpus], ['', '']);
  const unlimited = harnessSpec(plain, { agentToken: 'tok', repoPath: '/repo/on/host' }).HostConfig;
  assert.deepEqual([unlimited.PidsLimit, unlimited.Memory, unlimited.MemorySwap, unlimited.NanoCpus], [4096, undefined, undefined, undefined]);

  // HARNESS_MEMORY and HARNESS_CPUS in .env, written as for "docker run".
  const config = readConfig({ ...LAUNCHER_ENV, HARNESS_MEMORY: ' 4g ', HARNESS_CPUS: '1.5' });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => '' });
  await launcher.start({ agentToken: 'tok' });
  await settled(launcher);
  const limited = daemon.created[0].HostConfig;
  assert.deepEqual([limited.PidsLimit, limited.Memory, limited.MemorySwap, limited.NanoCpus], [4096, 4 * 1024 ** 3, 4 * 1024 ** 3, 1_500_000_000], 'no swap on top of the memory limit');
  assert.ok(!daemon.created[0].Env.some((entry) => /^HARNESS_(MEMORY|CPUS)=/.test(entry)), 'the limits are the launcher\'s business, not the harness script\'s');
  assert.deepEqual([memoryLimit(''), memoryLimit('512m'), memoryLimit('512MB'), memoryLimit('1.5g'), memoryLimit('2097152k'), memoryLimit('8388608')], [null, 512 * 1024 ** 2, 512 * 1024 ** 2, 1.5 * 1024 ** 3, 2 * 1024 ** 3, 8388608]);
  assert.deepEqual([cpuLimit(''), cpuLimit('2'), cpuLimit('0.5')], [null, 2_000_000_000, 500_000_000]);

  // Only the host sets them: a caller cannot, and they are not handed on to the harness.
  assert.throws(() => callerEnv({ HARNESS_MEMORY: '64g' }), Refused);
  assert.throws(() => callerEnv({ HARNESS_CPUS: '64' }), Refused);
  assert.deepEqual(forwardedEnv({ HARNESS_MEMORY: '4g', HARNESS_CPUS: '2' }), {});

  // A value that is no limit is not passed over: no container is started, and the reason is one the board shows.
  for (const memory of ['lots', '4 g', '-1g', '4gg', '1t', '100', '0', '1e3m']) assert.throws(() => memoryLimit(memory), (err) => err instanceof Refused && /HARNESS_MEMORY in \.env is ".*", which is not a memory limit/.test(err.message), memory);
  for (const cpus of ['two', '-1', '0', '1,5', '2 cores', '5000']) assert.throws(() => cpuLimit(cpus), (err) => err instanceof Refused && /HARNESS_CPUS in \.env is ".*", which is not a number of processors/.test(err.message), cpus);
  const before = daemon.created.length;
  const mistaken = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({ ...LAUNCHER_ENV, HARNESS_MEMORY: 'plenty' }), script: () => '' });
  await assert.rejects(() => mistaken.start({ agentToken: 'tok', slot: 1 }), (err) => err instanceof Refused && /HARNESS_MEMORY in \.env is "plenty"/.test(err.message));
  assert.equal(daemon.created.length, before);
});

test('what the launcher puts into a harness container is the script with every module of its package, and it runs from there', { skip: !python ? 'needs python3' : false }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'btb-archive-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Only the Python files of the package are modules, not what else may lie in its folder.
  mkdirSync(join(dir, 'package', '__pycache__'), { recursive: true });
  for (const name of ['b.py', 'a.py', 'notes.txt', '__pycache__/a.cpython-312.pyc']) writeFileSync(join(dir, 'package', name), name);
  assert.deepEqual(harnessModules(join(dir, 'package')), { 'harness_lib/a.py': Buffer.from('a.py'), 'harness_lib/b.py': Buffer.from('b.py') });

  // Left to itself, the launcher reads the script and the package from beside launcher.js.
  const daemon = await fakeDocker(t);
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig(LAUNCHER_ENV) });
  await launcher.start({ agentToken: 'tok-123' });
  await settled(launcher);
  mkdirSync(join(dir, 'root'));
  const unpacked = spawnSync('tar', ['-xf', '-', '-C', join(dir, 'root')], { input: daemon.archives[0].body, encoding: 'utf8' });
  assert.equal(unpacked.status, 0, unpacked.stderr);
  const inRepository = readdirSync(join(ROOT, 'harness_lib')).filter((name) => name.endsWith('.py')).sort();
  assert.ok(inRepository.includes('__init__.py') && inRepository.includes('config.py'), 'the package is there');
  assert.deepEqual(readdirSync(join(dir, 'root')), ['harness']);
  assert.deepEqual(readdirSync(join(dir, 'root', 'harness')).sort(), ['harness.py', 'harness_lib']);
  assert.deepEqual(readdirSync(join(dir, 'root', 'harness', 'harness_lib')).sort(), inRepository);
  for (const name of ['harness.py', ...inRepository.map((module) => `harness_lib/${module}`)]) {
    assert.deepEqual(readFileSync(join(dir, 'root', 'harness', name)), readFileSync(join(ROOT, name)), name);
  }
  // Started as the container starts it, the script finds its modules: it gets as far as asking for its settings.
  const ran = spawnSync(python, ['-u', join(dir, 'root', 'harness', 'harness.py')], { cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [2, '[harness] CONFIGURATION PROBLEM: AGENT_TOKEN is not set.\n', '']);
});

test('launcher helpers: forwarded environment, tar header and log frames', () => {
  assert.deepEqual(forwardedEnv(LAUNCHER_ENV), { AIDER_MODEL: 'sonnet', ANTHROPIC_API_KEY: 'sk-test', HARNESS_BASE_BRANCH: 'main', MY_PROXY: 'http://proxy:3128', OPENAI_API_BASE: 'http://llm.local/v1' });
  assert.deepEqual(forwardedEnv({ PATH: '/bin', AGENT_TOKEN: 'x', HARNESS_REPO: '/r', HARNESS_PROJECTS_DIR: '/p', HOME: '/root' }), {});

  // What a caller (the web app) may add: Aider, harness and provider settings, nothing else.
  assert.deepEqual(callerEnv(undefined), {});
  assert.deepEqual(callerEnv({ AIDER_MODEL: 'sonnet', HARNESS_BASE_BRANCH: 'dev', MY_LLM_API_KEY: 'k' }), { AIDER_MODEL: 'sonnet', HARNESS_BASE_BRANCH: 'dev', MY_LLM_API_KEY: 'k' });
  const forbidden = [
    { PATH: '/evil' },
    { LD_PRELOAD: '/evil.so' },
    { AGENT_TOKEN: 'x' },
    { BOTTHEBUILDER_URL: 'http://evil' },
    { HARNESS_AIDER_CMD: 'sh -c evil' },
    { HARNESS_IMAGE: 'evil/image' },
    { HARNESS_USER: '0:0' },
    { HARNESS_REPO: '/' },
    { HARNESS_NETWORK: 'host' },
    { HARNESS_REPO_DIR: '/etc' },
    { aider_model: 'lowercase' },
    { AIDER_MODEL: 'two\nlines' },
    { AIDER_MODEL: 5 },
  ];
  for (const env of forbidden) assert.throws(() => callerEnv(env), Refused, JSON.stringify(env));
  assert.throws(() => callerEnv('AIDER_MODEL=x'), Refused);

  const tar = tarWithFile('harness', 'harness.py', 'x'.repeat(600));
  assert.equal(tar.length % 512, 0);
  assert.equal(tar.length, 512 + 512 + 1024 + 1024, 'two headers, the file padded to full blocks, end marker');
  const header = tar.subarray(512, 1024);
  assert.equal(header.subarray(0, 18).toString(), 'harness/harness.py');
  assert.equal(Number.parseInt(header.subarray(124, 135).toString(), 8), 600);
  const stored = Number.parseInt(header.subarray(148, 154).toString(), 8);
  const computed = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
  assert.equal(stored, computed, 'header checksum');
  // Several files, some in a folder below: the folder is entered once, before the first file in it.
  const several = tarWithFiles('harness', { 'harness.py': 'a', 'harness_lib/__init__.py': '', 'harness_lib/board.py': 'x'.repeat(513) });
  const entries = [];
  for (let offset = 0; several[offset] !== 0; ) {
    const size = Number.parseInt(several.subarray(offset + 124, offset + 135).toString(), 8);
    entries.push([several.subarray(offset, offset + 100).toString().replace(/\0+$/, ''), String.fromCharCode(several[offset + 156]), size]);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  assert.deepEqual(entries, [['harness/', '5', 0], ['harness/harness.py', '0', 1], ['harness/harness_lib/', '5', 0], ['harness/harness_lib/__init__.py', '0', 0], ['harness/harness_lib/board.py', '0', 513]]);
  assert.equal(several.length, 5 * 512 + 512 + 1024 + 1024, 'five headers, one block and two blocks of content, end marker');
  assert.deepEqual(tarWithFile('harness', 'harness.py', 'a'), tarWithFiles('harness', { 'harness.py': 'a' }));

  assert.equal(demuxLogs(Buffer.alloc(0)), '');
});

test('launcher only mounts git repositories that sit directly inside the projects folder', async (t) => {
  const daemon = await fakeDocker(t);
  const projects = mkdtempSync(join(tmpdir(), 'btb-projects-'));
  t.after(() => rmSync(projects, { recursive: true, force: true }));
  for (const repo of ['alpha', 'beta', '.hidden', 'we:ird']) mkdirSync(join(projects, repo, '.git'), { recursive: true });
  mkdirSync(join(projects, 'alpha', 'nested', '.git'), { recursive: true });
  mkdirSync(join(projects, 'plain'));
  mkdirSync(join(projects, 'worktree'));
  writeFileSync(join(projects, 'worktree', '.git'), 'gitdir: /somewhere/else\n');
  writeFileSync(join(projects, 'file.txt'), 'x');
  symlinkSync(join(projects, 'alpha'), join(projects, 'link-to-alpha'));
  symlinkSync('/', join(projects, 'link-to-root'));

  const env = { HARNESS_PROJECTS_MOUNT: projects, HARNESS_PROJECTS_HOST_DIR: '/Users/me/code/', AIDER_MODEL: 'from-env', OPENAI_API_KEY: 'env-key' };
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig(env), script: () => '' });

  assert.deepEqual(await launcher.repos(), { projects_dir: '/Users/me/code/', repos: ['alpha', 'beta'], default_repo: null });
  assert.deepEqual((await launcher.status()).env_names, ['AIDER_MODEL', 'OPENAI_API_KEY'], 'names of the .env settings, never their values');

  // Everything that is not one of the listed names is refused before Docker is asked for anything.
  const requestsBefore = daemon.requests.length;
  const refusedRepos = [undefined, '', '../alpha', 'alpha/..', 'alpha/nested', '/etc', '/', '.', '..', '.hidden', 'plain', 'worktree', 'file.txt', 'link-to-alpha', 'link-to-root', 'we:ird', 'missing', 42, ['alpha'], { name: 'alpha' }];
  for (const repo of refusedRepos) {
    await assert.rejects(() => launcher.start({ agentToken: 'tok', repo }), Refused, `repo ${JSON.stringify(repo)}`);
  }
  await assert.rejects(() => launcher.start({ agentToken: 'tok', repo: 'alpha', env: { HARNESS_AIDER_CMD: 'sh' } }), Refused);
  assert.deepEqual([daemon.created.length, daemon.requests.length - requestsBefore], [0, 0]);

  await launcher.start({ agentToken: 'tok', repo: 'beta', env: { AIDER_MODEL: 'from-board', ANTHROPIC_API_KEY: 'board-key', HARNESS_TIMEOUT_MINUTES: '30' } });
  const running = await settled(launcher);
  assert.deepEqual([running.state, running.repo], ['running', '/Users/me/code/beta']);
  const spec = daemon.created[0];
  assert.deepEqual(spec.HostConfig.Binds, ['/Users/me/code/beta:/repo'], 'host path = projects folder + the chosen name');
  assert.deepEqual(spec.Env, [
    'AIDER_MODEL=from-board', // the board's value wins over .env
    'ANTHROPIC_API_KEY=board-key',
    'HARNESS_TIMEOUT_MINUTES=30',
    'OPENAI_API_KEY=env-key', // .env values the board did not override remain
    'BOTTHEBUILDER_URL=http://botthebuilder:8000',
    'AGENT_NAME=aider',
    'AGENT_TOKEN=tok',
  ]);
  assert.deepEqual([spec.Image, spec.Entrypoint, spec.HostConfig.CapDrop], ['botthebuilder-harness:local', ['python3', '-u', '/harness/harness.py'], ['ALL']], 'image, command and privileges are not the caller\'s to choose');

  // Without a configured host path, the launcher reads it from its own container's mounts.
  for (const self of [
    { HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock', `/Users/dev/Development:${projects}:ro`] } },
    { HostConfig: { Mounts: [{ Type: 'bind', Source: '/Users/dev/Development', Target: projects, ReadOnly: true }] } },
    { Mounts: [{ Source: '/Users/dev/Development', Destination: projects }] },
  ]) {
    daemon.self = self;
    const discovering = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({ HARNESS_PROJECTS_MOUNT: projects }), script: () => '', selfId: 'launcher-self' });
    assert.equal((await discovering.repos()).projects_dir, '/Users/dev/Development', JSON.stringify(Object.keys(self)));
  }
  daemon.self = {};
  const lost = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig({ HARNESS_PROJECTS_MOUNT: projects }), script: () => '', selfId: 'launcher-self' });
  await assert.rejects(() => lost.start({ agentToken: 'tok', repo: 'alpha' }), /projects folder is not available/);

  // Over HTTP a refused start is a 400 with the reason.
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/start`, { method: 'POST', body: JSON.stringify({ agent_token: 'tok', repo: '../../etc' }) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /is not a git repository directly inside the projects folder/);
});

test('launcher creates a new repository through a locked-down one-off container, never over an existing folder', async (t) => {
  const daemon = await fakeDocker(t);
  const projects = mkdtempSync(join(tmpdir(), 'btb-projects-'));
  t.after(() => rmSync(projects, { recursive: true, force: true }));
  mkdirSync(join(projects, 'existing', '.git'), { recursive: true });
  mkdirSync(join(projects, 'plain-folder'));
  writeFileSync(join(projects, 'a-file'), 'x');
  daemon.self = { Config: { Image: 'botthebuilder:local' }, HostConfig: { Binds: [`/Users/me/code:${projects}:ro`] } };
  // Stands in for the container: does what the script would do in the projects folder.
  daemon.repoInit = (spec) => {
    const name = spec.Env.find((entry) => entry.startsWith('REPO_NAME=')).slice('REPO_NAME='.length);
    mkdirSync(join(projects, name, '.git'), { recursive: true });
    return { exit: 0 };
  };
  const config = readConfig({ HARNESS_PROJECTS_MOUNT: projects, HARNESS_USER: '501:20' });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => '', selfId: 'launcher-self' });

  const refused = [undefined, '', ' ', '.hidden', '-dash', 'a/b', '../up', '/abs', 'with space', 'semi;colon', 'dollar$(id)', 'back`tick`', 'quote"s', 'new\nline', 'x'.repeat(65), 'col:on', 42, ['x'], 'existing', 'plain-folder', 'a-file'];
  for (const name of refused) {
    await assert.rejects(() => launcher.createRepo(name), Refused, `name ${JSON.stringify(name)}`);
  }
  assert.deepEqual(daemon.helpers, [], 'nothing was started for any of those');

  const result = await launcher.createRepo('my-new.project_2');
  assert.deepEqual(result, { projects_dir: '/Users/me/code', repos: ['existing', 'my-new.project_2'], default_repo: null });
  const spec = daemon.helpers[0];
  assert.deepEqual(spec, repoInitSpec(config, { image: 'botthebuilder:local', hostDir: '/Users/me/code', name: 'my-new.project_2' }));
  assert.equal(spec.Image, 'botthebuilder:local', 'the launcher\'s own image');
  assert.deepEqual(spec.Entrypoint, ['sh', '-euc', CREATE_REPO_SCRIPT], 'a fixed script');
  assert.ok(!CREATE_REPO_SCRIPT.includes('my-new'), 'the name is not part of the script text');
  assert.deepEqual(spec.Env, ['REPO_NAME=my-new.project_2', 'HOME=/tmp']);
  assert.deepEqual(spec.HostConfig.Binds, ['/Users/me/code:/projects'], 'the projects folder is the only mount');
  assert.deepEqual(
    [spec.HostConfig.NetworkMode, spec.HostConfig.ReadonlyRootfs, spec.HostConfig.Privileged, spec.HostConfig.CapDrop, spec.HostConfig.SecurityOpt, spec.User],
    ['none', true, false, ['ALL'], ['no-new-privileges:true'], '501:20'],
    'no network, read-only, no privileges, and the same user as the harness',
  );
  assert.equal(JSON.stringify(spec).includes('docker.sock'), false);
  assert.equal(daemon.helper, null, 'the helper container is removed afterwards');
  await assert.rejects(() => launcher.createRepo('my-new.project_2'), /already exists/);

  // The new repository can be used straight away.
  await launcher.start({ agentToken: 'tok', repo: 'my-new.project_2' });
  assert.equal((await settled(launcher)).state, 'running');
  assert.deepEqual(daemon.created[0].HostConfig.Binds, ['/Users/me/code/my-new.project_2:/repo']);

  // If the container fails (say, no permission to write there), its output is passed on and nothing is listed.
  daemon.repoInit = () => ({ exit: 1, output: "mkdir: cannot create directory 'denied': Permission denied\n" });
  await assert.rejects(() => launcher.createRepo('denied'), (err) => err instanceof Refused && /could not be created: mkdir: cannot create directory 'denied': Permission denied\. If this is a permission problem, set HARNESS_USER/.test(err.message));
  assert.deepEqual([(await launcher.repos()).repos, daemon.helper], [['existing', 'my-new.project_2'], null]);

  // Over HTTP.
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/repos`, { method: 'POST', body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  assert.equal((await post({ name: '../x' }))[0], 400);
  daemon.repoInit = (spec2) => {
    mkdirSync(join(projects, spec2.Env[0].slice('REPO_NAME='.length), '.git'), { recursive: true });
    return { exit: 0 };
  };
  const [status, created] = await post({ name: 'over-http' });
  assert.deepEqual([status, created.repos], [201, ['existing', 'my-new.project_2', 'over-http']]);
});

test('launcher merges only a ticket\'s own branch, through a locked-down one-off container', async (t) => {
  const daemon = await fakeDocker(t);
  const projects = mkdtempSync(join(tmpdir(), 'btb-projects-'));
  t.after(() => rmSync(projects, { recursive: true, force: true }));
  mkdirSync(join(projects, 'alpha', '.git'), { recursive: true });
  daemon.self = { Config: { Image: 'botthebuilder:local' }, HostConfig: { Binds: [`/Users/me/code:${projects}:ro`] } };
  const config = readConfig({ HARNESS_PROJECTS_MOUNT: projects });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => '', selfId: 'launcher-self' });

  const refused = [
    {},
    { repo: 'alpha' },
    { repo: 'alpha', ticket: '7' },
    { repo: 'alpha', ticket: 0 },
    { repo: 'alpha', ticket: 7.5 },
    { repo: 'alpha', ticket: 7, base: '--force' },
    { repo: 'alpha', ticket: 7, base: 'main; rm -rf /' },
    { repo: 'alpha', ticket: 7, base: 'a b' },
    { repo: 'alpha', ticket: 7, base: 5 },
    { repo: '../alpha', ticket: 7 },
    { repo: '/etc', ticket: 7 },
    { repo: 'missing', ticket: 7 },
    { ticket: 7 },
  ];
  for (const request of refused) await assert.rejects(() => launcher.mergeTicket(request), Refused, JSON.stringify(request));
  assert.deepEqual(daemon.merges, [], 'nothing was started for any of those');

  daemon.repoMerge = () => ({ exit: 0, output: 'Updating 1a2b..3c4d\nRESULT: merged botthebuilder/7-add-export into main\n' });
  assert.deepEqual(await launcher.mergeTicket({ repo: 'alpha', ticket: 7 }), { merged: true, branch: 'botthebuilder/7-add-export', base: 'main' });
  const spec = daemon.merges[0];
  assert.deepEqual(spec, mergeSpec(config, { image: 'botthebuilder:local', repoPath: '/Users/me/code/alpha', ticket: 7, base: '' }));
  assert.deepEqual(spec.Entrypoint, ['sh', '-euc', MERGE_SCRIPT]);
  assert.deepEqual(spec.Env, ['TICKET_ID=7', 'WORK_BASE=', 'HOME=/tmp'], 'the caller contributes a number and a branch name, nothing else');
  assert.deepEqual(spec.HostConfig.Binds, ['/Users/me/code/alpha:/repo'], 'only the one repository is mounted');
  assert.deepEqual([spec.HostConfig.NetworkMode, spec.HostConfig.ReadonlyRootfs, spec.HostConfig.Privileged, spec.HostConfig.CapDrop], ['none', true, false, ['ALL']]);
  assert.equal(daemon.helper, null, 'the helper container is removed afterwards');

  daemon.repoMerge = () => ({ exit: 0, output: 'RESULT: nothing\n' });
  assert.deepEqual(await launcher.mergeTicket({ repo: 'alpha', ticket: 8, base: 'develop' }), { merged: false, branch: null, base: 'develop' });
  assert.equal(daemon.merges[1].Env[1], 'WORK_BASE=develop');

  daemon.repoMerge = () => ({ exit: 5, output: 'error: Your local changes to the following files would be overwritten by merge: app.js\nThe branch botthebuilder/9-x could not be merged into main (see above). Nothing was changed.\n' });
  await assert.rejects(() => launcher.mergeTicket({ repo: 'alpha', ticket: 9 }), (err) => err instanceof Refused && !err.conflict && /would be overwritten[\s\S]*Nothing was changed\./.test(err.message));
  // A conflict is reported as one, to callers of the function and of the HTTP interface alike.
  daemon.repoMerge = () => ({ exit: 6, output: 'CONFLICT (content): Merge conflict in app.js\nThe branch botthebuilder/9-x conflicts with main in: app.js. Nothing was changed.\n' });
  await assert.rejects(() => launcher.mergeTicket({ repo: 'alpha', ticket: 9 }), (err) => err instanceof Refused && err.conflict === true && /conflicts with main in: app\.js/.test(err.message));
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const answer = await fetch(`http://127.0.0.1:${server.address().port}/merge`, { method: 'POST', body: JSON.stringify({ repo: 'alpha', ticket: 9 }) });
  assert.equal(answer.status, 400);
  assert.equal((await answer.json()).conflict, true);
});

test('a one-off container that does not finish is stopped after a time, and holds up nothing but its own kind', async (t) => {
  const daemon = await fakeDocker(t);
  daemon.self = { Config: { Image: 'botthebuilder:local' } };
  // In this test a push may take a fifth of a second; the others have plenty of time.
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig(LAUNCHER_ENV), selfId: 'launcher-self', helperTimeout: (container) => (container === 'botthebuilder-repo-push' ? 200 : 10_000) });
  const waitingFor = async (name) => {
    for (let i = 0; i < 400 && !daemon.live[name]?.waiting; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(daemon.live[name]?.waiting, `${name} is running`);
  };

  // A push whose connection has gone dead: the container never ends by itself.
  daemon.repoPush = () => ({ hang: true });
  const began = Date.now();
  const stalled = launcher.pushTicket({ ticket: 7, token: 'ghp_token' });
  const outcome = assert.rejects(stalled, (err) => err instanceof Refused && err.message === 'The push did not finish within 0.2 seconds and was stopped. Nothing is held up by it; try again.');
  await waitingFor('botthebuilder-repo-push');
  // While it hangs, another push has to wait its turn, but a merge and the reading of a ticket's changes go ahead.
  await assert.rejects(() => launcher.pushTicket({ ticket: 8, token: 'ghp_token' }), (err) => err instanceof Refused && /busy with another operation of this kind/.test(err.message));
  daemon.repoMerge = () => ({ exit: 0, output: 'RESULT: merged botthebuilder/7-add-export into main\n' });
  assert.deepEqual(await launcher.mergeTicket({ ticket: 7 }), { merged: true, branch: 'botthebuilder/7-add-export', base: 'main' });
  assert.equal((await launcher.diffTicket({ ticket: 7 })).found, false);
  assert.ok(daemon.live['botthebuilder-repo-push'], 'the push was still running all the while');

  // When its time is up it is stopped and removed, and the caller is told.
  await outcome;
  assert.ok(Date.now() - began < 5000);
  assert.deepEqual(daemon.live, {}, 'no container is left');
  assert.equal(daemon.requests.filter((request) => request === 'DELETE /containers/botthebuilder-repo-push?force=true').length, 2, 'removed with force, which also kills it');
  // And the next push is carried out: nothing has to be restarted.
  daemon.repoPush = () => ({ exit: 0, output: 'RESULT: pushed botthebuilder/7-add-export main 0123abc4 octo/proj\n' });
  assert.equal((await launcher.pushTicket({ ticket: 7, token: 'ghp_token' })).pushed, true);

  // The limits that apply unless a test says otherwise: minutes, and the longest for the push.
  const usual = createLauncher({ docker: dockerClient(daemon.socketPath), config: readConfig(LAUNCHER_ENV), selfId: 'launcher-self' });
  daemon.repoPush = () => ({ exit: 0, output: 'RESULT: remote octo/proj\n' });
  assert.equal((await usual.pushTicket({})).remote, 'octo/proj', 'a helper that ends in time is not touched by them');
  // The push itself gives up on a connection that carries next to nothing, long before that.
  assert.match(PUSH_SCRIPT, /-c http\.lowSpeedLimit=1000 -c http\.lowSpeedTime=60 [^\n]*push --quiet/);
});

test('the launcher pushes only a ticket\'s own branch, only to the repository\'s own remote on GitHub, through a one-off container', async (t) => {
  const daemon = await fakeDocker(t);
  daemon.self = { Config: { Image: 'botthebuilder:local' } };
  const config = readConfig(LAUNCHER_ENV);
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, selfId: 'launcher-self' });
  assert.equal(config.githubUrl, 'https://github.com');
  assert.equal(readConfig({ HARNESS_GITHUB_URL: 'https://git.example.test' }).githubUrl, 'https://git.example.test');
  assert.equal('HARNESS_GITHUB_URL' in forwardedEnv({ HARNESS_GITHUB_URL: 'https://git.example.test' }), false);

  // What a caller may say: the ticket, the base branch, and a token. Anything else is refused before Docker is asked.
  for (const bad of [{ ticket: 0, token: 'x' }, { ticket: '7', token: 'x' }, { ticket: 7 }, { ticket: 7, token: 'with space' }, { ticket: 7, token: 'x', base: 'main; rm -rf /' }]) {
    await assert.rejects(() => launcher.pushTicket(bad), Refused, JSON.stringify(bad));
  }
  assert.equal(daemon.pushes.length, 0);

  daemon.repoPush = () => ({ exit: 0, output: 'RESULT: pushed botthebuilder/7-add-export main 0123abc4 octo/proj\n' });
  assert.deepEqual(await launcher.pushTicket({ ticket: 7, base: 'main', token: 'ghp_token' }), { remote: 'octo/proj', pushed: true, branch: 'botthebuilder/7-add-export', base: 'main', commit: '0123abc4' });
  const spec = daemon.pushes[0];
  assert.deepEqual(spec, pushSpec(config, { image: 'botthebuilder:local', repoPath: '/Users/me/code/project', ticket: 7, base: 'main', token: 'ghp_token' }));
  assert.deepEqual(spec.Entrypoint, ['sh', '-euc', PUSH_SCRIPT], 'a fixed script; nothing of the request is part of it');
  assert.deepEqual(spec.Env, ['TICKET_ID=7', 'WORK_BASE=main', 'HOME=/tmp', 'GITHUB_URL=https://github.com', 'GITHUB_TOKEN=ghp_token', 'GIT_TERMINAL_PROMPT=0']);
  assert.deepEqual(spec.HostConfig.Binds, ['/Users/me/code/project:/repo:ro'], 'the repository is the only mount, and read-only');
  assert.deepEqual([spec.HostConfig.NetworkMode, spec.HostConfig.ReadonlyRootfs, spec.HostConfig.CapDrop, spec.HostConfig.Privileged], ['bridge', true, ['ALL'], false], 'it needs a network to reach GitHub, and gets nothing else');
  assert.ok(!PUSH_SCRIPT.includes('ghp_') && !/push[^\n]*\$GITHUB_TOKEN@/.test(PUSH_SCRIPT), 'the token is not written into the script or an address');

  // Asking which repository the remote is: no ticket, no token, nothing pushed.
  daemon.repoPush = () => ({ exit: 0, output: 'RESULT: remote octo/proj\n' });
  assert.deepEqual(await launcher.pushTicket({}), { remote: 'octo/proj', pushed: false, branch: null, base: null, commit: null });
  assert.deepEqual(daemon.pushes[1].Env, ['TICKET_ID=', 'WORK_BASE=', 'HOME=/tmp', 'GITHUB_URL=https://github.com', 'GIT_TERMINAL_PROMPT=0']);
  // A push that fails is refused with what git said, without any credentials an address may have carried.
  daemon.repoPush = () => ({ exit: 5, output: 'remote: Permission to https://x-access-token:ghp_token@github.com/octo/proj.git denied\nThe branch botthebuilder/7-add-export could not be pushed to github.com/octo/proj (see above).\n' });
  await assert.rejects(() => launcher.pushTicket({ ticket: 7, token: 'ghp_token' }), (err) => err instanceof Refused && /could not be pushed/.test(err.message) && !err.message.includes('ghp_token'));

  // Over HTTP, as botthebuilder uses it.
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  daemon.repoPush = () => ({ exit: 0, output: 'RESULT: nothing octo/proj\n' });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/push`, { method: 'POST', body: JSON.stringify({ ticket: 9, token: 'ghp_token' }) });
  assert.deepEqual([res.status, await res.json()], [200, { remote: 'octo/proj', pushed: false, branch: null, base: null, commit: null }]);
});

test('launcher reads a ticket\'s diff through a one-off container that cannot change the repository', async (t) => {
  const daemon = await fakeDocker(t);
  const projects = mkdtempSync(join(tmpdir(), 'btb-projects-'));
  t.after(() => rmSync(projects, { recursive: true, force: true }));
  mkdirSync(join(projects, 'alpha', '.git'), { recursive: true });
  daemon.self = { Config: { Image: 'botthebuilder:local' }, HostConfig: { Binds: [`/Users/me/code:${projects}:ro`] } };
  const config = readConfig({ HARNESS_PROJECTS_MOUNT: projects });
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => '', selfId: 'launcher-self' });

  for (const request of [{}, { repo: 'alpha' }, { repo: 'alpha', ticket: '7' }, { repo: 'alpha', ticket: 0 }, { repo: 'alpha', ticket: 7, base: '--output=/repo/x' }, { repo: '../alpha', ticket: 7 }, { repo: 'missing', ticket: 7 }, { ticket: 7 }]) {
    await assert.rejects(() => launcher.diffTicket(request), Refused, JSON.stringify(request));
  }
  assert.deepEqual(daemon.diffs, [], 'nothing was started for any of those');

  const patch = 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1,2 @@\n one\n+two\n';
  daemon.repoDiff = () => ({ exit: 0, output: `RESULT: diff botthebuilder/7-add-export against main\n1\t0\tapp.js\n-\t-\tlogo.png\n3\t2\tdocs/a\tb.md\nPATCH:\n${patch}` });
  assert.deepEqual(await launcher.diffTicket({ repo: 'alpha', ticket: 7 }), {
    found: true,
    branch: 'botthebuilder/7-add-export',
    base: 'main',
    files: [
      { path: 'app.js', added: 1, removed: 0 },
      { path: 'logo.png', added: null, removed: null }, // binary
      { path: 'docs/a\tb.md', added: 3, removed: 2 },
    ],
    patch: patch.trim(),
    truncated: false,
    since: false,
    notes: [],
  });
  const spec = daemon.diffs[0];
  assert.deepEqual(spec, diffSpec(config, { image: 'botthebuilder:local', repoPath: '/Users/me/code/alpha', ticket: 7, base: '' }));
  assert.deepEqual(spec.Entrypoint, ['sh', '-euc', DIFF_SCRIPT]);
  assert.deepEqual(spec.Env, ['TICKET_ID=7', 'WORK_BASE=', 'HOME=/tmp', 'BUILT_ON=', 'SINCE=']);
  assert.deepEqual(spec.HostConfig.Binds, ['/Users/me/code/alpha:/repo:ro'], 'the repository is mounted read-only');
  assert.deepEqual([spec.HostConfig.NetworkMode, spec.HostConfig.ReadonlyRootfs, spec.HostConfig.Privileged, spec.HostConfig.CapDrop], ['none', true, false, ['ALL']]);
  assert.ok(daemon.requests.some((request) => request.includes('/containers/botthebuilder-repo-diff/logs') && request.includes('tail=all')), 'the whole output is read, not just its end');
  assert.equal(daemon.helper, null, 'the helper container is removed afterwards');

  daemon.repoDiff = () => ({ exit: 0, output: 'RESULT: nothing\n' });
  assert.deepEqual(await launcher.diffTicket({ repo: 'alpha', ticket: 8, base: 'develop' }), { found: false, branch: null, base: 'develop', files: [], patch: '', truncated: false, since: false, notes: [] });

  // A ticket built on other tickets' work, and a diff counted from the commit of the last review: the caller
  // names tickets by number and a commit by its id, nothing that could be read as an option or a path.
  const head = 'c0ffee'.repeat(7).slice(0, 40);
  for (const request of [{ built_on: '3' }, { built_on: [0] }, { built_on: ['3'] }, { built_on: [3.5] }, { built_on: Array.from({ length: 51 }, (unused, index) => index + 1) }, { since: 'HEAD' }, { since: 'c0ffee' }, { since: `${head} --output=/repo/x` }, { since: head.toUpperCase() }, { since: 7 }]) {
    await assert.rejects(() => launcher.diffTicket({ repo: 'alpha', ticket: 7, ...request }), Refused, JSON.stringify(request));
  }
  daemon.diffs.length = 0;
  daemon.repoDiff = () => ({ exit: 0, output: 'RESULT: diff botthebuilder/7-add-export against main\nNOTE: base-conflict\nNOTE: since\nNOTE: since-merged\n1\t0\tapp.js\nPATCH:\n+two\n' });
  const counted = await launcher.diffTicket({ repo: 'alpha', ticket: 7, built_on: [3, 5], since: head });
  assert.deepEqual([counted.since, counted.notes, counted.files], [true, ['base-conflict', 'since-merged'], [{ path: 'app.js', added: 1, removed: 0 }]]);
  assert.deepEqual(daemon.diffs[0].Env, ['TICKET_ID=7', 'WORK_BASE=', 'HOME=/tmp', 'BUILT_ON=3 5', `SINCE=${head}`]);
  daemon.repoDiff = () => ({ exit: 0, output: `RESULT: diff botthebuilder/9-x against main\n400000\t0\tbig.txt\nPATCH:\n${'+x\n'.repeat(140_000)}` });
  assert.equal((await launcher.diffTicket({ repo: 'alpha', ticket: 9 })).truncated, true, 'a diff as long as the limit was cut off');
  daemon.repoDiff = () => ({ exit: 3, output: "The base branch 'develop' does not exist in the repository.\n" });
  await assert.rejects(() => launcher.diffTicket({ repo: 'alpha', ticket: 9, base: 'develop' }), (err) => err instanceof Refused && /does not exist/.test(err.message));
});

test('a project can keep a download cache: a Docker volume of its own, mounted only when the human switched it on', async (t) => {
  // The launcher: the caller says yes or no; the volume follows from the repository, and no caller can name one.
  assert.deepEqual([cacheVolume('alpha'), cacheVolume('my.project_2'), cacheVolume(undefined), cacheVolume('../../etc')], ['botthebuilder-cache-alpha', 'botthebuilder-cache-my.project_2', 'botthebuilder-cache-pinned', 'botthebuilder-cache-.._.._etc']);
  const daemon = await fakeDocker(t);
  const config = readConfig(LAUNCHER_ENV);
  const launcher = createLauncher({ docker: dockerClient(daemon.socketPath), config, script: () => '' });
  for (const bad of ['yes', 1, 'my-volume', { name: 'x' }]) await assert.rejects(() => launcher.start({ agentToken: 'tok', cache: bad }), Refused, JSON.stringify(bad));
  await launcher.start({ agentToken: 'tok', cache: true });
  await settled(launcher);
  assert.deepEqual(daemon.created[0].HostConfig.Binds, ['/Users/me/code/project:/repo', 'botthebuilder-cache-pinned:/cache']);
  assert.equal(daemon.created[0].Env.at(-1), 'HARNESS_CACHE_DIR=/cache', 'and the harness is told that it is there');
  await launcher.stop();
  await launcher.start({ agentToken: 'tok' });
  await settled(launcher);
  assert.deepEqual(daemon.created[1].HostConfig.Binds, ['/Users/me/code/project:/repo'], 'not unless asked for');
  assert.ok(!daemon.created[1].Env.some((entry) => entry.startsWith('HARNESS_CACHE_DIR')), 'and then the harness does not take the empty folder of the image for a cache');
  assert.throws(() => callerEnv({ HARNESS_CACHE_DIR: '/repo' }), Refused, 'where it is mounted is not for a caller to say');

  // The board: a setting, off by default, that is passed on with every start.
  const fake = fakeLauncher();
  let clock = 1_000_000;
  const { human, itemIn, harness } = await start(t, { launcher: fake, now: () => clock });
  assert.equal((await human('PATCH', '/api/harness/config', { dep_cache: 'on' })).status, 422);
  await itemIn('To Do');
  clock += 60_000;
  await harness.tick();
  assert.equal('cache' in fake.starts[0], false);
  assert.equal((await human('PATCH', '/api/harness/config', { dep_cache: true })).data.dep_cache, true);
  await human('POST', '/api/harness/stop');
  assert.equal((await human('POST', '/api/harness/start')).status, 200);
  assert.equal(fake.starts.at(-1).cache, true);
  // Over HTTP it reaches the launcher as a plain yes or no.
  const server = http.createServer(launcher.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await launcher.stop();
  const res = await fetch(`http://127.0.0.1:${server.address().port}/start`, { method: 'POST', body: JSON.stringify({ agent_token: 'tok', cache: true }) });
  assert.equal(res.status, 200);
  await settled(launcher);
  assert.deepEqual(daemon.created.at(-1).HostConfig.Binds.at(-1), 'botthebuilder-cache-pinned:/cache');
});
