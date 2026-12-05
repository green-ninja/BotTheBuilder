// What the test files share: a real server on a random port with an in-memory database, stand-ins for the launcher,
// and what is found out once (where the repository is, whether python3 and git are installed).
// It holds no tests. `node --test` runs it all the same, as it does every .js file under test/, and counts it as
// one more entry that passed.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../db.js';
import { createApp, createHarnessControl } from '../server.js';

export const ROOT = join(import.meta.dirname, '..');

/**
 * The script of the page as one text: `public/app.js` and every module under `public/app/`. For the tests that
 * look for a piece of the page's code, whichever of these files it is in.
 */
export function pageScript() {
  const modules = readdirSync(join(ROOT, 'public', 'app')).sort().map((name) => join('app', name));
  return ['app.js', ...modules].map((file) => readFileSync(join(ROOT, 'public', file), 'utf8')).join('\n');
}
export const TOKEN = 'test-token';
// Some tests run real tools; they are skipped where those are not installed.
export const python = ['python3', 'python'].find((name) => spawnSync(name, ['--version']).status === 0);
export const hasGit = spawnSync('git', ['--version']).status === 0;
export const GOOD_REVIEW = { summary: 'Done on branch feat/x. Test with npm test.', docs_updated: true, docs_files: ['docs/CHANGELOG.md'] };
// The first bytes of each kind of file that can be attached, followed by filler: enough to be recognised.
const filler = Buffer.from(' the rest of the file does not matter here');
export const MEDIA = {
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), filler]),
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), filler]),
  gif: Buffer.concat([Buffer.from('GIF89a'), filler]),
  webp: Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'latin1'), filler]),
  mp4: Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1'), filler]),
  mov: Buffer.concat([Buffer.from('\x00\x00\x00\x14ftypqt  ', 'latin1'), filler]),
  webm: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), filler]),
};

export async function start(t, { launcher, now, ...harnessOptions } = {}) {
  const db = openDb(':memory:');
  const harness = createHarnessControl({ db, token: TOKEN, launcher, now, ...harnessOptions });
  const app = createApp({ db, token: TOKEN, harness });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, headers: res.headers };
  }
  const human = call;
  const agent = (method, path, body) => call(method, `/api/agent${path}`, body, { Authorization: `Bearer ${TOKEN}` });

  /** Creates an item and (as the human admin) puts it in `status`. */
  async function itemIn(status, fields = {}) {
    const { data } = await human('POST', '/api/items', { title: `Item for ${status}`, ...fields });
    if (status !== 'Backlog') await human('POST', `/api/items/${data.id}/move`, { status });
    return data.id;
  }

  return { db, base, human, agent, itemIn, harness };
}

/** A server whose human side is locked with `key`. `call` follows no redirect, so that the answer to the link can be looked at. */
export async function lockedBoard(t, key) {
  const db = openDb(':memory:');
  const server = await new Promise((resolve) => {
    const s = createApp({ db, token: TOKEN, boardKey: key }).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { body, headers = {} } = {}) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, headers: res.headers };
  };
  return { db, base, call };
}

/** Stands in for the launcher sidecar and records what it was asked to do. */
export function fakeLauncher(initial = { state: 'idle', exit_code: null }) {
  const fake = {
    calls: [],
    starts: [], // the payload of every start
    state: initial,
    fail: false,
    refuse: null, // message with which the next starts are refused
    cannotStart: null, // reason why a container fails to come up after a start was accepted
    defaultRepo: '/host/pinned-repo', // as if HARNESS_REPO were set in .env; null = nothing pinned
    available: ['alpha', 'beta'],
    async status() {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      return { default_repo: fake.defaultRepo, env_names: ['OPENAI_API_KEY'], agent: 'aider', ...fake.state };
    },
    async repos() {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      return { projects_dir: '/Users/me/code', repos: fake.available, default_repo: fake.defaultRepo };
    },
    merges: [], // every request to merge a ticket's branch
    mergeRefuse: null, // message with which merges are refused
    mergeConflict: false, // whether that refusal is because of a conflict
    mergeFinds: true, // whether the ticket has a branch to merge
    async mergeTicket(payload) {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      fake.merges.push(payload);
      if (fake.mergeRefuse) throw Object.assign(new Error(fake.mergeRefuse), { refused: true, conflict: fake.mergeConflict });
      return fake.mergeFinds ? { merged: true, branch: `botthebuilder/${payload.ticket}-some-title`, base: payload.base || 'main' } : { merged: false, branch: null, base: null };
    },
    diffs: [], // every request for a ticket's changes
    diffRefuse: null,
    diffFinds: true,
    async diffTicket(payload) {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      fake.diffs.push(payload);
      if (fake.diffRefuse) throw Object.assign(new Error(fake.diffRefuse), { refused: true });
      if (!fake.diffFinds) return { found: false, branch: null, base: payload.base || null, files: [], patch: '', truncated: false };
      return { found: true, branch: `botthebuilder/${payload.ticket}-some-title`, base: payload.base || 'main', files: [{ path: 'app.js', added: 2, removed: 1 }], patch: 'diff --git a/app.js b/app.js\n+new line\n', truncated: false };
    },
    pushes: [], // every request to push a ticket's branch to GitHub, or to say which repository the remote is
    pushRefuse: null,
    remote: 'octo/proj', // the GitHub repository the project's remote points at
    async pushTicket(payload) {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      fake.pushes.push(payload);
      if (fake.pushRefuse) throw Object.assign(new Error(fake.pushRefuse), { refused: true });
      if (payload.ticket === undefined) return { remote: fake.remote, pushed: false, branch: null, base: null, commit: null };
      return { remote: fake.remote, pushed: true, branch: `botthebuilder/${payload.ticket}-some-title`, base: payload.base || 'main', commit: `c0ffee${payload.ticket}` };
    },
    async createRepo(name) {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      if (fake.available.includes(name)) throw Object.assign(new Error(`"${name}" already exists in the projects folder.`), { refused: true });
      fake.calls.push(`create ${name}`);
      fake.available = [...fake.available, name].sort();
      return fake.repos();
    },
    async start(payload) {
      if (fake.fail) throw new Error('connect ECONNREFUSED');
      if (fake.refuse) throw Object.assign(new Error(fake.refuse), { refused: true });
      fake.calls.push(`start ${payload.agentToken}`);
      fake.starts.push(payload);
      fake.state = fake.cannotStart ? { state: 'idle', exit_code: null, detail: fake.cannotStart } : { state: 'running', exit_code: null };
      return fake.status();
    },
    async stop() {
      fake.calls.push('stop');
      fake.state = { state: 'exited', exit_code: 143, stopped: true };
      return fake.status();
    },
    async logs(tail) {
      return `last ${tail} lines`;
    },
  };
  return fake;
}

/**
 * Plays a harness container that did its job and exited cleanly: the tickets
 * it could take have left To Do, and a new ticket has arrived meanwhile.
 */
export async function runFinished({ human, itemIn }, launcher) {
  for (const item of (await human('GET', '/api/items?status=To%20Do')).data) {
    await human('POST', `/api/items/${item.id}/move`, { status: 'Done' });
  }
  await itemIn('To Do');
  launcher.state = { state: 'exited', exit_code: 0 };
}

/** A launcher stand-in that runs up to `count` harness containers side by side, as the real one does. */
export function parallelLauncher(count) {
  const fake = fakeLauncher();
  const idle = (slot) => ({ slot, state: 'idle', exit_code: null, ticket: null, stopped: false, detail: null, started_at: null, finished_at: null });
  fake.slots = Array.from({ length: count }, (unused, slot) => idle(slot));
  fake.status = async () => {
    if (fake.fail) throw new Error('connect ECONNREFUSED');
    const { slot, ticket, ...first } = fake.slots[0];
    return { default_repo: fake.defaultRepo, env_names: [], agent: 'aider', ...first, max_slots: count, slots: fake.slots.map((entry) => ({ ...entry })) };
  };
  fake.start = async (payload) => {
    fake.starts.push(payload);
    fake.slots[payload.slot] = { ...idle(payload.slot), state: 'running', ticket: Number(payload.env.HARNESS_TICKET) };
    return fake.status();
  };
  // Without a slot it stops every container; with one, only that.
  fake.stop = async (slot = null) => {
    fake.calls.push(slot === null ? 'stop' : `stop ${slot}`);
    for (const entry of fake.slots) if (entry.state === 'running' && (slot === null || entry.slot === slot)) Object.assign(entry, { state: 'exited', exit_code: 143, stopped: true });
    return fake.status();
  };
  fake.logs = async (tail, slot) => `log of slot ${slot}`;
  /** Plays the container in `slot` coming to its end. */
  fake.exit = (slot, exit_code = 0) => Object.assign(fake.slots[slot], { state: 'exited', exit_code });
  return fake;
}

// A pipeline with a shape, used by several tests. Its stages: Plan; Build; Review and Tests side by side; Fix; QA.
// From Review and Tests a ticket skips Fix when both are satisfied, and goes on to Fix when one is not. QA sends back to Build.
export const SHAPED = [
  { name: 'Plan', kind: 'analyse', prompt: 'Plan it.' },
  { name: 'Build', kind: 'code', prompt: 'Build it.' },
  { name: 'Review', kind: 'analyse', prompt: 'Review it.', on_done: 5, on_send_back: 4 },
  { name: 'Tests', kind: 'test', command: 'npm test', parallel: true },
  { name: 'Fix', kind: 'code', prompt: 'Fix it.' },
  { name: 'QA', kind: 'analyse', prompt: 'Check it.', on_send_back: 1 },
];
