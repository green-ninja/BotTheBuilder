// The entry point of the HTTP layer: createApp builds the Express app (the security headers, the system routes,
// the lock on the human's side, the error answers), and running this file starts the server.
// The rest is in server/: the limits (constants.js), the checks of what a request sends (validation.js, csv.js),
// the workflow rules (workflow.js), the agent token and the board key (auth.js), the pipeline and the settings of
// a project (pipeline-config.js), the calls to the outside (clients.js), the harness control (harness-control.js,
// put together from harness-supervisor.js, harness-settings.js and harness-delivery.js) and the routes
// (routes-human.js, routes-agent.js). What they export for other files is passed on from here.
// Storage and the atomic state changes live in db.js.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import express from 'express';
import { openDb } from './db.js';
import { BOARD_COOKIE, COOKIE_LABEL, SAFE_METHODS, bearerOf, cookieValue, resolveBoardKey, resolveToken, sha256, unlockLink } from './server/auth.js';
import { launcherClient } from './server/clients.js';
import {
  ATTACHMENT_CSP,
  CSP,
  DOCS_CSP,
  HARNESS_TICK_MS,
  MAX_IMAGE_BYTES,
  MAX_JSON_BYTES,
  MAX_SCREENSHOT_BYTES,
  MAX_VIDEO_BYTES,
  ROOT,
} from './server/constants.js';
import { createHarnessControl } from './server/harness-control.js';
import { agentRoutes } from './server/routes-agent.js';
import { humanRoutes } from './server/routes-human.js';
import { HttpError, bodyOf } from './server/validation.js';

// What the files in server/ export for others (the tests, the scripts): server.js stays the one place to import from.
export { cookieValue, resolveBoardKey, resolveToken, unlockLink } from './server/auth.js';
export { detectLlm, githubClient, launcherClient, postNotification } from './server/clients.js';
export { NOTIFY_EVENTS, TOOLS } from './server/constants.js';
export { importRows, parseCsv } from './server/csv.js';
export { createHarnessControl } from './server/harness-control.js';
export { harnessEnv, imageEnv, llmEnv, mergeHarnessConfig, overBudget } from './server/harness-settings.js';
export {
  DEFAULT_MAX_RETURNS,
  DEFAULT_PIPELINE,
  loadPipeline,
  loadProjectSettings,
  runStats,
  sendBackTarget,
  startStep,
  validateGeneralPrompt,
  validateMaxReturns,
  validatePipeline,
  validateQuestions,
} from './server/pipeline-config.js';
export { notesText } from './server/routes-human.js';
export { planTickets, reviewPayload, sniffMedia, withoutTickets } from './server/validation.js';
export { AGENT_TRANSITIONS, checkTransition } from './server/workflow.js';

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function createApp({ db, token, harness = createHarnessControl({ db, token }), boardKey = null }) {
  const app = express();
  const expectedKey = boardKey ? sha256(boardKey) : null;
  // Compared as hashes, so that the comparison takes the same time whatever was presented.
  const matches = (value, expected) => typeof value === 'string' && value !== '' && expected !== null && timingSafeEqual(sha256(value), expected);
  const isKey = (value) => matches(value, expectedKey);
  const unlocked = boardKey ? createHmac('sha256', boardKey).update(COOKIE_LABEL).digest('hex') : null;
  const expectedCookie = unlocked ? sha256(unlocked) : null;
  const isCookie = (value) => matches(value, expectedCookie);
  // A year: the human unlocks a browser once.
  const keyCookie = () => `${BOARD_COOKIE}=${unlocked}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`;
  const forAgent = (req) => req.path.startsWith('/agent/') || req.path === '/agent'; // paths as seen under /api
  app.disable('x-powered-by');

  function existingItem(req) {
    if (!/^[1-9]\d{0,14}$/.test(req.params.id)) throw new HttpError(400, 'Item id must be a positive integer');
    const item = db.getItem(Number(req.params.id));
    if (!item) throw new HttpError(404, `Item #${req.params.id} not found`);
    return item;
  }

  /** Sends an attachment, whole or the byte range asked for (browsers need ranges to play and seek in a video). */
  function sendAttachment(req, res) {
    const item = existingItem(req);
    const file = /^[1-9]\d{0,14}$/.test(req.params.attachment) ? db.getAttachment(item.id, Number(req.params.attachment)) : undefined;
    if (!file) throw new HttpError(404, `Item #${item.id} has no attachment ${req.params.attachment.slice(0, 20)}`);
    res.set({
      'Content-Type': file.mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Content-Security-Policy': ATTACHMENT_CSP,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400', // an attachment never changes; it can only be removed
    });
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') ?? '');
    if (range && (range[1] || range[2])) {
      const last = file.size - 1;
      const start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), last) : last;
      if (start > end || start > last) return res.status(416).set('Content-Range', `bytes */${file.size}`).end();
      return res.status(206).set('Content-Range', `bytes ${start}-${end}/${file.size}`).end(file.data.subarray(start, end + 1));
    }
    return res.end(file.data);
  }

  app.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use(express.json({ limit: MAX_JSON_BYTES }));

  // --- System -------------------------------------------------------------

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/openapi.json', (req, res) => {
    res.sendFile('openapi.json', { root: ROOT });
  });

  app.get('/docs', (req, res) => {
    res.set('Content-Security-Policy', DOCS_CSP).sendFile('public/docs.html', { root: ROOT });
  });

  // --- The lock on the human's side ---------------------------------------------

  // Only the board's own page may change anything through the human's side of the API. The cookie alone does not
  // say that: it is SameSite, and a "site" ignores the port, so a page served from another port of this computer
  // (an app an agent built, opened in the same browser) would send its requests with the cookie. And with the
  // lock off there is no cookie to begin with. So a request that changes something is refused when the browser
  // says that another page sent it. A request that carries neither header is no browser's (curl, a script): it
  // is let through here and has to show the key like any other.
  app.use('/api', (req, res, next) => {
    if (SAFE_METHODS.includes(req.method) || forAgent(req)) return next();
    // Sec-Fetch-Site is the browser's own word on it ("none": the human typed the address or used a bookmark).
    // Origin names the page; it has to be this server as the browser addressed it, port included.
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    const host = String(req.get('host') ?? '').toLowerCase();
    const otherSite = site !== undefined && !['same-origin', 'none'].includes(site.toLowerCase());
    const otherOrigin = origin !== undefined && URL.parse(origin)?.host.toLowerCase() !== host;
    if (!otherSite && !otherOrigin) return next();
    const from = origin && origin !== 'null' ? `a page of ${origin.slice(0, 200)}` : 'another page';
    throw new HttpError(403, `This request was sent by ${from}, not by the board's own page, so it was refused. Only the board itself (${req.protocol}://${req.get('host') ?? 'this server'}) may change anything through this API from a browser.`);
  });

  // The link from the server's log unlocks the browser it is opened in: the key becomes a cookie and leaves the address.
  app.get('/', (req, res, next) => {
    if (!isKey(req.query.key)) return next();
    return res.set('Set-Cookie', keyCookie()).redirect(302, '/');
  });

  // Typed into the board instead: the same cookie, if the key is right.
  app.post('/api/unlock', (req, res) => {
    if (expectedKey === null) return res.json({ locked: false });
    if (!isKey(bodyOf(req).key)) throw Object.assign(new HttpError(401, 'That is not the board key. It is printed when the server starts: see "docker compose logs botthebuilder".'), { locked: true });
    return res.set('Set-Cookie', keyCookie()).json({ locked: false });
  });

  // Everything under /api that is not the agent's needs the key: as the cookie the board has, or in a header for scripts.
  app.use('/api', (req, res, next) => {
    if (expectedKey === null || forAgent(req)) return next();
    const cookie = cookieValue(req.get('cookie'), BOARD_COOKIE);
    // Earlier versions put the key itself into the cookie. A browser that was unlocked then stays unlocked, and is given the new cookie.
    if (!isCookie(cookie) && isKey(cookie)) res.set('Set-Cookie', keyCookie());
    if (isCookie(cookie) || isKey(cookie) || isKey(req.get('x-board-key')) || isKey(bearerOf(req))) return next();
    throw Object.assign(new HttpError(401, 'This board is locked. Open the link that the server printed when it started (see "docker compose logs botthebuilder"), or send the board key in the header X-Board-Key.'), { locked: true });
  });

  // --- The routes: the human's (behind the lock above), then the agent's (bearer token) ---

  humanRoutes(app, { db, harness, existingItem, sendAttachment });
  agentRoutes(app, { db, token, harness, existingItem, sendAttachment });

  // --- Static UI, 404 and errors ----------------------------------------------

  app.use(express.static(join(ROOT, 'public')));

  app.use((req, res) => {
    res.status(404).json({ error: `Not found: ${req.method} ${req.path}` });
  });

  // Express recognises error handlers by their four parameters.
  app.use((err, req, res, next) => {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    // Errors raised on purpose carry a message meant for the caller. Anything
    // else that ends up as a 5xx is a bug: log it and say nothing specific.
    const unexpected = status >= 500 && !(err instanceof HttpError);
    if (unexpected) console.error(err);
    let message = err.message;
    if (unexpected) message = 'Internal server error';
    else if (err.type === 'entity.parse.failed') message = 'Request body is not valid JSON';
    else if (err.type === 'entity.too.large') {
      // Three parsers have a limit, and the error says whose it was: an attachment, a screenshot, or a JSON body.
      if (err.limit === MAX_VIDEO_BYTES) message = `The file is too large: at most ${MAX_VIDEO_BYTES / 1024 / 1024} MB for a video and ${MAX_IMAGE_BYTES / 1024 / 1024} MB for an image.`;
      else if (err.limit === MAX_SCREENSHOT_BYTES) message = `The screenshot is too large: at most ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MB.`;
      else message = `The request body is too large: at most ${MAX_JSON_BYTES / 1024 / 1024} MB of JSON.`;
    }
    // conflict: true marks a merge refused because of conflicts, which the board offers to hand back to the agent.
    // locked: true marks an answer that only the board key changes, so that the board can ask for it.
    res.status(status).json({ error: message, ...(err.conflict === true ? { conflict: true } : {}), ...(err.locked === true ? { locked: true } : {}) });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Startup (only when run directly: `node server.js` / `npm start`)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8000);
  const dbPath = process.env.DB_PATH || './data.db';
  const db = openDb(dbPath);
  const { token, source } = resolveToken(db, process.env.AGENT_TOKEN);
  const board = resolveBoardKey(db, process.env.BOARD_KEY);
  const launcherUrl = process.env.LAUNCHER_URL;
  const harness = createHarnessControl({
    db,
    token,
    launcher: launcherUrl ? launcherClient(launcherUrl) : undefined,
    localhostAlias: process.env.LOCALHOST_ALIAS || '',
    defaultLlmUrl: process.env.LLM_URL || '',
    // Where the GitHub API is, for those whose GitHub is not github.com.
    githubApi: process.env.GITHUB_API_URL || undefined,
  });
  if (launcherUrl) {
    setInterval(() => harness.tick().catch((err) => console.error(err)), HARNESS_TICK_MS).unref();
  }

  const server = createApp({ db, token, harness, boardKey: board.key }).listen(port, host, (err) => {
    if (err) throw err;
    console.log(`BotTheBuilder listening on http://${host}:${port} (database: ${dbPath})`);
    if (source === 'env') console.log('Agent token: using AGENT_TOKEN from the environment');
    else console.log(`Agent token (${source === 'generated' ? 'newly generated and ' : ''}stored in the database): ${token}`);
    console.log(launcherUrl ? `Harness launcher: ${launcherUrl}` : 'Harness launcher: not configured (LAUNCHER_URL is not set)');
    if (board.key === null) console.log('Board key: off (BOARD_KEY=off). Anything that can reach this server can act as the human.');
    else {
      // Printed on every start, like the agent token: the log is where the human finds it again.
      console.log(`Board key (${board.source === 'env' ? 'from BOARD_KEY' : 'stored in the database'}): ${board.key}`);
      console.log(`Open the board with this link once per browser: ${unlockLink(port, board.key)}`);
    }
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      server.closeAllConnections();
    });
  }
}
