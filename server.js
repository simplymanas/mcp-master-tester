#!/usr/bin/env node
// MCP Master Tester — backend
// Bridges the browser UI to any MCP server over stdio, Streamable HTTP or SSE.
// Author: @simplymanas

import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  Client, StreamableHTTPClientTransport, SSEClientTransport,
  checkResourceAllowed, discoverOAuthProtectedResourceMetadata, discoverAuthorizationServerMetadata,
  extractWWWAuthenticateParams, IssuerMismatchError,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { protocolOptions } from './public/protocol.js';

// Report our real version to servers in the initialize handshake (clientInfo).
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

const PORT = Number(process.env.PORT ?? 6280);
const HOST = '127.0.0.1'; // local only: this process can spawn commands
const sessions = new Map();
const LOG_LEVEL_KEY = 'io.modelcontextprotocol/logLevel';
const outputValidators = new AjvJsonSchemaValidator();

// ---------- session ----------

class Session {
  constructor(config) {
    this.id = randomUUID();
    this.config = config;
    this.subscribers = new Set();
    this.backlog = [];
    this.pendingElicitations = new Map();
    this.stderrTail = [];
    this.tools = new Map(); // name → definition, from the latest tools/list, to check call results with
    this.logLevel = undefined; // 2026-07-28: sent with each request instead of logging/setLevel
  }

  get modern() {
    return this.client?.getProtocolEra() === 'modern';
  }

  emit(event) {
    const entry = { ts: Date.now(), ...event };
    this.backlog.push(entry);
    if (this.backlog.length > 2000) this.backlog.shift();
    const line = `data: ${JSON.stringify(entry)}\n\n`;
    for (const res of this.subscribers) res.write(line);
  }

  buildTransport() {
    const c = this.config;
    if (c.transport === 'stdio') {
      if (!c.command) throw httpError(400, 'stdio transport requires a command');
      const t = new StdioClientTransport({
        command: c.command,
        args: c.args ?? [],
        env: c.env ?? {},
        cwd: c.cwd || undefined,
        stderr: 'pipe',
      });
      t.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        this.stderrTail.push(text);
        if (this.stderrTail.length > 50) this.stderrTail.shift();
        this.emit({ type: 'stderr', text });
      });
      return t;
    }
    if (!c.url) throw httpError(400, `${c.transport} transport requires a URL`);
    const url = new URL(c.url);
    const requestInit = { headers: c.headers ?? {} };
    // Capture the actual challenge, without making a second MCP request.
    const captureChallenge = async (input, init) => {
      const response = await fetch(input, init);
      if (response.status === 401) {
        this.oauthChallenge = extractWWWAuthenticateParams(response);
      }
      return response;
    };
    const options = { requestInit, ...(c.discoverOAuth === true && { fetch: captureChallenge }) };
    if (c.transport === 'http') return new StreamableHTTPClientTransport(url, options);
    if (c.transport === 'sse') return new SSEClientTransport(url, options);
    throw httpError(400, `Unknown transport: ${c.transport}`);
  }

  // Log every JSON-RPC frame in both directions.
  tap(transport) {
    const send = transport.send.bind(transport);
    transport.send = (msg, opts) => {
      this.emit({ type: 'rpc', dir: 'out', msg });
      return send(msg, opts);
    };
    let handler;
    Object.defineProperty(transport, 'onmessage', {
      configurable: true,
      get: () => handler,
      set: (fn) => {
        handler = fn && ((msg, extra) => {
          this.emit({ type: 'rpc', dir: 'in', msg });
          fn(msg, extra);
        });
      },
    });
  }

  async connect() {
    let versions;
    try { versions = protocolOptions(this.config.protocol ?? 'auto'); } catch (err) { throw httpError(400, err.message.replace('--protocol', 'protocol')); }
    this.client = new Client(
      { name: 'mcp-master-tester', version: VERSION },
      {
        capabilities: { elicitation: {} },
        ...versions,
        // A tester shows what the server sends now, so lists are never served from the SDK's cache.
        defaultCacheTtlMs: 0,
      },
    );
    this.registerHandlers();
    this.transport = this.buildTransport();
    this.tap(this.transport);
    this.client.onclose = () => this.emit({ type: 'closed' });
    this.client.onerror = (err) => this.emit({ type: 'error', message: err.message });
    await this.client.connect(this.transport);
    await this.listen();
  }

  // 2026-07-28 servers send list changes only on a subscriptions/listen stream the client opens.
  // Earlier versions send them unasked, to the same handlers.
  async listen() {
    const caps = this.client.getServerCapabilities() ?? {};
    const filter = {
      ...(caps.tools?.listChanged && { toolsListChanged: true }),
      ...(caps.resources?.listChanged && { resourcesListChanged: true }),
      ...(caps.prompts?.listChanged && { promptsListChanged: true }),
    };
    if (!this.modern || !Object.keys(filter).length) return;
    try {
      this.subscription = await this.client.listen(filter);
    } catch (err) {
      this.emit({ type: 'error', message: `Could not subscribe to list changes: ${err.message}` });
    }
  }

  registerHandlers() {
    const c = this.client;
    c.setNotificationHandler('notifications/message', (n) => this.emit({ type: 'log', params: n.params }));
    c.setNotificationHandler('notifications/tools/list_changed', () => this.emit({ type: 'list_changed', kind: 'tools' }));
    c.setNotificationHandler('notifications/resources/list_changed', () => this.emit({ type: 'list_changed', kind: 'resources' }));
    c.setNotificationHandler('notifications/prompts/list_changed', () => this.emit({ type: 'list_changed', kind: 'prompts' }));

    // Server asks the user for input (API keys, confirmations, ...): forward to the UI and wait.
    // On 2026-07-28 the SDK gets these from an input_required result and retries the call with the answer.
    c.setRequestHandler('elicitation/create', (req) => {
      if (this.subscribers.size === 0) throw new Error('No UI attached to answer elicitation');
      const reqId = randomUUID();
      this.emit({ type: 'elicit', reqId, params: req.params });
      return new Promise((resolve) => this.pendingElicitations.set(reqId, resolve));
    });
  }

  info() {
    return {
      id: this.id,
      serverInfo: this.client.getServerVersion(),
      capabilities: this.client.getServerCapabilities(),
      instructions: this.client.getInstructions(),
      protocolVersion: this.client.getNegotiatedProtocolVersion() ?? null,
      pid: this.transport.pid ?? null,
    };
  }

  // _meta for a request: on 2026-07-28 the log level chosen in the UI travels with each request, and
  // a tool call carries its trace id as W3C trace context ("traceparent", as documented in SEP-414).
  meta(traceId) {
    const _meta = {
      ...(this.modern && this.logLevel && { [LOG_LEVEL_KEY]: this.logLevel }),
      ...(traceId && { traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` }),
    };
    return Object.keys(_meta).length ? { _meta } : {};
  }

  async setLogLevel(level) {
    if (!this.modern) return this.client.setLoggingLevel(level);
    this.logLevel = level;
    return {};
  }

  async close() {
    await this.subscription?.close().catch(() => {});
    await this.client?.close(); // emits 'closed' to subscribers while they are still open
    for (const res of this.subscribers) res.end();
    this.subscribers.clear();
  }
}

// ---------- helpers ----------

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, extra });
}

function isAuthError(err) {
  return err?.code === 401 || err?.data?.status === 401 || /\b401\b|unauthori[sz]ed/i.test(err?.message ?? '');
}

// Discovery is explicitly opted in, read-only and separate from the bearer-token
// transport. Never forward its headers or follow redirects, or start an OAuth flow.
async function oauthDiscovery(serverUrl, challenge) {
  const source = new URL(serverUrl);
  const loopback = (url) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const signal = AbortSignal.timeout(5000);
  const metadataFetch = async (input, init) => {
    const url = new URL(input);
    if (url.username || url.password || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(source) && loopback(url)))) {
      throw new Error('Unsafe metadata URL');
    }
    return fetch(url, { method: 'GET', headers: init?.headers, redirect: 'error', signal });
  };
  try {
    const resource = await discoverOAuthProtectedResourceMetadata(source, {
      resourceMetadataUrl: challenge.resourceMetadataUrl,
    }, metadataFetch);
    if (!checkResourceAllowed({ requestedResource: source, configuredResource: resource.resource })) {
      return { status: 'resource_mismatch', message: 'OAuth discovery: protected resource metadata does not match this server.' };
    }
    const issuer = resource.authorization_servers?.[0];
    if (issuer) {
      // Keep the advertised identifier as a string; compare it without URL normalization.
      const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn: metadataFetch });
      if (metadata) {
        if (metadata.issuer !== issuer) throw new IssuerMismatchError('metadata', issuer, metadata.issuer);
        return { status: 'matched', message: 'OAuth discovery: authorization server issuer matches. No sign-in attempted.' };
      }
    }
  } catch (err) {
    if (err instanceof IssuerMismatchError) {
      return { status: 'issuer_mismatch', message: 'OAuth issuer mismatch: authorization server metadata does not match the issuer advertised by the protected resource.' };
    }
  }
  return { status: 'unavailable', message: 'OAuth discovery: metadata could not be verified. No sign-in attempted.' };
}

function getSession(req) {
  const s = sessions.get(req.params.id);
  if (!s) throw httpError(404, 'Session not found — reconnect');
  return s;
}

// A handler returns withFields(result, { … }) to add fields next to "result" in the response.
const FIELDS = Symbol('fields');
const withFields = (result, fields) => ({ [FIELDS]: fields, result });

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

// Wrap async handlers; time every MCP call.
const route = (fn) => async (req, res) => {
  const started = performance.now();
  try {
    const out = await fn(req, res);
    const [result, fields] = out?.[FIELDS] ? [out.result, out[FIELDS]] : [out, {}];
    sendJson(res, 200, { ok: true, ms: Math.round(performance.now() - started), result, ...fields });
  } catch (err) {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : (isAuthError(err) ? 401 : 500);
    sendJson(res, status, {
      ok: false,
      ms: Math.round(performance.now() - started),
      error: err.message,
      code: err.code ?? null,
      data: err.data ?? null,
      authRequired: isAuthError(err),
      ...err.extra,
    });
  }
};

// Supplying onprogress makes the SDK attach a progressToken, so servers can stream progress.
const callOpts = (req) => {
  const s = getSession(req);
  return {
    timeout: Number(req.body?.timeout ?? 60000),
    resetTimeoutOnProgress: true,
    onprogress: (p) => s.emit({ type: 'progress', params: p }),
  };
};

// ---------- app ----------

// The page's own files: every file directly in public/, read from disk on each request (so an edit
// shows on reload) but found only by name in this list, so no request can reach any other file.
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const STATIC_FILES = new Map(readdirSync(PUBLIC_DIR, { withFileTypes: true })
  .filter((f) => f.isFile() && !f.name.startsWith('.') && STATIC_TYPES[path.extname(f.name)])
  .map((f) => [`/${f.name}`, { file: path.join(PUBLIC_DIR, f.name), type: STATIC_TYPES[path.extname(f.name)] }]));
STATIC_FILES.set('/', STATIC_FILES.get('/index.html'));

// This API can spawn commands, so only this app's own page may call it.
// - Host check: blocks DNS rebinding (a hostile site resolving to 127.0.0.1).
// - Origin check: blocks requests sent by any other website. Browsers add Origin to every cross-site
//   POST and DELETE; requests without one (curl, same-origin GET) are local.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((host) => `http://${host}`));

// Everything a server sends (names, descriptions, schemas, results) is untrusted and is escaped before
// display. This policy is the second line of defence: script and event handlers injected into the page
// don't run, and the page can't load or send anything outside this app.
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  'media-src data:',
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const MAX_BODY_BYTES = 10 * 1024 * 1024;

// The request body as JSON: {} when there is none. Larger than 10 MB, or not a JSON object, is refused.
function readBody(req, res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Answer now and drop the rest as it arrives (so the client can read the answer), and close
        // the connection if a client keeps sending far past the limit.
        chunks.length = 0;
        req.removeAllListeners('data');
        let dropped = size;
        req.on('data', (c) => { dropped += c.length; if (dropped > 4 * MAX_BODY_BYTES) req.socket.destroy(); });
        res.setHeader('Connection', 'close');
        reject(httpError(413, 'Request body is larger than 10 MB'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      let body;
      try { body = JSON.parse(text); } catch { return reject(httpError(400, 'Request body is not valid JSON')); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(httpError(400, 'Request body must be a JSON object'));
      resolve(body);
    });
  });
}

// The API: method, path pattern, handler. A handler gets req with params (from the pattern) and body.
const routes = [];
const on = (method, pattern, handler) => {
  const names = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, name) => { names.push(name); return '([^/]+)'; })}$`);
  routes.push({ method, re, names, handler });
};

on('GET', '/api/info', (req, res) => sendJson(res, 200, { name: 'mcp-master-tester', version: VERSION }));

on('POST', '/api/sessions', route(async (req) => {
  const session = new Session(req.body);
  try {
    await session.connect();
  } catch (err) {
    await session.client?.close().catch(() => {});
    const diagnostic = session.oauthChallenge && isAuthError(err)
      ? await oauthDiscovery(req.body.url, session.oauthChallenge) : undefined;
    throw Object.assign(err, { extra: {
      stderr: session.stderrTail.join('').slice(-4000),
      ...(diagnostic && { oauthDiscovery: diagnostic }),
    } });
  }
  sessions.set(session.id, session);
  return session.info();
}));

on('DELETE', '/api/sessions/:id', route(async (req) => {
  const s = getSession(req);
  sessions.delete(s.id);
  await s.close();
  return { closed: true };
}));

on('GET', '/api/sessions/:id/events', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  for (const e of s.backlog) res.write(`data: ${JSON.stringify(e)}\n\n`);
  s.subscribers.add(res);
  req.on('close', () => s.subscribers.delete(res));
});

on('POST', '/api/sessions/:id/elicit/:reqId', route(async (req) => {
  const s = getSession(req);
  const resolve = s.pendingElicitations.get(req.params.reqId);
  if (!resolve) throw httpError(404, 'Elicitation request not pending');
  s.pendingElicitations.delete(req.params.reqId);
  resolve(req.body); // { action: 'accept'|'decline'|'cancel', content? }
  return { answered: true };
}));

// Lists always come from the server, never the SDK's cache (2026-07-28 servers say how long one keeps).
const FRESH = { cacheMode: 'bypass' };
const page = (req) => (req.body?.cursor ? { cursor: req.body.cursor } : undefined);

// 2026-07-28 has no ping. Asking the server what it supports is the nearest thing that every server answers.
on('POST', '/api/sessions/:id/ping', route(async (req) => {
  const s = getSession(req);
  if (!s.modern) return s.client.ping();
  await s.client.discover();
  return {};
}));
on('POST', '/api/sessions/:id/tools/list', route(async (req) => {
  const s = getSession(req);
  const result = await s.client.listTools(page(req), FRESH);
  if (!req.body?.cursor) s.tools.clear();
  for (const tool of result.tools ?? []) s.tools.set(tool.name, tool);
  return result;
}));
// Each call gets a trace id, returned as "traceId" whether the call worked or not, so it can be found
// in the server's own logs. { "trace": false } leaves it out, for a server that rejects unknown _meta keys.
on('POST', '/api/sessions/:id/tools/call', route(async (req) => {
  const s = getSession(req);
  const traceId = req.body.trace === false ? undefined : randomBytes(16).toString('hex');
  const fields = traceId ? { traceId } : {};
  try {
    const out = await callToolChecked(s, { name: req.body.name, arguments: req.body.arguments ?? {}, ...s.meta(traceId) }, callOpts(req));
    return out?.[FIELDS] ? withFields(out.result, { ...out[FIELDS], ...fields }) : withFields(out, fields);
  } catch (err) {
    err.extra = { ...err.extra, ...fields };
    throw err;
  }
}));

// The SDK's callTool checks structuredContent against the tool's outputSchema, but throws when it
// doesn't fit, and the result is lost. So the SDK gets the definition without its outputSchema (it
// still needs the rest, for the headers a 2026-07-28 server asks for), the same check runs here, and
// the result comes back with the error next to it ("outputSchemaError", same text as the SDK's), so
// the page can show which field is wrong.
async function callToolChecked(session, params, options) {
  const tool = session.tools.get(params.name);
  if (!tool?.outputSchema) return session.client.callTool(params, { ...options, ...(tool && { toolDefinition: tool }) });
  let validate;
  try {
    validate = outputValidators.getValidator(tool.outputSchema);
  } catch (err) {
    throw httpError(400, `Tool '${params.name}' has an invalid outputSchema: ${err.message}`);
  }
  const { outputSchema, ...rest } = tool;
  const result = await session.client.callTool(params, { ...options, toolDefinition: rest });
  if (result.isError) return result;
  let outputSchemaError;
  if (result.structuredContent === undefined) {
    outputSchemaError = `Tool ${params.name} has an output schema but did not return structured content`;
  } else {
    const check = validate(result.structuredContent);
    if (!check.valid) outputSchemaError = `Structured content does not match the tool's output schema: ${check.errorMessage}`;
  }
  return outputSchemaError ? withFields(result, { outputSchemaError }) : result;
}
on('POST', '/api/sessions/:id/resources/list', route((req) => getSession(req).client.listResources(page(req), FRESH)));
on('POST', '/api/sessions/:id/resources/templates', route((req) => getSession(req).client.listResourceTemplates(undefined, FRESH)));
on('POST', '/api/sessions/:id/resources/read', route((req) => {
  const s = getSession(req);
  return s.client.readResource({ uri: req.body.uri, ...s.meta() }, { ...callOpts(req), ...FRESH });
}));
on('POST', '/api/sessions/:id/prompts/list', route((req) => getSession(req).client.listPrompts(page(req), FRESH)));
on('POST', '/api/sessions/:id/prompts/get', route((req) => {
  const s = getSession(req);
  return s.client.getPrompt({ name: req.body.name, arguments: req.body.arguments ?? {}, ...s.meta() }, callOpts(req));
}));
on('POST', '/api/sessions/:id/logging/level', route((req) => getSession(req).setLogLevel(req.body.level)));


async function serveStatic(req, res) {
  const entry = STATIC_FILES.get(req.url.split('?')[0]);
  if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const data = await readFile(entry.file);
  // no-cache: the browser checks each time, so the page never runs files from an older version.
  res.writeHead(200, { 'Content-Type': entry.type, 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : data);
}

const server = createServer(async (req, res) => {
  try {
    if (!ALLOWED_HOSTS.has(req.headers.host)) return sendJson(res, 403, { ok: false, error: `Host not allowed: ${req.headers.host}` });
    const { origin } = req.headers;
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return sendJson(res, 403, { ok: false, error: `Origin not allowed: ${origin}` });
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const pathname = req.url.split('?')[0];
    if (!pathname.startsWith('/api/')) return await serveStatic(req, res);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const match = r.re.exec(pathname);
      if (!match) continue;
      try {
        req.params = Object.fromEntries(r.names.map((name, i) => [name, decodeURIComponent(match[i + 1])]));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Malformed URL' });
      }
      req.body = req.method === 'GET' ? {} : await readBody(req, res);
      return await r.handler(req, res);
    }
    return sendJson(res, 404, { ok: false, error: `No such API route: ${req.method} ${pathname}` });
  } catch (err) {
    const status = Number.isInteger(err.status) ? err.status : 500;
    if (res.headersSent) res.end();
    else sendJson(res, status, { ok: false, error: status === 500 ? 'Internal error' : err.message });
  }
});

// Check for a listen failure: otherwise a second instance on a busy port could print the URL, exit
// quietly, and leave you looking at the instance that was already running.
server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use. MCP Master Tester may already be running at http://${HOST}:${PORT}.\nStop that process, or choose another port: PORT=${PORT + 1} npx mcp-master-tester`
    : `Could not start on http://${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => console.log(`MCP Master Tester → http://${HOST}:${PORT}`));

process.on('SIGINT', async () => {
  await Promise.all([...sessions.values()].map((s) => s.close().catch(() => {})));
  process.exit(0);
});
