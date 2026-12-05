// The human's side of the API and the workflow: tickets, moves, comments, attachments, CSV import, archiving.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STATUSES } from '../db.js';
import { readyProblems } from '../public/ready.js';
import { parseCsv, sniffMedia } from '../server.js';
import { TOKEN, GOOD_REVIEW, MEDIA, start, fakeLauncher } from './helpers.js';

test('items: create, read, edit, delete and validation', async (t) => {
  const { human, base } = await start(t);
  const created = await human('POST', '/api/items', { title: '  Build it  ', description: '# md', priority: 1 });
  assert.equal(created.status, 201);
  assert.equal(created.data.title, 'Build it');
  assert.equal(created.data.status, 'Backlog', 'new items always start in Backlog');
  assert.equal(created.data.claimed_by, null);
  const id = created.data.id;

  assert.equal((await human('POST', '/api/items', {})).status, 422);
  assert.equal((await human('POST', '/api/items', { title: 'x', priority: 1.5 })).status, 422);
  assert.equal((await human('POST', '/api/items', { title: 'x', status: 'Done' })).data.status, 'Backlog');

  const patched = await human('PATCH', `/api/items/${id}`, { acceptance_criteria: '- works', priority: 2, status: 'Done' });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.acceptance_criteria, '- works');
  assert.equal(patched.data.priority, 2);
  assert.equal(patched.data.status, 'Backlog', 'PATCH cannot change the status');
  assert.equal((await human('PATCH', `/api/items/${id}`, { title: '' })).status, 422);

  assert.equal((await human('GET', '/api/items/abc')).status, 400);
  assert.equal((await human('GET', '/api/items/9999')).status, 404);
  const malformed = await fetch(`${base}/api/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
  assert.equal(malformed.status, 400);

  assert.equal((await human('DELETE', `/api/items/${id}`)).status, 204);
  assert.equal((await human('GET', `/api/items/${id}`)).status, 404);
});

test('human may make any move, including the documented ones', async (t) => {
  const { human, itemIn } = await start(t);
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      if (from === to) continue;
      const id = await itemIn(from);
      const res = await human('POST', `/api/items/${id}/move`, { status: to, comment: 'because' });
      assert.equal(res.status, 200, `human ${from} -> ${to}`);
      assert.equal(res.data.status, to);
    }
  }
  const id = await itemIn('Backlog');
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'Nowhere' })).status, 422);
});

test('rejection (Review -> To Do) requires a comment', async (t) => {
  const { human, itemIn } = await start(t);
  const id = await itemIn('Review');
  for (const body of [{ status: 'To Do' }, { status: 'To Do', comment: '' }, { status: 'To Do', comment: '   \n ' }]) {
    const res = await human('POST', `/api/items/${id}/move`, body);
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.match(res.data.error, /requires a comment/);
  }
  assert.equal((await human('GET', `/api/items/${id}`)).data.status, 'Review', 'item did not move');

  const ok = await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Tests are missing.' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'To Do');
  const detail = (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual(detail.comments.map((c) => [c.author, c.body]), [['human', 'Tests are missing.']]);

  // Review -> Done needs no comment.
  const other = await itemIn('Review');
  assert.equal((await human('POST', `/api/items/${other}/move`, { status: 'Done' })).status, 200);
});

test('a ticket that says too little is marked, and the harness leaves such tickets alone if the human wants that', async (t) => {
  assert.deepEqual(readyProblems({ description: 'Export the whole board as a CSV file from the top bar.', acceptance_criteria: '- a file is downloaded' }), []);
  assert.deepEqual(readyProblems({ description: 'do it', acceptance_criteria: ' ' }), ['the description says little or nothing', 'there are no acceptance criteria']);
  assert.deepEqual(readyProblems({ title: 'only a title' }), ['the description says little or nothing', 'there are no acceptance criteria']);
  assert.deepEqual(readyProblems({ description: 'x'.repeat(30), acceptance_criteria: '' }), ['there are no acceptance criteria']);

  const launcher = fakeLauncher();
  let clock = 1_000_000;
  const { human, itemIn, harness } = await start(t, { launcher, now: () => clock });
  const next = () => {
    clock += 60_000;
    return harness.tick();
  };
  assert.equal((await human('PATCH', '/api/harness/config', { require_ready: 'yes' })).status, 422);
  assert.equal((await human('PATCH', '/api/harness/config', { require_ready: true })).data.require_ready, true);
  const thin = await itemIn('To Do', { title: 'Fix it' });
  let view = await next();
  assert.deepEqual([launcher.starts.length, view.todo, view.unready, view.state], [0, 0, [{ id: thin, title: 'Fix it', project: '' }], 'idle'], 'it stays in To Do, and that is not an error');
  // Once the human has filled it in, it is taken.
  await human('PATCH', `/api/items/${thin}`, { description: 'The export button does nothing when the board is empty.', acceptance_criteria: '- an empty board exports a header row' });
  view = await next();
  assert.deepEqual([launcher.starts.length, view.unready], [1, []]);
  // Without the setting, every ticket is taken as before.
  const other = await itemIn('To Do', { title: 'Another thin one' });
  await human('PATCH', '/api/harness/config', { require_ready: false });
  await human('POST', `/api/items/${thin}/move`, { status: 'Done' });
  launcher.state = { state: 'exited', exit_code: 0 };
  await next();
  assert.equal(launcher.starts.at(-1).env.HARNESS_TICKET, String(other));
});

test('images and videos can be attached to a ticket; what a file is, is decided by its content', async (t) => {
  const { human, agent, base, itemIn, db } = await start(t);
  const id = await itemIn('Backlog', { title: 'Button is misplaced' });
  const upload = async (name, data, type = 'application/octet-stream', item = id) => {
    const res = await fetch(`${base}/api/items/${item}/attachments${name === null ? '' : `?name=${encodeURIComponent(name)}`}`, { method: 'POST', headers: { 'Content-Type': type }, body: data });
    return { status: res.status, data: await res.json() };
  };
  assert.deepEqual([(await human('GET', `/api/items/${id}`)).data.attachments, (await human('GET', '/api/items')).data[0].attachment_count], [[], 0]);

  // Each format is recognised by its first bytes, whatever the sender calls it, and gets the matching type and extension.
  assert.deepEqual(Object.entries(MEDIA).map(([kind, data]) => [kind, sniffMedia(data)?.mime]), [
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
    ['gif', 'image/gif'],
    ['webp', 'image/webp'],
    ['mp4', 'video/mp4'],
    ['mov', 'video/quicktime'],
    ['webm', 'video/webm'],
  ]);
  const shot = await upload('Screen Shot 2026-11-29.png', MEDIA.png, 'image/png');
  assert.equal(shot.status, 201);
  assert.deepEqual([shot.data.name, shot.data.mime, shot.data.size, shot.data.item_id, shot.data.data], ['Screen Shot 2026-11-29.png', 'image/png', MEDIA.png.length, id, undefined]);
  assert.deepEqual([(await upload('photo.png', MEDIA.jpeg, 'image/png')).data.name, (await upload('clip', MEDIA.mp4, 'text/plain')).data.mime], ['photo.jpg', 'video/mp4'], 'the content decides, not the label');
  // Names: only the last path segment, no control characters, a default if nothing usable is left.
  assert.deepEqual(
    [(await upload('../../etc/passwd.gif', MEDIA.gif)).data.name, (await upload('C:\\Users\\me\\a"b<c>.webp', MEDIA.webp)).data.name, (await upload(null, MEDIA.webm)).data.name, (await upload('...', MEDIA.mov)).data.name],
    ['passwd.gif', 'abc.webp', 'video.webm', 'video.mov'],
  );

  // What is not one of those formats is not stored, whatever it claims to be.
  for (const [data, type] of [[Buffer.from('<html><script>alert(1)</script></html>'), 'image/png'], [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), 'image/svg+xml'], [Buffer.from('%PDF-1.7 and more text here'), 'application/pdf'], [Buffer.from('short'), 'image/png'], [Buffer.alloc(0), 'image/png']]) {
    const res = await upload('x.png', data, type);
    assert.equal(res.status, 422, type);
    assert.match(res.data.error, /Only those can be attached|must be the file itself/);
  }
  assert.equal((await human('POST', `/api/items/${id}/attachments`, { name: 'x' })).status, 422, 'a JSON body is not a file');
  const huge = await upload('huge.png', Buffer.concat([MEDIA.png, Buffer.alloc(20 * 1024 * 1024)]));
  assert.equal(huge.status, 413);
  assert.match(huge.data.error, /The image is too large: at most 20 MB/);
  assert.equal((await upload('x.png', MEDIA.png, 'image/png', 999)).status, 404);

  // The ticket lists its attachments, the card count follows, and the activity log names the files.
  const detail = (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual(detail.attachments.map((entry) => [entry.name, entry.mime]), [
    ['Screen Shot 2026-11-29.png', 'image/png'],
    ['photo.jpg', 'image/jpeg'],
    ['clip.mp4', 'video/mp4'],
    ['passwd.gif', 'image/gif'],
    ['abc.webp', 'image/webp'],
    ['video.webm', 'video/webm'],
    ['video.mov', 'video/quicktime'],
  ]);
  assert.equal((await human('GET', '/api/items')).data[0].attachment_count, 7);
  assert.equal(detail.activity.at(-1).detail, 'attachments (added video.mov)');

  // Fetching one: the stored bytes, under the type that was found, and never as something a browser would run.
  const file = await fetch(`${base}/api/items/${id}/attachments/${shot.data.id}`);
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), MEDIA.png);
  assert.deepEqual([file.headers.get('content-type'), file.headers.get('x-content-type-options'), file.headers.get('accept-ranges')], ['image/png', 'nosniff', 'bytes']);
  assert.equal(file.headers.get('content-disposition'), "inline; filename*=UTF-8''Screen%20Shot%202026-11-29.png");
  assert.match(file.headers.get('content-security-policy'), /^default-src 'none'/);
  // A part of it, as a browser asks for when it plays a video.
  const part = await fetch(`${base}/api/items/${id}/attachments/${shot.data.id}`, { headers: { Range: 'bytes=2-5' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), Buffer.from(await part.arrayBuffer())], [206, `bytes 2-5/${MEDIA.png.length}`, MEDIA.png.subarray(2, 6)]);
  const tail = await fetch(`${base}/api/items/${id}/attachments/${shot.data.id}`, { headers: { Range: 'bytes=-4' } });
  assert.deepEqual([tail.status, Buffer.from(await tail.arrayBuffer())], [206, MEDIA.png.subarray(-4)]);
  const open = await fetch(`${base}/api/items/${id}/attachments/${shot.data.id}`, { headers: { Range: 'bytes=10-' } });
  assert.deepEqual([open.status, (await open.arrayBuffer()).byteLength], [206, MEDIA.png.length - 10]);
  assert.equal((await fetch(`${base}/api/items/${id}/attachments/${shot.data.id}`, { headers: { Range: 'bytes=999999-' } })).status, 416);
  const other = await itemIn('Backlog');
  for (const path of [`/api/items/${other}/attachments/${shot.data.id}`, `/api/items/${id}/attachments/999`, `/api/items/${id}/attachments/abc`]) assert.equal((await human('GET', path)).status, 404, path);

  // The agent can see and fetch them, but not add or remove any.
  const forAgent = (await agent('GET', `/items/${id}`)).data;
  assert.deepEqual([forAgent.attachments.length, forAgent.attachment_count, forAgent.attachments[0].name], [7, 7, 'Screen Shot 2026-11-29.png']);
  const fetched = await fetch(`${base}/api/agent/items/${id}/attachments/${shot.data.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.deepEqual([fetched.status, Buffer.from(await fetched.arrayBuffer())], [200, MEDIA.png]);
  assert.equal((await fetch(`${base}/api/agent/items/${id}/attachments/${shot.data.id}`)).status, 401);
  assert.equal((await agent('POST', `/items/${id}/attachments`, {})).status, 404);
  assert.equal((await agent('DELETE', `/items/${id}/attachments/${shot.data.id}`)).status, 404);

  // At most ten per ticket; removing one makes room.
  for (let n = 8; n <= 10; n++) assert.equal((await upload(`more-${n}.png`, MEDIA.png)).status, 201);
  const eleventh = await upload('one-too-many.png', MEDIA.png);
  assert.equal(eleventh.status, 409);
  assert.match(eleventh.data.error, /already has 10 attachments\. Remove one first\./);
  assert.equal((await human('DELETE', `/api/items/${id}/attachments/${shot.data.id}`)).status, 204);
  assert.equal((await human('DELETE', `/api/items/${id}/attachments/${shot.data.id}`)).status, 404);
  assert.equal((await human('GET', `/api/items/${id}/attachments/${shot.data.id}`)).status, 404);
  assert.equal((await upload('room-again.png', MEDIA.png)).status, 201);
  assert.equal((await human('GET', `/api/items/${id}`)).data.activity.at(-2).detail, 'attachments (removed Screen Shot 2026-11-29.png)');
  // Deleting the ticket deletes its files.
  await human('DELETE', `/api/items/${id}`);
  assert.deepEqual(db.listAttachments(id), []);
});

test('a ticket has an assignee: the agent that took it, kept while the work is reviewed and after it is done', async (t) => {
  const launcher = fakeLauncher();
  let clock = Date.parse('2026-11-30T09:00:00Z');
  const { human, agent, itemIn, harness } = await start(t, { launcher, now: () => clock });
  await human('PUT', '/api/harness/pipeline', { steps: [{ name: 'Build', kind: 'code', prompt: 'b' }] });
  await human('PATCH', '/api/harness/config', { model: 'sonnet' });
  const id = await itemIn('To Do', { title: 'Add export' });
  const item = async () => (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual([(await item()).assignee, (await item()).assignments], [null, []], 'nobody\'s until an agent takes it');

  // Taking it makes the agent the assignee.
  clock += 60_000;
  await harness.tick();
  const claimed = await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  assert.deepEqual([claimed.data.assignee, claimed.data.claimed_by], ['aider', 'aider']);
  assert.deepEqual((await human('GET', '/api/items')).data.map((entry) => entry.assignee), ['aider'], 'the board is told, for the card');
  assert.deepEqual((await agent('GET', '/items?status=In%20Progress')).data.map((entry) => entry.assignee), ['aider'], 'and so are agents');
  // The harness run records who did it and with which model.
  assert.deepEqual([(await item()).runs[0].agent, (await item()).runs[0].model], ['aider', 'sonnet']);

  // Handed over for review and approved: it is still that agent's ticket, although the agent no longer holds it.
  await agent('POST', `/items/${id}/step`, { step: 0, output: 'built' });
  const review = await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  assert.deepEqual([review.data.status, review.data.assignee, review.data.claimed_by], ['Review', 'aider', null]);
  await human('PATCH', '/api/harness/config', { merge_on_done: false });
  assert.deepEqual([(await human('POST', `/api/items/${id}/move`, { status: 'Done' })).data.assignee, (await human('POST', `/api/items/${id}/move`, { status: 'Review' })).data.assignee], ['aider', 'aider']);

  // Rejected: back in To Do it is nobody's again, and whoever takes it next becomes the assignee.
  const rejected = await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Handle the empty case.' });
  assert.equal(rejected.data.assignee, null);
  const again = await agent('POST', `/items/${id}/claim`, { agent: 'second-agent' });
  assert.deepEqual([again.data.assignee, again.data.claimed_by], ['second-agent', 'second-agent']);
  // Who has worked on it stays on record, in order.
  const history = (await item()).assignments;
  assert.deepEqual(history.map((entry) => entry.agent), ['aider', 'second-agent']);
  assert.ok(history.every((entry) => !Number.isNaN(Date.parse(entry.at))));
  assert.deepEqual((await agent('GET', `/items/${id}`)).data.assignments.map((entry) => entry.agent), ['aider', 'second-agent'], 'an agent can see who worked on it before');

  // The human taking it out of an agent's hands by moving it: to Backlog it is unassigned, to Review it keeps its assignee.
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'Review' })).data.assignee, 'second-agent');
  assert.equal((await human('POST', `/api/items/${id}/move`, { status: 'Backlog' })).data.assignee, null);
  // A ticket the human puts In Progress by hand has no assignee: no agent took it.
  assert.deepEqual([(await human('POST', `/api/items/${id}/move`, { status: 'In Progress' })).data.assignee, (await item()).claimed_by], [null, null]);
  // The assignee cannot be set from outside; it follows from who claims.
  assert.equal((await human('PATCH', `/api/items/${id}`, { assignee: 'someone' })).data.assignee, null);
});

test('activity log records every status change and comment with its actor', async (t) => {
  const { human, agent, itemIn } = await start(t);
  const id = await itemIn('To Do');
  await agent('POST', `/items/${id}/claim`, { agent: 'bot' });
  await agent('POST', `/items/${id}/comment`, { body: 'Halfway there.' });
  await agent('POST', `/items/${id}/review`, GOOD_REVIEW);
  await human('POST', `/api/items/${id}/move`, { status: 'To Do', comment: 'Not yet.' });
  await human('POST', `/api/items/${id}/comments`, { body: 'One more thing.' });
  await agent('POST', `/items/${id}/comment`, { body: 'Question?', agent: 'bot-2' });

  const { activity, comments } = (await human('GET', `/api/items/${id}`)).data;
  assert.deepEqual(
    activity.map((a) => [a.actor, a.action, a.from_status, a.to_status]),
    [
      ['human', 'created', null, 'Backlog'],
      ['human', 'status', 'Backlog', 'To Do'],
      ['bot', 'status', 'To Do', 'In Progress'],
      ['bot', 'comment', null, null],
      ['bot', 'status', 'In Progress', 'Review'],
      ['bot', 'comment', null, null],
      ['human', 'status', 'Review', 'To Do'],
      ['human', 'comment', null, null],
      ['human', 'comment', null, null],
      ['bot-2', 'comment', null, null],
    ],
  );
  assert.ok(activity.every((a) => !Number.isNaN(Date.parse(a.created_at))));
  assert.match(activity[4].detail, /docs updated: docs\/CHANGELOG\.md/);
  assert.deepEqual(comments.map((c) => c.author), ['bot', 'bot', 'human', 'human', 'bot-2']);
  assert.equal((await human('POST', `/api/items/${id}/comments`, { body: ' ' })).status, 422);
});

test('move and reorder keep column positions consistent', async (t) => {
  const { human, itemIn } = await start(t);
  const [a, b, c] = [await itemIn('To Do'), await itemIn('To Do'), await itemIn('To Do')];
  const column = async (status) =>
    (await human('GET', `/api/items?status=${encodeURIComponent(status)}`)).data.map((i) => [i.id, i.position]);

  assert.deepEqual(await column('To Do'), [[a, 0], [b, 1], [c, 2]]);
  await human('POST', `/api/items/${c}/reorder`, { position: 0 });
  assert.deepEqual(await column('To Do'), [[c, 0], [a, 1], [b, 2]]);
  await human('POST', `/api/items/${c}/reorder`, { position: 99 });
  assert.deepEqual(await column('To Do'), [[a, 0], [b, 1], [c, 2]]);
  assert.equal((await human('POST', `/api/items/${c}/reorder`, {})).status, 422);
  assert.equal((await human('POST', `/api/items/${c}/reorder`, { position: -1 })).status, 422);

  const d = await itemIn('Backlog');
  await human('POST', `/api/items/${d}/move`, { status: 'To Do', position: 1 });
  assert.deepEqual(await column('To Do'), [[a, 0], [d, 1], [b, 2], [c, 3]]);
  await human('POST', `/api/items/${a}/move`, { status: 'Done' });
  assert.deepEqual(await column('Done'), [[a, 0]]);
});

test('parseCsv handles quoting, line ends, separators and blank lines', () => {
  const fields = (text) => parseCsv(text).map((record) => record.fields);
  assert.deepEqual(fields('a,b\n1,2\n'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(fields('a,b\r\n1,2'), [['a', 'b'], ['1', '2']], 'CRLF and no trailing newline');
  assert.deepEqual(fields('﻿a,b\n"x, y","say ""hi"""\n'), [['a', 'b'], ['x, y', 'say "hi"']], 'BOM, quoted separator, escaped quote');
  assert.deepEqual(fields('a,b\n"line 1\nline 2",z\n'), [['a', 'b'], ['line 1\nline 2', 'z']], 'line break inside quotes');
  assert.deepEqual(fields('a,b\n\n  \n1,\n'), [['a', 'b'], ['1', '']], 'blank lines skipped, empty last field kept');
  assert.deepEqual(fields('a;b\n1,5;2\n'), [['a', 'b'], ['1,5', '2']], 'semicolon separated');
  assert.deepEqual(fields('a\tb\n1, 2\t3\n'), [['a', 'b'], ['1, 2', '3']], 'tab separated');
  assert.deepEqual(parseCsv('a,b\n\n"x\ny",1\nlast,2').map((record) => record.line), [1, 3, 5], 'records know their first line');
  assert.throws(() => parseCsv('a,b\n1,"open\n2,3'), /Line 2: a quoted field/);
});

test('CSV import creates every row as a Backlog item', async (t) => {
  const { human } = await start(t);
  await human('POST', '/api/items', { title: 'Already here' });

  const csv = [
    'Title,Priority,Acceptance Criteria,description',
    'Add CSV export,1,"- Button on the page\n- Opens in Excel","Users need to export, quickly"',
    '',
    '  Fix login redirect  ,,,',
    'Third,0',
  ].join('\r\n');
  const res = await human('POST', '/api/items/import', { csv });
  assert.equal(res.status, 201);
  assert.deepEqual(
    res.data.map((i) => [i.title, i.priority, i.description, i.acceptance_criteria, i.status, i.position]),
    [
      ['Add CSV export', 1, 'Users need to export, quickly', '- Button on the page\n- Opens in Excel', 'Backlog', 1],
      ['Fix login redirect', 3, '', '', 'Backlog', 2],
      ['Third', 0, '', '', 'Backlog', 3],
    ],
    'header names are case-insensitive, columns in any order, empty priority gets the default, rows keep their order',
  );
  assert.equal((await human('GET', '/api/items?status=Backlog')).data.length, 4);
  const detail = (await human('GET', `/api/items/${res.data[0].id}`)).data;
  assert.deepEqual(detail.activity.map((a) => [a.actor, a.action, a.to_status]), [['human', 'created', 'Backlog']]);

  // Cells pasted from a spreadsheet are tab-separated; a title-only list works too.
  const pasted = await human('POST', '/api/items/import', { csv: 'title\tpriority\nFrom a sheet, with a comma\t2\n' });
  assert.deepEqual(pasted.data.map((i) => [i.title, i.priority]), [['From a sheet, with a comma', 2]]);
  const titles = await human('POST', '/api/items/import', { csv: 'title\nOne\nTwo\n' });
  assert.deepEqual(titles.data.map((i) => i.title), ['One', 'Two']);
});

test('CSV import is all or nothing and explains what to fix', async (t) => {
  const { human, agent } = await start(t);
  const bad = [
    [{}, /csv is required/],
    [{ csv: '   ' }, /csv is required/],
    [{ csv: ['title'] }, /csv is required/],
    [{ csv: 'title,description' }, /no items below it/],
    [{ csv: 'description,priority\nx,1' }, /must contain a "title" column/],
    [{ csv: 'Fix login,2\nAdd export,1' }, /first line must be a header row.*Unknown column\(s\): "fix_login", "2"/],
    [{ csv: 'title,status\nx,Done' }, /Unknown column\(s\): "status"/],
    [{ csv: 'title,title\nx,y' }, /more than once/],
    [{ csv: 'title,priority\nok,1\n,2' }, /Line 3: title is required/],
    [{ csv: 'title,priority\nok,high' }, /Line 2: priority must be a non-negative integer/],
    [{ csv: 'title,priority\nok,-1' }, /Line 2: priority must be/],
    [{ csv: 'title,priority\nFix a, b, c,1' }, /Line 2: has 4 fields but the header has 2/],
    [{ csv: `title\n${'x'.repeat(201)}` }, /Line 2: title must be at most 200/],
    [{ csv: 'title,description\nok,"never closed' }, /Line 2: a quoted field/],
    [{ csv: `title\n${'x\n'.repeat(1001)}` }, /at most 1000/],
  ];
  for (const [body, message] of bad) {
    const res = await human('POST', '/api/items/import', body);
    assert.equal(res.status, 422, JSON.stringify(body).slice(0, 80));
    assert.match(res.data.error, message);
  }

  // One bad line among good ones: every problem is listed and nothing is created.
  const mixed = await human('POST', '/api/items/import', { csv: 'title,priority\nGood one,1\n,2\nAlso good,3\nBad priority,soon\n' });
  assert.equal(mixed.status, 422);
  assert.match(mixed.data.error, /Nothing was imported\. 2 line\(s\) need fixing:\nLine 3: title is required.*\nLine 5: priority must be/);
  assert.deepEqual((await human('GET', '/api/items')).data, [], 'no item was created by any failed import');

  // Creating items is a human action: there is no agent import.
  assert.equal((await agent('POST', '/items/import', { csv: 'title\nx' })).status, 404);
  assert.deepEqual((await human('GET', '/api/items')).data, []);
});

test('archiving hides an item without deleting it, and unarchiving brings it back', async (t) => {
  const { human, itemIn } = await start(t);
  const [a, b, c] = [await itemIn('Done'), await itemIn('Done'), await itemIn('Done')];
  await human('POST', `/api/items/${a}/comments`, { body: 'Keep this.' });
  const ids = async (query = '') => (await human('GET', `/api/items${query}`)).data.map((i) => i.id);

  const archived = await human('POST', `/api/items/${a}/archive`);
  assert.equal(archived.status, 200);
  assert.ok(!Number.isNaN(Date.parse(archived.data.archived_at)), 'archived_at is a timestamp');
  assert.equal(archived.data.status, 'Done', 'the status is kept');

  assert.deepEqual(await ids(), [b, c], 'hidden by default');
  assert.deepEqual(await ids('?archived=false'), [b, c]);
  assert.deepEqual(await ids('?archived=true'), [a], 'only archived');
  assert.deepEqual((await ids('?archived=all')).sort(), [a, b, c], 'both');
  assert.deepEqual(await ids('?archived=true&status=Backlog'), [], 'combines with the status filter');
  assert.equal((await human('GET', '/api/items?archived=yes')).status, 422);

  // Not deleted: the item, its comments and its history are all still there.
  const detail = (await human('GET', `/api/items/${a}`)).data;
  assert.deepEqual(detail.comments.map((comment) => comment.body), ['Keep this.']);
  assert.deepEqual(detail.activity.map((entry) => [entry.actor, entry.action]).slice(-2), [['human', 'comment'], ['human', 'archived']]);

  // Archiving twice changes nothing and logs nothing.
  const again = await human('POST', `/api/items/${a}/archive`);
  assert.equal(again.data.archived_at, archived.data.archived_at);
  assert.equal((await human('GET', `/api/items/${a}`)).data.activity.length, detail.activity.length);

  // Frozen while archived: no moves; editing and commenting still work.
  for (const [path, body] of [[`/api/items/${a}/move`, { status: 'To Do' }], [`/api/items/${a}/reorder`, { position: 0 }]]) {
    const res = await human('POST', path, body);
    assert.equal(res.status, 409, path);
    assert.match(res.data.error, /is archived\. Unarchive it before moving it\./);
  }
  assert.equal((await human('PATCH', `/api/items/${a}`, { title: 'Renamed in the archive' })).status, 200);
  assert.equal((await human('POST', `/api/items/${a}/comments`, { body: 'Note.' })).status, 201);

  // The rest of the column is ordered as if the archived item were not there.
  await human('POST', `/api/items/${c}/reorder`, { position: 0 });
  assert.deepEqual(await ids('?status=Done'), [c, b]);

  const back = await human('POST', `/api/items/${a}/unarchive`);
  assert.equal(back.status, 200);
  assert.equal(back.data.archived_at, null);
  assert.equal(back.data.title, 'Renamed in the archive');
  assert.deepEqual(await ids('?status=Done'), [c, b, a], 'back at the bottom of its column');
  assert.equal((await human('POST', `/api/items/${a}/unarchive`)).data.archived_at, null, 'unarchiving twice is harmless');
  const actions = (await human('GET', `/api/items/${a}`)).data.activity.map((entry) => entry.action);
  assert.deepEqual(actions.filter((action) => action.endsWith('archived')), ['archived', 'unarchived']);
  assert.equal((await human('POST', `/api/items/${a}/move`, { status: 'Backlog' })).status, 200, 'movable again');

  assert.equal((await human('POST', '/api/items/9999/archive')).status, 404);
  assert.equal((await human('POST', '/api/items/9999/unarchive')).status, 404);
  // An archived item can still be deleted for good.
  await human('POST', `/api/items/${b}/archive`);
  assert.equal((await human('DELETE', `/api/items/${b}`)).status, 204);
});

test('a request that is too large is told which limit it went over', async (t) => {
  const { human, agent, base, itemIn } = await start(t);
  const id = await itemIn('To Do');
  // A JSON body: one megabyte. It used to be answered with the limits for videos and images.
  const big = await human('POST', '/api/items', { title: 'Too much', description: 'x'.repeat(1024 * 1024) });
  assert.deepEqual([big.status, big.data.error], [413, 'The request body is too large: at most 1 MB of JSON.']);
  assert.equal((await human('POST', `/api/items/${id}/comments`, { body: 'y'.repeat(1024 * 1024 + 10) })).data.error, 'The request body is too large: at most 1 MB of JSON.');
  assert.equal((await agent('POST', `/items/${id}/comment`, { body: 'z'.repeat(1024 * 1024 + 10) })).data.error, 'The request body is too large: at most 1 MB of JSON.');
  assert.equal((await human('POST', '/api/items', { title: 'Fits', description: 'x'.repeat(90_000) })).status, 201);
  // A file for a ticket, and a screenshot from the harness, have limits of their own and are told those.
  const video = await fetch(`${base}/api/items/${id}/attachments?name=film.mp4`, { method: 'POST', body: Buffer.concat([MEDIA.mp4, Buffer.alloc(100 * 1024 * 1024)]) });
  assert.deepEqual([video.status, (await video.json()).error], [413, 'The file is too large: at most 100 MB for a video and 20 MB for an image.']);
  await agent('POST', `/items/${id}/claim`, { agent: 'aider' });
  const shot = await fetch(`${base}/api/agent/items/${id}/screenshots?step=0`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: Buffer.concat([MEDIA.png, Buffer.alloc(8 * 1024 * 1024)]) });
  assert.deepEqual([shot.status, (await shot.json()).error], [413, 'The screenshot is too large: at most 8 MB.']);
});
