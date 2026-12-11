import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const SCRIPTS = join(here, '..', 'skills', 'ci-router', 'scripts');
export const FIXTURES = join(here, 'fixtures');

/** Run a script and collect its output. */
export function runScript(script, args, { env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], { cwd, env: { ...process.env, CI_ROUTER_API_URL: '', CI_ROUTER_API_KEY: '', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A local HTTP server answering `routes[path]` (object or function(query)) and recording requests. */
export async function stubApi(routes) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const body = typeof route === 'function' ? route(Object.fromEntries(url.searchParams)) : route;
    res.writeHead(body.__status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(body.__status ? body.body : body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}

export const CATALOG = {
  providers: [
    { id: 'provider-a', status: 'up', sizes: [{ vcpu: 2, arch: 'x64', listPriceMicroUsdPerMinute: 543 }, { vcpu: 4, arch: 'x64', listPriceMicroUsdPerMinute: 1049 }, { vcpu: 8, arch: 'x64', listPriceMicroUsdPerMinute: 2081 }, { vcpu: 2, arch: 'arm64', listPriceMicroUsdPerMinute: 100 }] },
    { id: 'provider-b', status: 'up', sizes: [{ vcpu: 2, arch: 'x64', listPriceMicroUsdPerMinute: 900 }, { vcpu: 4, arch: 'x64', listPriceMicroUsdPerMinute: 1800 }, { vcpu: 8, arch: 'x64', listPriceMicroUsdPerMinute: 3000 }] },
    { id: 'provider-c', status: 'down', sizes: [{ vcpu: 2, arch: 'x64', listPriceMicroUsdPerMinute: 1 }] },
  ],
};
