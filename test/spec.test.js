// Tests for the 2026-07-28 spec checks: the rules as pure functions (public/spec.js), and `mcp-master-tester
// spec` against servers that follow the spec (the official v2 SDK, and a hand-written one) and ones that don't.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSpec, requestMeta, SPEC_RULES, CACHEABLE, PROBES } from '../public/spec.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const raw = path.join(root, 'test/fixtures/raw-modern-server.js');
const sdk = path.join(root, 'test/fixtures/modern-server.js');
const legacy = path.join(root, 'test/fixtures/smoke-server.js');

// ---------- the rules ----------

const ok = (result) => ({ response: { result } });
const cacheable = { resultType: 'complete', ttlMs: 1000, cacheScope: 'public' };
const discover = { method: 'server/discover', ...ok({ ...cacheable, supportedVersions: ['2026-07-28'], capabilities: {}, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 's', version: '1' } } }) };
const toolsList = (names) => ({ method: 'tools/list', ...ok({ ...cacheable, tools: names.map((name) => ({ name })) }) });
const rulesOf = (findings) => findings.map((f) => f.rule);
const run = (exchanges, extra = {}) => checkSpec({ era: 'modern', transport: 'stdio', exchanges, ...extra });

test('a server that follows every rule has no findings', () => {
  assert.deepEqual(run([discover, toolsList(['a', 'b']), toolsList(['a', 'b']),
    { method: 'server/discover', probe: 'version', response: { error: { code: -32022, message: 'x', data: { supported: ['2026-07-28'] } } } },
    { method: 'x', probe: 'unknownMethod', response: { error: { code: -32601, message: 'x' } } },
    { method: 'resources/read', probe: 'missingResource', response: { error: { code: -32602, message: 'x' } } },
  ]), []);
});

test('a server on 2025 gets one finding, and no others', () => {
  const findings = checkSpec({ era: 'legacy', exchanges: [toolsList(['a'])] });
  assert.deepEqual(rulesOf(findings), ['era']);
  assert.match(findings[0].msg, /doesn't support 2026-07-28/);
});

test('server/discover: missing, without the version, without serverInfo', () => {
  assert.deepEqual(rulesOf(run([])), ['discover']);
  assert.deepEqual(rulesOf(run([{ method: 'server/discover', response: { error: { code: -32601, message: 'Method not found' } } }])), ['discover']);
  const old = { method: 'server/discover', ...ok({ ...cacheable, supportedVersions: ['2025-11-25'], capabilities: {} }) };
  assert.deepEqual(rulesOf(run([old])), ['discover', 'server-info']);
});

test('resultType on every result, cache hints on the cacheable ones only', () => {
  const bare = { method: 'tools/list', ...ok({ tools: [] }) };
  const findings = run([discover, bare]);
  assert.deepEqual(rulesOf(findings), ['result-type', 'cache-hints']);
  assert.match(findings[1].msg, /no ttlMs and no cacheScope/);
  const bad = { method: 'resources/read', ...ok({ resultType: 'complete', contents: [], ttlMs: -5, cacheScope: 'shared' }) };
  assert.match(run([discover, bad])[0].msg, /ttlMs is -5, below 0 and cacheScope is "shared"/);
  // A tool call isn't cacheable, and an input_required round carries no hints.
  assert.deepEqual(run([discover, { method: 'tools/call', ...ok({ resultType: 'complete', content: [] }) }]), []);
  assert.deepEqual(run([discover, { method: 'resources/read', ...ok({ resultType: 'input_required', inputRequests: {} }) }]), []);
  assert.ok(CACHEABLE.includes('server/discover') && CACHEABLE.includes('resources/templates/list'));
});

test('tools/list asked twice: another order is a warning, another list too', () => {
  assert.match(run([discover, toolsList(['a', 'b']), toolsList(['b', 'a'])])[0].msg, /same tools in a different order/);
  assert.match(run([discover, toolsList(['a']), toolsList(['a', 'b'])])[0].msg, /different list when asked twice \(1 tools, then 2\)/);
});

test('the probes: a version the server lacks, an unknown method, a missing resource, and over HTTP their status codes', () => {
  const probe = (name, response, http) => ({ method: PROBES[name].method, probe: name, response, ...(http && { http }) });
  assert.match(run([discover, probe('version', ok({}).response)])[0].msg, /accepted a request for protocol version 1999-01-01/);
  assert.match(run([discover, probe('version', { error: { code: -32600, message: 'bad' } })])[0].msg, /error -32600: bad.*-32022/);
  assert.match(run([discover, probe('version', { error: { code: -32022, message: 'x' } })])[0].msg, /without data.supported/);
  assert.match(run([discover, probe('unknownMethod', { error: { code: -32600, message: 'x' } })])[0].msg, /must be error -32601/);
  assert.match(run([discover, probe('missingResource', { error: { code: -32002, message: 'x' } })])[0].msg, /-32002, the code before 2026-07-28/);
  assert.deepEqual(run([discover, probe('missingResource', ok({ resultType: 'complete', contents: [] }).response)]), [], 'a server with a catch-all resource is fine');

  const http = (findings) => checkSpec({ era: 'modern', transport: 'http', exchanges: [discover, ...findings] });
  assert.match(http([probe('version', { error: { code: -32022, message: 'x', data: { supported: [] } } }, { status: 200, headers: {} })])[0].msg, /HTTP 200; it must be 400/);
  assert.match(http([probe('unknownMethod', { error: { code: -32601, message: 'x' } }, { status: 400, headers: {} })])[0].msg, /HTTP 400; it must be 404/);
  assert.match(http([probe('headerMismatch', ok({}).response, { status: 200, headers: {} })])[0].msg, /accepted a request whose Mcp-Method header/);
  assert.match(http([probe('headerMismatch', { error: { code: -32600, message: 'x' } }, { status: 400, headers: {} })])[0].msg, /HTTP 400 and error -32600.*-32020/);
  assert.deepEqual(http([probe('headerMismatch', { error: { code: -32020, message: 'x' } }, { status: 400, headers: {} })]), []);
  assert.match(http([probe('unknownMethod', { error: { code: -32601, message: 'x' } }, { status: 404, headers: { 'mcp-session-id': 'a' } })])[0].msg, /Mcp-Session-Id/);
});

test('unasked logs are an error; the logging capability and the SSE transport are info', () => {
  const findings = run([discover], { notifications: [{ method: 'notifications/message', params: {} }, { method: 'notifications/progress', params: {} }] });
  assert.match(findings[0].msg, /sent 1 log message/);
  const withLogging = { ...discover, response: { result: { ...discover.response.result, capabilities: { logging: {} } } } };
  assert.deepEqual(checkSpec({ era: 'modern', transport: 'sse', exchanges: [withLogging] }).map((f) => [f.rule, f.sev]), [['deprecated', 'info'], ['deprecated', 'info']]);
});

test('every rule is documented, and the request envelope has the three required keys', () => {
  for (const r of SPEC_RULES) assert.ok(r.id && r.rule && ['error', 'warn', 'info'].includes(r.level), r.id);
  assert.deepEqual(Object.keys(requestMeta()), ['io.modelcontextprotocol/protocolVersion', 'io.modelcontextprotocol/clientInfo', 'io.modelcontextprotocol/clientCapabilities']);
});

// ---------- the command ----------

const children = [];
const cli = (...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['cli.js', ...args], { cwd: root });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});
const json = async (...args) => { const r = await cli('spec', '--format', 'json', ...args); return { code: r.code, ...JSON.parse(r.stdout) }; };
const serveHttp = (port, faults) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [raw, '--http', String(port), ...(faults ? [faults] : [])]);
  children.push(child);
  child.stderr.on('data', (d) => { if (/listening/.test(d)) resolve(); });
  child.on('exit', (code) => reject(new Error(`fixture exited ${code}`)));
});

before(async () => {
  await serveHttp(6421);
  await serveHttp(6422, 'no-header-check,session,status-200,any-version');
});
after(() => children.forEach((c) => c.kill()));

test('spec: the official v2 SDK server and the hand-written one pass, over stdio and HTTP', async () => {
  const official = await json('--', 'node', sdk, 'strict');
  assert.equal(official.code, 0);
  assert.deepEqual(official.findings.map((f) => f.rule), ['deprecated'], 'only the logging capability, as info');
  assert.equal(official.server.protocolVersion, '2026-07-28');
  assert.equal((await json('--', 'node', raw)).code, 0);
  const http = await json('--url', 'http://127.0.0.1:6421/mcp');
  assert.deepEqual([http.code, http.findings], [0, []]);
  assert.ok(http.requests >= 8);
});

test('spec: each broken rule is reported, over stdio and HTTP', async () => {
  const stdio = await json('--', 'node', raw, 'no-cache,no-result-type,shuffle,any-version,old-not-found,logs,no-server-info');
  assert.equal(stdio.code, 1);
  assert.deepEqual(stdio.findings.map((f) => f.rule).sort(),
    ['cache-hints', 'list-order', 'resource-not-found', 'result-type', 'server-info', 'unasked-logs', 'unsupported-version']);
  const http = await json('--url', 'http://127.0.0.1:6422/mcp');
  assert.deepEqual(http.findings.map((f) => f.rule).sort(), ['header-mismatch', 'session', 'unknown-method', 'unsupported-version', 'unsupported-version']);
});

test('spec: a 2025 server fails with one finding; --fail-on and --protocol work as for lint', async () => {
  const old = await cli('spec', '--', 'node', legacy);
  assert.equal(old.code, 1);
  assert.match(old.stdout, /error {2}server {2}doesn't support 2026-07-28/);
  assert.equal((await cli('spec', '--fail-on', 'never', '--', 'node', legacy)).code, 0);
  const warnOnly = await cli('spec', '--fail-on', 'warn', '--', 'node', raw, 'shuffle');
  assert.equal(warnOnly.code, 1);
  assert.match(warnOnly.stdout, /warn {3}tools\/list/);
  const wrong = await cli('spec', '--protocol', '2025-11-25', '--', 'node', raw);
  assert.equal(wrong.code, 2);
  assert.match(wrong.stderr, /spec checks protocol version 2026-07-28/);
  const github = await cli('spec', '--format', 'github', '--', 'node', raw, 'no-cache');
  assert.match(github.stdout, /^::error title=MCP spec%3A tools\/list::result has no ttlMs/m);
  assert.match(github.stdout, /^MCP spec: 1 error, 0 warnings, 0 info against protocol version 2026-07-28\. Failing on: error\.$/m);
});
