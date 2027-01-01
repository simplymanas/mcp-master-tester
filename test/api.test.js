// Integration tests: drive the tester's REST API against the reference "everything" MCP server.
import { readFileSync } from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const everything = createRequire(import.meta.url).resolve('@modelcontextprotocol/server-everything/dist/index.js');
const PORT = 6391;
const HTTP_SERVER_PORT = 6392;
const BASE = `http://127.0.0.1:${PORT}/api`;
const children = [];

function start(args, env, readyPattern) {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
  children.push(child);
  return new Promise((resolve, reject) => {
    let output = '';
    const onData = (d) => {
      output += d;
      if (readyPattern.test(output)) resolve(child);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => reject(new Error(`process exited (${code}) before ready:\n${output}`)));
  });
}

async function api(route, body, method = 'POST') {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const stdioConfig = { transport: 'stdio', command: process.execPath, args: [everything] };

before(async () => {
  await start(['server.js'], { PORT: String(PORT) }, /MCP Master Tester/);
  await start([everything, 'streamableHttp'], { PORT: String(HTTP_SERVER_PORT) }, /listening on port/i);
});

after(() => children.forEach((c) => c.kill()));

test('GET /api/info reports the package version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const res = await fetch(`${BASE}/info`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { name: 'mcp-master-tester', version: pkg.version });
});

test('stdio: connects and reports server info and capabilities', async () => {
  const { status, json } = await api('/sessions', stdioConfig);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.ok(json.result.serverInfo.name);
  assert.ok(json.result.capabilities.tools);
  assert.ok(json.result.pid > 0);
  await api(`/sessions/${json.result.id}`, undefined, 'DELETE');
});

test('stdio: lists tools, calls a tool, and reports tool errors as isError', async () => {
  const { json: s } = await api('/sessions', stdioConfig);
  const id = s.result.id;

  const tools = await api(`/sessions/${id}/tools/list`, {});
  assert.ok(tools.json.result.tools.some((t) => t.name === 'echo'));

  const echo = await api(`/sessions/${id}/tools/call`, { name: 'echo', arguments: { message: 'hello' } });
  assert.equal(echo.json.ok, true);
  assert.match(echo.json.result.content[0].text, /hello/);
  assert.equal(typeof echo.json.ms, 'number');

  const missing = await api(`/sessions/${id}/tools/call`, { name: 'no-such-tool' });
  assert.equal(missing.json.result.isError, true);

  await api(`/sessions/${id}`, undefined, 'DELETE');
});

test('stdio: ping, resources and prompts', async () => {
  const { json: s } = await api('/sessions', stdioConfig);
  const id = s.result.id;

  assert.equal((await api(`/sessions/${id}/ping`)).json.ok, true);

  const resources = await api(`/sessions/${id}/resources/list`, {});
  const first = resources.json.result.resources[0];
  const read = await api(`/sessions/${id}/resources/read`, { uri: first.uri });
  assert.ok(read.json.result.contents.length > 0);

  const prompts = await api(`/sessions/${id}/prompts/list`, {});
  assert.ok(prompts.json.result.prompts.length > 0);

  await api(`/sessions/${id}`, undefined, 'DELETE');
});

test('event stream delivers JSON-RPC frames', async () => {
  const { json: s } = await api('/sessions', stdioConfig);
  const id = s.result.id;
  const controller = new AbortController();
  const res = await fetch(`${BASE}/sessions/${id}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const first = JSON.parse(new TextDecoder().decode(value).split('\n')[0].replace(/^data: /, ''));
  assert.equal(first.type, 'rpc');
  assert.equal(first.msg.method, 'initialize');
  controller.abort();
  await api(`/sessions/${id}`, undefined, 'DELETE');
});

test('streamable HTTP: connects and calls a tool', async () => {
  const { json: s } = await api('/sessions', { transport: 'http', url: `http://127.0.0.1:${HTTP_SERVER_PORT}/mcp` });
  assert.equal(s.ok, true);
  const echo = await api(`/sessions/${s.result.id}/tools/call`, { name: 'echo', arguments: { message: 'over http' } });
  assert.match(echo.json.result.content[0].text, /over http/);
  await api(`/sessions/${s.result.id}`, undefined, 'DELETE');
});

test('a result that breaks its outputSchema comes back with the error next to it, not instead of it', async () => {
  const fixture = path.join(root, 'test/fixtures/smoke-server.js');
  const { json: s } = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [fixture, 'broken'] });
  const id = s.result.id;
  await api(`/sessions/${id}/tools/list`, {}); // the client learns each tool's outputSchema from the list

  const bad = await api(`/sessions/${id}/tools/call`, { name: 'get_report', arguments: {} });
  assert.equal(bad.json.ok, true);
  assert.deepEqual(bad.json.result.structuredContent, { city: 'Pune', celsius: 'warm' });
  assert.match(bad.json.outputSchemaError, /^Structured content does not match the tool's output schema: data\/celsius must be number$/);

  const good = await api(`/sessions/${id}/tools/call`, { name: 'get_weather', arguments: { city: 'Oslo' } });
  assert.equal(good.json.ok, true);
  assert.equal(good.json.outputSchemaError, undefined);
  await api(`/sessions/${id}`, undefined, 'DELETE');

  const { json: u } = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [fixture, 'unstructured'] });
  await api(`/sessions/${u.result.id}/tools/list`, {});
  const none = await api(`/sessions/${u.result.id}/tools/call`, { name: 'get_summary', arguments: {} });
  assert.equal(none.json.ok, true);
  assert.equal(none.json.result.content[0].text, 'Pune: 21');
  assert.match(none.json.outputSchemaError, /has an output schema but did not return structured content/);
  await api(`/sessions/${u.result.id}`, undefined, 'DELETE');
});

test('stdio failure returns the server stderr', async () => {
  const { status, json } = await api('/sessions', {
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', "console.error('API_KEY is required'); process.exit(1)"],
  });
  assert.equal(status, 500);
  assert.equal(json.ok, false);
  assert.match(json.stderr, /API_KEY is required/);
});

test('rejects requests with a foreign Host header (DNS rebinding)', async () => {
  const { request } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, path: '/api/sessions', method: 'POST', headers: { Host: `evil.example:${PORT}`, 'Content-Type': 'application/json' } },
      (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(JSON.stringify(stdioConfig));
  });
  assert.equal(status, 403);
});

test('rejects requests sent by another website (foreign Origin), and accepts its own', async () => {
  const post = (origin) => fetch(`${BASE}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(stdioConfig),
  });

  for (const origin of ['https://evil.example', `http://evil.example:${PORT}`, `https://127.0.0.1:${PORT}`, 'null']) {
    const res = await post(origin);
    assert.equal(res.status, 403, `Origin ${origin} must be rejected`);
    assert.match((await res.json()).error, /Origin not allowed/);
  }

  for (const origin of [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]) {
    const res = await post(origin);
    assert.equal(res.status, 200, `Origin ${origin} is this app`);
    await api(`/sessions/${(await res.json()).result.id}`, undefined, 'DELETE');
  }
});

test('the page is served with a Content-Security-Policy that stops injected script', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/`);
  assert.equal(res.status, 200);
  const directives = Object.fromEntries(res.headers.get('content-security-policy').split('; ').map((d) => {
    const [name, ...sources] = d.split(' ');
    return [name, sources];
  }));
  assert.deepEqual(directives['script-src'], ["'self'"], 'no inline script or event handlers, no other hosts');
  assert.deepEqual(directives['default-src'], ["'none'"]);
  assert.deepEqual(directives['connect-src'], ["'self'"]);
  assert.deepEqual(directives['form-action'], ["'none'"]);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  // The policy only works while the page has no inline script or handlers of its own.
  const html = await res.text();
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, 'index.html must not contain inline <script>');
  assert.doesNotMatch(html, /<[^>]+\son[a-z]+\s*=/i, 'index.html must not contain inline event handlers');
});

test('a second instance on a busy port fails with a clear error instead of exiting quietly', async () => {
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, PORT: String(PORT) } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 1);
  assert.match(stderr, new RegExp(`Port ${PORT} is already in use`));
  assert.doesNotMatch(stdout, /MCP Master Tester →/, 'must not print the "running" line');
});

test('rejects invalid requests', async () => {
  const noCommand = await api('/sessions', { transport: 'stdio' });
  assert.equal(noCommand.status, 400);

  const unknownSession = await api('/sessions/does-not-exist/tools/list', {});
  assert.equal(unknownSession.status, 404);
});

// A raw request, so the path goes out exactly as written (fetch would tidy up "..").
async function raw(pathname, { method = 'GET', headers = {}, body } = {}) {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the page\'s files are served with their types, and nothing else is', async () => {
  const { readdirSync } = await import('node:fs');
  const types = { '.html': /^text\/html/, '.js': /^text\/javascript/, '.css': /^text\/css/ };
  for (const name of readdirSync(path.join(root, 'public'))) {
    const res = await raw(`/${name}`);
    assert.equal(res.status, 200, name);
    assert.match(res.headers['content-type'], types[path.extname(name)], name);
    assert.equal(res.text, readFileSync(path.join(root, 'public', name), 'utf8'), name);
  }
  const home = await raw('/?from=test');
  assert.equal(home.status, 200);
  assert.equal(home.text, readFileSync(path.join(root, 'public/index.html'), 'utf8'));
  const head = await raw('/app.js', { method: 'HEAD' });
  assert.deepEqual([head.status, head.text], [200, '']);

  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/%2e%2e%2fserver.js', '/public/app.js',
    '//etc/passwd', '/server.js', '/package.json', '/.git/config', '/app.js/', '/app.js%00', '/APP.JS', '/index.html/..', '/\\..\\server.js']) {
    const res = await raw(p);
    assert.equal(res.status, 404, `${p} must not be served`);
    assert.doesNotMatch(res.text, /"version"|import |root:/, p);
  }
  assert.equal((await raw('/app.js', { method: 'POST' })).status, 404);
});

test('request bodies: bad JSON, not an object, too large, and unknown routes get clear JSON errors', async () => {
  const post = (body) => raw('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const bad = await post('{"transport":');
  assert.deepEqual([bad.status, JSON.parse(bad.text).error], [400, 'Request body is not valid JSON']);
  const list = await post('[1,2]');
  assert.deepEqual([list.status, JSON.parse(list.text).error], [400, 'Request body must be a JSON object']);
  const big = await post(JSON.stringify({ transport: 'stdio', pad: 'x'.repeat(11 * 1024 * 1024) }));
  assert.deepEqual([big.status, JSON.parse(big.text).error], [413, 'Request body is larger than 10 MB']);
  const empty = await post('');
  assert.equal(empty.status, 400, 'no body: no transport');
  const unknown = await raw('/api/nothing-here');
  assert.deepEqual([unknown.status, JSON.parse(unknown.text).ok], [404, false]);
  const wrongMethod = await raw('/api/sessions', { method: 'PUT' });
  assert.equal(wrongMethod.status, 404);
  const malformed = await raw('/api/sessions/%E0%A4%A/tools/list', { method: 'POST' });
  assert.equal(malformed.status, 400);
  assert.equal((await api('/info', undefined, 'GET')).status, 200, 'the server is still up');
});

test('tools/call sends a new trace id in _meta with each call and returns it, also when the call fails', async () => {
  const { json: s } = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [path.join(root, 'test/fixtures/meta-server.js')] });
  const id = s.result.id;
  const call = async (body) => (await api(`/sessions/${id}/tools/call`, body)).json;

  const first = await call({ name: 'echo_meta' });
  const { traceparent, progressToken } = JSON.parse(first.result.content[0].text);
  assert.match(traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.equal(traceparent.split('-')[1], first.traceId);
  assert.notEqual(progressToken, undefined, 'the SDK still adds its progress token');

  const second = await call({ name: 'echo_meta' });
  assert.notEqual(second.traceId, first.traceId);

  const failed = await call({ name: 'fail' });
  assert.equal(failed.ok, false);
  assert.ok(failed.error.includes(`00-${failed.traceId}-`), failed.error);

  const off = await call({ name: 'echo_meta', trace: false });
  assert.equal(JSON.parse(off.result.content[0].text).traceparent, undefined);
  assert.equal(off.traceId, undefined);

  await api(`/sessions/${id}`, undefined, 'DELETE');
});

// ---------- MCP 2026-07-28 ----------

const modernFixture = path.join(root, 'test/fixtures/modern-server.js');

// Reads the session's event stream until `match` returns true for an event, and returns that event.
async function nextEvent(id, match, ms = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(`${BASE}/sessions/${id}/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('event stream ended');
      buffer += new TextDecoder().decode(value);
      const lines = buffer.split('\n\n');
      buffer = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line.replace(/^data: /, ''));
        if (match(event)) return event;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test('2026-07-28: connects without initialize and reports the version', async () => {
  const { json } = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [modernFixture, 'strict'] });
  assert.equal(json.ok, true, json.error);
  assert.equal(json.result.protocolVersion, '2026-07-28');
  assert.equal(json.result.serverInfo.name, 'modern-fixture');
  const id = json.result.id;

  const tools = await api(`/sessions/${id}/tools/list`, {});
  assert.deepEqual(tools.json.result.tools.map((t) => t.name), ['get_weather', 'book_table']);
  const call = await api(`/sessions/${id}/tools/call`, { name: 'get_weather', arguments: { city: 'Oslo' } });
  assert.deepEqual(call.json.result.structuredContent, { city: 'Oslo', celsius: 21 });
  assert.equal(call.json.outputSchemaError, undefined);
  assert.equal((await api(`/sessions/${id}/ping`)).json.ok, true, 'ping asks server/discover instead');

  const sent = await nextEvent(id, (e) => e.type === 'rpc' && e.dir === 'out');
  assert.notEqual(sent.msg.method, 'initialize');
  await api(`/sessions/${id}`, undefined, 'DELETE');
});

test('2026-07-28: the log level chosen in the UI travels with each request', async () => {
  const { json } = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [modernFixture] });
  const id = json.result.id;
  await api(`/sessions/${id}/tools/list`, {});
  assert.equal((await api(`/sessions/${id}/logging/level`, { level: 'info' })).json.ok, true);
  const log = nextEvent(id, (e) => e.type === 'log');
  await api(`/sessions/${id}/tools/call`, { name: 'get_weather', arguments: { city: 'Pune' } });
  assert.equal((await log).params.data, 'weather for Pune');
  await api(`/sessions/${id}`, undefined, 'DELETE');
});

test('2026-07-28: a server that asks for input (input_required) gets the answer from the UI form', async () => {
  const { json } = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [modernFixture] });
  const id = json.result.id;
  const asked = nextEvent(id, (e) => e.type === 'elicit');
  const call = api(`/sessions/${id}/tools/call`, { name: 'book_table', arguments: {} });
  const { reqId, params } = await asked;
  assert.equal(params.message, 'How many people?');
  await api(`/sessions/${id}/elicit/${reqId}`, { action: 'accept', content: { count: 4 } });
  assert.equal((await call).json.result.content[0].text, 'Booked for 4');
  await api(`/sessions/${id}`, undefined, 'DELETE');
});

test('protocol: auto falls back to initialize for a 2025 server, and a pinned version that the server lacks fails clearly', async () => {
  const legacy = path.join(root, 'test/fixtures/smoke-server.js');
  const auto = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [legacy] });
  assert.equal(auto.json.result.protocolVersion, '2025-11-25');
  await api(`/sessions/${auto.json.result.id}`, undefined, 'DELETE');

  const pinned = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [legacy], protocol: '2026-07-28' });
  assert.equal(pinned.json.ok, false);
  assert.match(pinned.json.error, /did not offer pinned protocol version 2026-07-28/);

  const old = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [modernFixture, 'strict'], protocol: '2025-11-25' });
  assert.equal(old.json.ok, false);
  assert.match(old.json.error, /Unsupported protocol version/i);

  const bad = await api('/sessions', { transport: 'stdio', command: process.execPath, args: [legacy], protocol: '1999' });
  assert.equal(bad.status, 400);
});

// Two independent loopback origins: resource server and advertised authorization server.
async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

test('remote 401: optional OAuth discovery verifies the distinct issuer, without sending credentials', async (t) => {
  let issuer, resource, advertisedIssuer, metadataStatus = 200, resourceMismatch = false, explicitChallenge = true;
  const metadataRequests = [];
  const as = createServer((req, res) => {
    metadataRequests.push({ path: req.url, method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie, apiKey: req.headers['x-api-key'] });
    res.writeHead(metadataStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      issuer: advertisedIssuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      response_types_supported: ['code'],
    }));
  });
  const rs = createServer((req, res) => {
    if (req.url === '/metadata' || req.url === '/.well-known/oauth-protected-resource/mcp') {
      metadataRequests.push({ path: req.url, method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie, apiKey: req.headers['x-api-key'] });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ resource: resource + (resourceMismatch ? '/other' : '/mcp'), authorization_servers: [issuer + '/tenant'] }));
    }
    req.resume();
    res.writeHead(401, { 'WWW-Authenticate': explicitChallenge ? 'Bearer resource_metadata="' + resource + '/metadata"' : 'Bearer' });
    res.end();
  });
  t.after(() => { as.close(); rs.close(); });
  issuer = await listen(as);
  resource = await listen(rs);
  advertisedIssuer = issuer + '/tenant';
  const config = { transport: 'http', url: resource + '/mcp', protocol: '2025-11-25', headers: {
    Authorization: 'Bearer fake-local-token', Cookie: 'fake=local', 'X-API-Key': 'fake-local-key',
  } };

  // The existing token prompt path still performs no discovery by default.
  const ordinary = await api('/sessions', config);
  assert.equal(ordinary.status, 401);
  assert.equal(ordinary.json.authRequired, true);
  assert.equal(ordinary.json.oauthDiscovery, undefined);
  assert.deepEqual(metadataRequests, []);

  const optedIn = { ...config, discoverOAuth: true };
  const matched = await api('/sessions', optedIn);
  assert.equal(matched.status, 401);
  assert.equal(matched.json.authRequired, true);
  assert.equal(matched.json.oauthDiscovery?.status, 'matched', JSON.stringify(matched.json));
  assert.deepEqual(metadataRequests.map(({ path }) => path), ['/metadata', '/.well-known/oauth-authorization-server/tenant']);

  advertisedIssuer = issuer + '/other-tenant';
  const mismatch = await api('/sessions', optedIn);
  assert.equal(mismatch.status, 401);
  assert.equal(mismatch.json.authRequired, true);
  assert.equal(mismatch.json.oauthDiscovery?.status, 'issuer_mismatch', JSON.stringify(mismatch.json));
  assert.match(mismatch.json.oauthDiscovery.message, /issuer mismatch/i);

  // The current protocol's default negotiation and legacy SSE both report the diagnostic.
  for (const variant of [{ protocol: 'auto' }, { transport: 'sse' }]) {
    const result = await api('/sessions', { ...optedIn, ...variant });
    assert.equal(result.json.authRequired, true, JSON.stringify(result.json));
    assert.equal(result.json.oauthDiscovery?.status, 'issuer_mismatch', JSON.stringify(result.json));
  }

  resourceMismatch = true;
  const beforeMismatch = metadataRequests.length;
  const wrongResource = await api('/sessions', optedIn);
  assert.equal(wrongResource.json.oauthDiscovery?.status, 'resource_mismatch');
  assert.deepEqual(metadataRequests.slice(beforeMismatch).map(({ path }) => path), ['/metadata']);
  resourceMismatch = false;

  explicitChallenge = false;
  advertisedIssuer = issuer + '/tenant';
  const fallback = await api('/sessions', optedIn);
  assert.equal(fallback.json.oauthDiscovery?.status, 'matched', JSON.stringify(fallback.json));
  assert.ok(metadataRequests.some(({ path }) => path === '/.well-known/oauth-protected-resource/mcp'));
  explicitChallenge = true;

  metadataStatus = 503;
  const unavailable = await api('/sessions', optedIn);
  assert.equal(unavailable.json.authRequired, true);
  assert.equal(unavailable.json.oauthDiscovery?.status, 'unavailable');
  assert.ok(metadataRequests.every((r) => r.method === 'GET' && !r.authorization && !r.cookie && !r.apiKey));
  assert.ok(metadataRequests.every((r) => r.path === '/metadata' || r.path.startsWith('/.well-known/')));
});
