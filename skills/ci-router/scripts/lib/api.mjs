/**
 * CI Router API client. Reads the key only from CI_ROUTER_API_KEY, sends it only to a CI Router
 * host, never follows redirects, never prints the key.
 */
export const DEFAULT_API = 'https://api.ci-router.com';
const TIMEOUT_MS = 15_000;

export class ApiError extends Error {
  constructor(message, { status = null, code = null, exitCode = 1 } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.exitCode = exitCode;
  }
}

/**
 * The API origin. CI_ROUTER_API_URL may name another CI Router host (https, *.ci-router.com) or a
 * local server (http on 127.0.0.1, localhost or [::1]), so the key never goes to a host that a
 * prompt injection picked.
 */
export function apiBase(env = process.env) {
  const raw = env.CI_ROUTER_API_URL;
  if (!raw) return DEFAULT_API;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError('CI_ROUTER_API_URL is not a URL', { exitCode: 2 });
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const ciRouterHost = url.hostname === 'ci-router.com' || url.hostname.endsWith('.ci-router.com');
  if (!((url.protocol === 'https:' && ciRouterHost) || (url.protocol === 'http:' && loopback)))
    throw new ApiError('CI_ROUTER_API_URL must be an https ci-router.com host or a local http server', {
      exitCode: 2,
    });
  return url.origin;
}

export function requireKey(env = process.env) {
  const key = env.CI_ROUTER_API_KEY;
  if (!key || !/^[A-Za-z0-9_.-]{8,200}$/.test(key))
    throw new ApiError(
      'CI_ROUTER_API_KEY is not set. Ask the user to create a key on the dashboard API keys page and export it in the shell. Never put a key in a command, a URL or a file.',
      { exitCode: 2 },
    );
  return key;
}

function queryString(query) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    params.set(name, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** Call `path` under the API. `auth: false` is for the public endpoints, which need no key. */
export async function call(path, { query, method = 'GET', auth = true, fetchImpl = fetch, env = process.env } = {}) {
  const headers = { accept: 'application/json', 'user-agent': 'ci-router-skill' };
  if (auth) headers.authorization = `Bearer ${requireKey(env)}`;
  let response;
  try {
    response = await fetchImpl(`${apiBase(env)}${path}${queryString(query)}`, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      `could not reach the CI Router API (${error?.name === 'TimeoutError' ? 'timed out' : 'network error'})`,
    );
  }
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const code = typeof body?.error === 'string' ? body.error : null;
    const s = response.status;
    const exitCode = s === 401 || s === 403 ? 2 : s === 404 ? 3 : s === 429 ? 4 : 1;
    const hint =
      s === 401
        ? 'the key is missing, unknown or revoked'
        : s === 403
          ? 'this key may not call that endpoint'
          : s === 429
            ? `rate limited, retry after ${response.headers.get('retry-after') ?? 'a few'} seconds`
            : s === 404
              ? 'not found, or it belongs to another team'
              : code === 'invalid_query'
                ? 'the query is invalid'
                : 'the API returned an error';
    throw new ApiError(`${method} ${path} answered ${s}${code ? ` ${code}` : ''}: ${hint}`, {
      status: s,
      code,
      exitCode,
    });
  }
  return body;
}

export const get = (path, query, options = {}) => call(path, { query, ...options });
