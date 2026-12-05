// The agent token and the board key: where they come from, and how what a request presents is read.
// The checks themselves are middleware in createApp (server.js) and in the agent's routes (routes-agent.js).
import { createHash, randomBytes } from 'node:crypto';

/**
 * AGENT_TOKEN from the environment wins. Otherwise use the token stored in
 * the database, generating and persisting one on first run.
 */
export function resolveToken(db, envToken) {
  if (envToken) return { token: envToken, source: 'env' };
  const stored = db.getSetting('agent_token');
  if (stored) return { token: stored, source: 'db' };
  const token = randomBytes(32).toString('hex');
  db.setSetting('agent_token', token);
  return { token, source: 'generated' };
}

/**
 * The board key: what the human's side of the API asks for, so that an agent
 * container, which can reach the server too, cannot act as the human (approve
 * its own work, change the settings). BOARD_KEY from the environment wins;
 * "off" switches the lock off. Otherwise the key stored in the database is
 * used, and one is generated and stored on first run. Returns { key, source }
 * with key null if the lock is off.
 */
export function resolveBoardKey(db, envKey) {
  if (['off', 'none', 'false', '0'].includes(String(envKey ?? '').toLowerCase())) return { key: null, source: 'off' };
  if (envKey) return { key: envKey, source: 'env' };
  const stored = db.getSetting('board_key');
  if (stored) return { key: stored, source: 'db' };
  const key = randomBytes(24).toString('hex');
  db.setSetting('board_key', key);
  return { key, source: 'generated' };
}

export const BOARD_COOKIE = 'btb_key';
// What the cookie holds is made from the board key and this label, not the key itself: a cookie that is read
// somewhere (a browser profile, a proxy log) then gives away no key that also works in a header.
export const COOKIE_LABEL = 'botthebuilder board cookie v1';
// Requests with these methods change nothing, so it does not matter which page sent them.
export const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

export function sha256(text) {
  return createHash('sha256').update(text).digest();
}

/**
 * The value of the cookie `name` in a Cookie header, or undefined. Only the
 * first "=" of a pair separates name and value: a value may contain more of
 * them (base64 ends in "=").
 */
export function cookieValue(header, name) {
  for (const pair of String(header ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at > 0 && pair.slice(0, at).trim() === name) return pair.slice(at + 1).trim();
  }
  return undefined;
}

/** What follows "Bearer " in an Authorization header, whole (a key may contain a space), or undefined. */
export function bearerOf(req) {
  return /^bearer (.+)$/i.exec(req.get('authorization') ?? '')?.[1];
}

/**
 * The link that unlocks a browser, as printed when the server starts. The key
 * is encoded: in an address "+" would be read as a space, and "&", "#" or
 * "=" would cut the key short.
 */
export function unlockLink(port, key) {
  return `http://127.0.0.1:${port}/?key=${encodeURIComponent(key)}`;
}
