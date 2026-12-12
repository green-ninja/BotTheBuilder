// The calls the server makes to the outside: to the launcher sidecar, to a local LLM server (to find out what it
// is), to the GitHub API and to the notification address. See "Code style" in docs/CONVENTIONS.md before adding one.
import { GITHUB_TIMEOUT_MS, LLM_PROBE_TIMEOUT_MS, NOTIFY_TIMEOUT_MS } from './constants.js';

/** HTTP client for the launcher sidecar (launcher.js), which owns Docker access. */
export function launcherClient(baseUrl) {
  async function call(method, path, body) {
    const res = await fetch(baseUrl + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok && path.startsWith('/logs')) return res.text();
    const data = await res.json();
    if (!res.ok) {
      // 400: the launcher answered and refuses the request (bad repository, name or setting).
      // conflict: a merge was refused because the ticket's branch conflicts with the base branch.
      throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { refused: res.status === 400, conflict: data.conflict === true });
    }
    return data;
  }
  return {
    status: () => call('GET', '/status'),
    repos: () => call('GET', '/repos'),
    createRepo: (name) => call('POST', '/repos', { name }),
    mergeTicket: ({ repo, ticket, base }) => call('POST', '/merge', { repo, ticket, base }),
    pushTicket: ({ repo, ticket, base, token }) => call('POST', '/push', { repo, ticket, base, token }),
    diffTicket: ({ repo, ticket, base, built_on, since }) => call('POST', '/diff', { repo, ticket, base, built_on, since }),
    start: ({ agentToken, repo, env, slot = 0, cache = false }) => call('POST', '/start', { agent_token: agentToken, repo, env, slot, cache }),
    // slot: only that container; without it, all of them.
    stop: (slot = null) => call('POST', '/stop', slot === null ? undefined : { slot }),
    logs: (tail, slot = 0) => call('GET', `/logs?tail=${tail}&slot=${slot}`),
  };
}

// Both "http://host:port" and "http://host:port/v1" are accepted as the address of an LLM server.
export function llmBase(url) {
  return url.replace(/\/+$/, '').replace(/\/v1$/, '');
}

/**
 * Asks an LLM server what it is and which models it offers. Understands
 * Ollama (GET /api/tags) and everything OpenAI-compatible (GET /v1/models):
 * llama.cpp's llama-server, LM Studio, vLLM and others. Never throws; an
 * unreachable or unrecognised server gives { ok: false, error }.
 */
export async function detectLlm(url) {
  const base = llmBase(url);
  async function request(path, body) {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(LLM_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  // Model names end up in an environment variable: keep only sane single-line strings.
  const sane = (name) => typeof name === 'string' && /^[^\0-\x1f]{1,300}$/.test(name);
  const names = (list, key) => (Array.isArray(list) ? list.map((entry) => entry?.[key]).filter(sane).slice(0, 100) : null);
  try {
    const models = names((await request('/api/tags')).models, 'name');
    if (models) {
      // Ollama says per model what it can do; ask for the first few.
      const sees = await Promise.all(
        models.slice(0, 8).map((model) =>
          request('/api/show', { model })
            .then((shown) => Array.isArray(shown.capabilities) && shown.capabilities.includes('vision'))
            .catch(() => false),
        ),
      );
      return { ok: true, kind: 'ollama', models, vision: models.filter((model, index) => sees[index]), error: null };
    }
  } catch {
    // Not Ollama; try the OpenAI-compatible route.
  }
  try {
    const list = (await request('/v1/models')).data;
    const models = names(list, 'id');
    if (!models) throw new Error('the answer is not a list of models');
    // Which models accept images. A server with several models says so per model ("architecture", as
    // llama.cpp's router and OpenRouter do); llama.cpp serving one model says so in /props.
    const described = list.filter((entry) => sane(entry?.id) && Array.isArray(entry.architecture?.input_modalities));
    let vision = described.filter((entry) => entry.architecture.input_modalities.includes('image')).map((entry) => entry.id);
    if (described.length === 0 && models.length > 0) {
      const props = await request('/props').catch(() => null);
      if (props?.modalities?.vision === true) vision = models;
    }
    return { ok: true, kind: 'openai', models, vision, error: null };
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'no answer in time' : (err.cause?.code ?? err.cause?.message ?? err.message);
    return { ok: false, kind: null, models: [], vision: [], error: reason };
  }
}

/**
 * A small client for the GitHub REST API. `call(method, path, body)` answers
 * with the parsed JSON, or throws an Error that carries GitHub's own message
 * and the HTTP status.
 */
export function githubClient({ api = 'https://api.github.com', token }) {
  async function call(method, path, body) {
    const res = await fetch(api.replace(/\/+$/, '') + path, {
      method,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'BotTheBuilder', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = Array.isArray(data?.errors) && data.errors[0]?.message ? ` (${data.errors[0].message})` : '';
      throw Object.assign(new Error(`GitHub answered ${res.status}: ${data?.message ?? 'no message'}${detail}`), { status: res.status });
    }
    return data;
  }
  return { call };
}

/** Sends one notification: a JSON POST to the address the human gave. Throws if it is not accepted in time. */
export async function postNotification(url, payload) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}
