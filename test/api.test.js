// Integration tests: drive the tester's REST API against the reference "everything" MCP server.
import { readFileSync } from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
