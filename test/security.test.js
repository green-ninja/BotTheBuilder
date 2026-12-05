// Who may do what: the agent token, the board key that locks the human's side, and the check of where a request
// comes from.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from '../db.js';
import { cookieValue, unlockLink, resolveBoardKey, resolveToken } from '../server.js';
import { ROOT, TOKEN, GOOD_REVIEW, start, lockedBoard } from './helpers.js';

test('GET /healthz needs no auth', async (t) => {
  const { human } = await start(t);
  const res = await human('GET', '/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true });
});

test('agent endpoints require the bearer token; human endpoints do not', async (t) => {
  const { human, agent, itemIn } = await start(t);
  const id = await itemIn('To Do');
  const agentRoutes = [
    ['GET', '/api/agent/next'],
    ['GET', '/api/agent/items'],
    ['GET', `/api/agent/items/${id}`],
    ['GET', '/api/agent/instructions'],
    ['GET', '/api/agent/pipeline'],
    ['POST', `/api/agent/items/${id}/step`, { step: 0, output: 'x' }],
    ['POST', `/api/agent/items/${id}/claim`, { agent: 'a' }],
    ['POST', `/api/agent/items/${id}/comment`, { body: 'x' }],
    ['POST', `/api/agent/items/${id}/review`, GOOD_REVIEW],
  ];
  for (const [method, path, body] of agentRoutes) {
    const missing = await human(method, path, body);
    assert.equal(missing.status, 401, `${method} ${path} without a token`);
    assert.equal(missing.headers.get('www-authenticate'), 'Bearer');
    const wrong = await human(method, path, body, { Authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401, `${method} ${path} with a wrong token`);
    const basic = await human(method, path, body, { Authorization: `Basic ${TOKEN}` });
    assert.equal(basic.status, 401, `${method} ${path} with the wrong scheme`);
  }
  assert.equal((await human('GET', `/api/items/${id}`)).data.status, 'To Do', 'rejected requests changed nothing');

  assert.equal((await agent('GET', '/next')).status, 200);
  assert.equal((await human('GET', '/api/items')).status, 200);

  const instructions = await agent('GET', '/instructions');
  assert.equal(instructions.status, 200);
  assert.match(instructions.headers.get('content-type'), /^text\/plain/);
  assert.equal(instructions.data, readFileSync(join(ROOT, 'AGENT_API.md'), 'utf8'));
});

test('the human\'s side of the API is locked with a board key, so that an agent cannot act as the human', async (t) => {
  // The key: from the environment, else generated once and kept; "off" switches the lock off.
  const store = openDb(':memory:');
  assert.deepEqual(resolveBoardKey(store, 'my-own-key'), { key: 'my-own-key', source: 'env' });
  assert.deepEqual(resolveBoardKey(store, 'off'), { key: null, source: 'off' });
  const generated = resolveBoardKey(store, undefined);
  assert.deepEqual([generated.source, /^[0-9a-f]{48}$/.test(generated.key)], ['generated', true]);
  assert.deepEqual(resolveBoardKey(store, ''), { key: generated.key, source: 'db' }, 'the same one at every later start');
  store.close();

  const KEY = 'board-key-for-the-test';
  const { call } = await lockedBoard(t, KEY);
  const asAgent = { Authorization: `Bearer ${TOKEN}` };
  const asHuman = { 'X-Board-Key': KEY };

  // Without the key, nothing of the human's side answers. What is not secret still does.
  for (const [method, path] of [['GET', '/api/items'], ['POST', '/api/items'], ['GET', '/api/projects'], ['GET', '/api/harness'], ['PATCH', '/api/harness/config'], ['GET', '/api/plans'], ['GET', '/api/lessons'], ['GET', '/api/no-such-route']]) {
    const res = await call(method, path);
    assert.deepEqual([res.status, res.data.locked], [401, true], `${method} ${path}`);
    assert.match(res.data.error, /This board is locked\. Open the link that the server printed/);
  }
  for (const path of ['/healthz', '/', '/app.js', '/openapi.json', '/docs']) assert.equal((await call('GET', path)).status, 200, path);

  // With it: as a header for scripts, as a bearer token, or as the cookie the board gets.
  const created = await call('POST', '/api/items', { body: { title: 'Mine' }, headers: asHuman });
  assert.equal(created.status, 201);
  const id = created.data.id;
  assert.equal((await call('GET', '/api/items', { headers: { Authorization: `Bearer ${KEY}` } })).status, 200);
  assert.equal((await call('GET', '/api/items', { headers: { 'X-Board-Key': 'wrong' } })).status, 401);
  const wrong = await call('POST', '/api/unlock', { body: { key: 'guess' } });
  assert.deepEqual([wrong.status, wrong.data.locked, wrong.headers.get('set-cookie')], [401, true, null]);
  const unlocked = await call('POST', '/api/unlock', { body: { key: KEY } });
  assert.deepEqual([unlocked.status, unlocked.data], [200, { locked: false }]);
  const cookie = unlocked.headers.get('set-cookie');
  assert.match(cookie, /^btb_key=[0-9a-f]{64}; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Strict$/, 'kept for a year, out of reach of scripts and of other sites');
  // The cookie does not hold the key but a value made from it, which opens the board as a cookie and as nothing else.
  const made = cookie.split(';')[0].split('=')[1];
  assert.equal(made, createHmac('sha256', KEY).update('botthebuilder board cookie v1').digest('hex'));
  const withCookie = await call('GET', '/api/items', { headers: { Cookie: `other=1; btb_key=${made}` } });
  assert.deepEqual([withCookie.status, withCookie.headers.get('set-cookie')], [200, null]);
  assert.equal((await call('GET', '/api/items', { headers: { 'X-Board-Key': made } })).status, 401);
  assert.equal((await call('GET', '/api/items', { headers: { Authorization: `Bearer ${made}` } })).status, 401);
  assert.equal((await call('GET', '/api/items', { headers: { Cookie: 'btb_key=nope' } })).status, 401);
  // A browser that was unlocked by an earlier version has the key itself in its cookie: it stays unlocked and gets the new cookie.
  const old = await call('GET', '/api/items', { headers: { Cookie: 'other=1; btb_key=board-key-for-the-test' } });
  assert.deepEqual([old.status, old.headers.get('set-cookie')], [200, cookie]);
  // The link from the log does the same and takes the key out of the address.
  const link = await call('GET', `/?key=${KEY}`);
  assert.deepEqual([link.status, link.headers.get('location'), link.headers.get('set-cookie')], [302, '/', cookie]);
  const badLink = await call('GET', '/?key=guess');
  assert.deepEqual([badLink.status, badLink.headers.get('set-cookie')], [200, null]);

  // The point of it: an agent has its token, which opens the agent's routes and nothing else.
  await call('POST', `/api/items/${id}/move`, { body: { status: 'To Do' }, headers: asHuman });
  assert.equal((await call('POST', `/api/agent/items/${id}/claim`, { body: { agent: 'aider' }, headers: asAgent })).status, 200);
  assert.equal((await call('POST', `/api/agent/items/${id}/review`, { body: GOOD_REVIEW, headers: asAgent })).status, 200);
  for (const headers of [asAgent, {}, { 'X-Board-Key': TOKEN }, { Cookie: `btb_key=${TOKEN}` }]) {
    const approve = await call('POST', `/api/items/${id}/move`, { body: { status: 'Done' }, headers });
    assert.equal(approve.status, 401, 'it cannot approve its own work');
    assert.equal((await call('PATCH', '/api/harness/config', { body: { merge_on_done: false }, headers })).status, 401, 'nor change the settings');
  }
  assert.equal((await call('GET', `/api/items/${id}`, { headers: asHuman })).data.status, 'Review');
  // And the board key is not an agent token.
  assert.equal((await call('GET', '/api/agent/next', { headers: asHuman })).status, 401);
  assert.equal((await call('GET', '/api/agent/next', { headers: { Authorization: `Bearer ${KEY}` } })).status, 401);
  assert.equal((await call('POST', `/api/items/${id}/move`, { body: { status: 'Done' }, headers: asHuman })).data.status, 'Done');

  // With the lock switched off (no key), everything is as open as it used to be.
  const open = await start(t);
  assert.equal((await open.human('GET', '/api/items')).status, 200);
  assert.deepEqual((await open.human('POST', '/api/unlock', { key: 'anything' })).data, { locked: false });
});

test('a board key of any characters unlocks a browser and keeps it unlocked: "=", "+", "/", a space, ";"', async (t) => {
  // Only the first "=" of a cookie separates its name from its value.
  assert.equal(cookieValue('a=1; btb_key=abc+/=; z=2', 'btb_key'), 'abc+/=');
  assert.equal(cookieValue('btb_key=a=b=c==', 'btb_key'), 'a=b=c==');
  assert.equal(cookieValue('x_btb_key=1;btb_key = v ; btb_key=second', 'btb_key'), 'v');
  assert.equal(cookieValue('btb_key', 'btb_key'), undefined);
  assert.equal(cookieValue(undefined, 'btb_key'), undefined);
  // The link in the log carries the key so that it arrives as it is.
  assert.equal(unlockLink(8000, 'abc+/='), 'http://127.0.0.1:8000/?key=abc%2B%2F%3D');
  assert.equal(unlockLink(8000, '5d0e77'), 'http://127.0.0.1:8000/?key=5d0e77');

  for (const key of ['abc+/=', 'a=b=c==', 'two words', 'semi;colon', 'both; of = them', 'q?k=v&x#y%20']) {
    const { call } = await lockedBoard(t, key);
    // Typed into the board.
    const typed = await call('POST', '/api/unlock', { body: { key } });
    assert.deepEqual([typed.status, typed.data], [200, { locked: false }], key);
    const cookie = typed.headers.get('set-cookie');
    assert.match(cookie, /^btb_key=[0-9a-f]{64}; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Strict$/, `${key}: nothing of the key is in the cookie, so nothing in it can break the cookie`);
    // Through the link, as the server prints it.
    const link = await call('GET', new URL(unlockLink(8000, key)).pathname + new URL(unlockLink(8000, key)).search);
    assert.deepEqual([link.status, link.headers.get('location'), link.headers.get('set-cookie')], [302, '/', cookie], key);
    // And it stays unlocked: the cookie the browser sends back opens the board, next to other cookies.
    const sent = cookie.split(';')[0];
    for (const header of [sent, `theme=dark; ${sent}`, `${sent}; other=a=b`]) assert.equal((await call('GET', '/api/items', { headers: { Cookie: header } })).status, 200, `${key}: ${header}`);
    assert.equal((await call('POST', '/api/items', { body: { title: 'Mine' }, headers: { Cookie: sent } })).status, 201, key);
    // Scripts: the key in a header, whole.
    assert.equal((await call('GET', '/api/items', { headers: { 'X-Board-Key': key } })).status, 200, key);
    assert.equal((await call('GET', '/api/items', { headers: { Authorization: `Bearer ${key}` } })).status, 200, key);
    assert.equal((await call('GET', '/api/items', { headers: { Authorization: `Bearer ${key}x` } })).status, 401, key);
    assert.equal((await call('GET', '/api/items', { headers: { Authorization: `Bearer ${key.split(' ')[0].slice(0, -1)}` } })).status, 401, `${key}: a part of the key is not the key`);
  }

  // A cookie that holds such a key itself, as earlier versions set it, used to be cut off at the "=": now it is read whole.
  for (const key of ['abc+/=', 'a=b=c==']) {
    const { call } = await lockedBoard(t, key);
    const old = await call('GET', '/api/items', { headers: { Cookie: `theme=dark; btb_key=${key}` } });
    assert.equal(old.status, 200, key);
    assert.match(old.headers.get('set-cookie'), /^btb_key=[0-9a-f]{64}; /, 'and replaced by the new one');
    assert.equal((await call('GET', '/api/items', { headers: { Cookie: `btb_key=${key.split('=')[0]}` } })).status, 401, 'what the old parsing made of it is not the key');
  }

  // The agent token is read whole in the same way.
  const { agent } = await start(t);
  assert.equal((await agent('GET', '/next')).status, 204);
});

test('only the board\'s own page may change anything through the human\'s side of the API, with or without the lock', async (t) => {
  const KEY = 'board-key-for-the-test';
  const locked = await lockedBoard(t, KEY);
  const open = await start(t); // as with BOARD_KEY=off
  const unlocked = await locked.call('POST', '/api/unlock', { body: { key: KEY } });
  const cookie = unlocked.headers.get('set-cookie').split(';')[0];
  const openBoard = { base: open.base, call: (method, path, { body, headers } = {}) => open.human(method, path, body, headers) };

  for (const [board, auth, name] of [[locked, { Cookie: cookie }, 'locked'], [openBoard, {}, 'lock off']]) {
    const own = new URL(board.base).origin;
    const port = Number(new URL(board.base).port);
    const send = (method, path, headers, body) => board.call(method, path, { body, headers: { ...auth, ...headers } });
    const id = (await send('POST', '/api/items', {}, { title: 'A ticket' })).data.id;

    // A page served from another port of the same computer is the same "site" for the cookie, and still another page.
    const foreign = [
      { Origin: `http://127.0.0.1:${port + 1}` },
      { Origin: 'http://localhost:3000' },
      { Origin: `http://localhost:${port}` }, // another name for this computer is another origin
      { Origin: 'https://evil.example' },
      { Origin: 'null' }, // a sandboxed frame, a file
      { Origin: 'not an origin' },
      { 'Sec-Fetch-Site': 'same-site' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site', Origin: own }, // the browser's own word counts
      { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://localhost:3000' },
    ];
    // Among them the routes that need no JSON body: the ones a plain form or a fetch without preflight could reach.
    const changing = [
      ['POST', `/api/items/${id}/archive`],
      ['POST', `/api/items/${id}/move`, { status: 'Done' }],
      ['POST', `/api/items/${id}/replay`],
      ['POST', `/api/items/${id}/resume`],
      ['POST', '/api/harness/start'],
      ['POST', '/api/harness/stop'],
      ['POST', '/api/unlock', { key: KEY }],
      ['PATCH', '/api/harness/config', { merge_on_done: false }],
      ['PUT', '/api/harness/pipeline', { steps: null }],
      ['DELETE', `/api/items/${id}`],
    ];
    for (const headers of foreign) {
      for (const [method, path, body] of changing) {
        const res = await send(method, path, headers, body);
        assert.equal(res.status, 403, `${name}: ${method} ${path} with ${JSON.stringify(headers)}`);
        assert.match(res.data.error, /^This request was sent by (a page of \S+|a page of not an origin|another page), not by the board's own page, so it was refused\. Only the board itself \(http:\/\/127\.0\.0\.1:\d+\) may change anything through this API from a browser\.$/);
        assert.equal(res.headers.get('set-cookie'), null);
      }
    }
    assert.match((await send('POST', `/api/items/${id}/archive`, { Origin: 'http://localhost:3000' })).data.error, /^This request was sent by a page of http:\/\/localhost:3000, /);
    const still = (await send('GET', `/api/items/${id}`, {})).data;
    assert.deepEqual([still.status, still.archived_at], ['Backlog', null], `${name}: nothing happened`);
    assert.equal((await send('GET', '/api/items?archived=all', {})).data.length, 1, `${name}: and no replay was made`);

    // The board's own page: the browser says same-origin, and names this server as the origin.
    for (const headers of [{ Origin: own }, { 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Site': 'same-origin', Origin: own }, { 'Sec-Fetch-Site': 'none' }]) {
      assert.equal((await send('POST', `/api/items/${id}/archive`, headers)).status, 200, `${name}: ${JSON.stringify(headers)}`);
      assert.equal((await send('POST', `/api/items/${id}/unarchive`, headers)).status, 200);
    }
    // No browser at all (curl, a script): as before.
    assert.equal((await send('POST', `/api/items/${id}/archive`, {})).status, 200, `${name}: neither header`);
    // Reading changes nothing, so it is not refused here; what protects the data is the key.
    assert.equal((await send('GET', '/api/items', { Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'same-site' })).status, 200);
    assert.equal((await send('GET', '/healthz', { Origin: 'http://localhost:3000' })).status, 200);

    // The agent's side has its own token and is no browser's business: it is left as it was.
    const todo = (await send('POST', '/api/items', {}, { title: 'For the agent' })).data.id;
    await send('POST', `/api/items/${todo}/move`, {}, { status: 'To Do' });
    const claim = await board.call('POST', `/api/agent/items/${todo}/claim`, { body: { agent: 'aider' }, headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'cross-site' } });
    assert.deepEqual([claim.status, claim.data.claimed_by], [200, 'aider'], name);
  }

  // On a locked board, a request from the board's own page still needs the key.
  assert.equal((await locked.call('POST', '/api/items', { body: { title: 'x' }, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 401);
});

test('agent token: env wins, otherwise generated once and persisted', () => {
  const db = openDb(':memory:');
  assert.deepEqual(resolveToken(db, 'from-env'), { token: 'from-env', source: 'env' });
  assert.equal(db.getSetting('agent_token'), undefined, 'an env token is not written to the database');

  const first = resolveToken(db, undefined);
  assert.equal(first.source, 'generated');
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(resolveToken(db, ''), { token: first.token, source: 'db' });
  db.close();
});
