import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GovernorDaemon } from '../daemon.js';
import { EnqueueError, errMsg, type UsageGovernor } from '../governor.js';
import { coercePolicyInput, deletePolicy, listPolicies, PolicyError, upsertPolicy } from '../policies.js';
import { DEFAULT_SETTINGS, getSettings, SettingsError, updateSettings } from '../settings.js';
import { snapshot } from '../stats.js';
import type { DispatchRequest } from '../types.js';

export interface ServerOptions {
  host?: string;
  port?: number;
  /** When set, every /api request must send `Authorization: Bearer <token>`. */
  apiToken?: string;
  daemon?: GovernorDaemon;
}

const here = path.dirname(fileURLToPath(import.meta.url));

function loadPage(name: string): string {
  // dist/web/*.html after build; src/web/*.html when run from source (tests).
  for (const dir of [here, path.join(here, '..', '..', 'src', 'web')]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  throw new Error(`missing web asset ${name}`);
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Local web UI and JSON API: /dashboard (live stats), /settings (policies and global knobs).
 *
 * Cloudroom's public docs describe no plugin UI surface, so the governor serves its own,
 * bound to 127.0.0.1. Guards against other web pages driving it from a browser:
 *  - Host header must be localhost/127.0.0.1 (blocks DNS rebinding).
 *  - Writes need Content-Type: application/json (a cross-site form can't send that
 *    without a CORS preflight, which this server never approves).
 *  - Optional bearer token (GOVERNOR_API_TOKEN).
 */
export function createServer(gov: UsageGovernor, opts: ServerOptions = {}): http.Server {
  const pages = { dashboard: loadPage('dashboard.html'), settings: loadPage('settings.html') };

  return http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, { error: errMsg(err) });
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    checkHost(req);

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '')) {
      res.writeHead(302, { Location: '/dashboard' }).end();
      return;
    }
    if (method === 'GET' && (url.pathname === '/dashboard' || url.pathname === '/settings')) {
      const html = url.pathname === '/dashboard' ? pages.dashboard : pages.settings;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }
    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true, daemon: opts.daemon?.health ?? null });
      return;
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not found');

    checkToken(req);
    // DELETE carries no body; browsers preflight it cross-origin anyway.
    if (method === 'POST' || method === 'PUT') checkJson(req);

    const route = `${method} ${url.pathname}`;
    const policyMatch = /^\/api\/policies\/(.+)$/.exec(url.pathname);
    const cancelMatch = /^\/api\/queue\/([\w-]+)\/cancel$/.exec(url.pathname);

    if (route === 'GET /api/status') {
      sendJson(res, 200, { ...snapshot(gov), daemon: opts.daemon?.health ?? null });
    } else if (route === 'GET /api/policies') {
      sendJson(res, 200, { policies: listPolicies(gov.db) });
    } else if (policyMatch && method === 'PUT') {
      const body = await readJson(req);
      const modelId = decodeURIComponent(policyMatch[1]!);
      try {
        const policy = upsertPolicy(gov.db, coercePolicyInput({ ...body, model_id: modelId }), gov.clock.now());
        gov.event('policy_updated', { model_id: modelId, detail: JSON.stringify(body).slice(0, 1000) });
        sendJson(res, 200, { policy });
      } catch (err) {
        if (err instanceof PolicyError) throw new HttpError(400, err.message);
        throw err;
      }
    } else if (policyMatch && method === 'DELETE') {
      const modelId = decodeURIComponent(policyMatch[1]!);
      try {
        deletePolicy(gov.db, modelId);
        gov.event('policy_deleted', { model_id: modelId });
        sendJson(res, 200, { deleted: modelId });
      } catch (err) {
        if (err instanceof PolicyError) throw new HttpError(409, err.message);
        throw err;
      }
    } else if (route === 'GET /api/settings') {
      sendJson(res, 200, { settings: getSettings(gov.db), defaults: DEFAULT_SETTINGS });
    } else if (route === 'PUT /api/settings') {
      const body = await readJson(req);
      try {
        const settings = updateSettings(gov.db, body);
        gov.event('settings_updated', { detail: JSON.stringify(body).slice(0, 1000) });
        sendJson(res, 200, { settings });
      } catch (err) {
        if (err instanceof SettingsError) throw new HttpError(400, err.message);
        throw err;
      }
    } else if (route === 'POST /api/enqueue') {
      const body = await readJson(req);
      try {
        const result = gov.enqueue(body as unknown as DispatchRequest);
        void (opts.daemon ? opts.daemon.runOnce() : gov.tick()).catch(() => undefined);
        sendJson(res, 202, result);
      } catch (err) {
        if (err instanceof EnqueueError) throw new HttpError(400, err.message);
        throw err;
      }
    } else if (cancelMatch && method === 'POST') {
      const ok = gov.cancel(cancelMatch[1]!);
      sendJson(res, ok ? 200 : 404, ok ? { cancelled: cancelMatch[1] } : { error: 'not queued' });
    } else if (route === 'POST /api/tick') {
      const result = opts.daemon ? await opts.daemon.runOnce() : { reconcile: null, tick: await gov.tick() };
      sendJson(res, 200, result);
    } else {
      throw new HttpError(404, 'not found');
    }
  }

  function checkHost(req: http.IncomingMessage) {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const allowed = new Set(['localhost', '127.0.0.1', '::1', opts.host ?? '127.0.0.1']);
    if (!allowed.has(host)) throw new HttpError(403, 'host not allowed');
  }

  function checkToken(req: http.IncomingMessage) {
    if (!opts.apiToken) return;
    if (req.headers.authorization !== `Bearer ${opts.apiToken}`) throw new HttpError(401, 'missing or wrong API token');
  }

  function checkJson(req: http.IncomingMessage) {
    const ct = req.headers['content-type'] ?? '';
    if (!ct.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'writes need Content-Type: application/json');
  }
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'body must be a JSON object');
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });
}
