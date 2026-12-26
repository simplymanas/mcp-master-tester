// Tests for `record` (record.js) and `stats`: a real client talks to a server through the recorder,
// gets exactly what the server sends, and the recording summarises the session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { recordingName, maskCommand, lineSplitter, entryFor } from '../record.js';
import { readRecording, summarize } from '../public/stats.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (f) => path.join(root, 'test/fixtures', f);
const cli = (...args) => new Promise((resolve) => {
  execFile(process.execPath, ['cli.js', ...args], { cwd: root, timeout: 30000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
});

test('recordingName sorts by time and names the server; maskCommand hides secret-looking values', () => {
  const at = new Date(2026, 11, 5, 14, 2, 12);
  assert.equal(recordingName(['node', '/srv/dist/index.js'], at), '2026-12-05-140212-node-index.jsonl');
  assert.equal(recordingName(['npx', '-y', '@modelcontextprotocol/server-everything'], at), '2026-12-05-140212-npx-server-everything.jsonl');
  assert.equal(recordingName([], at), '2026-12-05-140212-server.jsonl');
  assert.deepEqual(maskCommand(['npx', 'pkg', '--api-key', 'abc', '--token=xyz', '--port', '3000', '--auth', '--verbose']),
    ['npx', 'pkg', '--api-key', '••••••', '--token=••••••', '--port', '3000', '--auth', '--verbose']);
});

test('lineSplitter joins lines split across chunks; entryFor keeps text that isn\'t JSON, cut short', () => {
  const lines = [];
  const feed = lineSplitter((l) => lines.push(l));
  feed(Buffer.from('{"a":1}\n{"b"')); feed(Buffer.from(':2}\r\n\n{"c":3}')); feed(Buffer.from('\n'));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
  assert.deepEqual(entryFor('in', '{"id":1,"result":{}}', 5), { type: 'rpc', dir: 'in', ts: 5, msg: { id: 1, result: {} } });
  const raw = entryFor('in', `Server started ${'x'.repeat(900)}`, 6);
  assert.equal(raw.type, 'raw');
  assert.equal(raw.text.length, 500);
});

test('lineSplitter cuts a line that never ends, and starts again at the next newline', () => {
  const lines = [];
  const feed = lineSplitter((l) => lines.push(l), 10);
  feed(Buffer.from('0123456789ABCDEF')); feed(Buffer.from('GHIJ')); feed(Buffer.from('KL\n{"ok":1}\n'));
  assert.deepEqual(lines, ['0123456789', '{"ok":1}']);
});

test('record: the client gets what the server sends, and stats reads the session back', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcpt-rec-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'deep', 'session.jsonl');

  // The same calls, once straight to the server and once through the recorder.
  const session = async (command, args) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command, args, stderr: 'ignore' }));
    const { tools } = await client.listTools();
    const results = [];
    for (const name of ['get_weather', 'get_weather', 'find_user', 'ping_db']) {
      results.push(await client.callTool({ name, arguments: name === 'get_weather' ? { city: 'Paris' } : {} }).catch((e) => ({ thrown: e.message })));
    }
    await client.close();
    return { tools, results };
  };
  const direct = await session(process.execPath, [fixture('smoke-server.js')]);
  const through = await session(process.execPath, ['cli.js', 'record', '--out', file, '--', process.execPath, fixture('smoke-server.js')].map((a, i) => (i === 0 ? path.join(root, a) : a)));
  assert.deepEqual(through, direct, 'nothing changes for the client');

  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, 'readable by the user only');
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].type, 'meta');
  assert.equal(lines[0].transport, 'stdio');
  assert.equal(lines.at(-1).type, 'end');

  const rec = readRecording(readFileSync(file, 'utf8'));
  assert.deepEqual([rec.server.name, rec.protocolVersion, rec.tools.length, rec.bad], ['smoke-fixture', '2025-11-25', 4, 0]);
  const s = summarize(rec.stats, rec.tools);
  assert.deepEqual(s.byTool.map((x) => [x.name, x.calls, x.errors]), [['get_weather', 2, 0], ['find_user', 1, 1], ['ping_db', 1, 0]]);
  assert.deepEqual(s.neverCalled, ['delete_user']);

  const text = await cli('stats', file);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /smoke-fixture 0\.0\.1 · protocol 2025-11-25/);
  assert.match(text.stdout, /Tool calls: +4, 1 failed/);
  assert.match(text.stdout, /^get_weather +2 +0 /m);
  assert.match(text.stdout, /Not called \(1 of 4\).*\n {2}delete_user/);
  const json = JSON.parse((await cli('stats', '--format', 'json', file)).stdout);
  assert.deepEqual([json.toolCalls, json.toolErrors, json.exitCode, json.server.name], [4, 1, 0, 'smoke-fixture']);
});

test('record on 2026-07-28: the version and the server come from the requests and server/discover', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcpt-rec-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'modern.jsonl');
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'cli.js'), 'record', '--out', file, '--', process.execPath, fixture('raw-modern-server.js')], stderr: 'ignore' }));
  await client.listTools();
  await client.callTool({ name: 'alpha', arguments: {} });
  await client.close();
  const rec = readRecording(readFileSync(file, 'utf8'));
  assert.deepEqual([rec.protocolVersion, rec.server?.name, rec.tools.map((x) => x.name)], ['2026-07-28', 'raw-modern-fixture', ['alpha', 'beta']]);
  assert.deepEqual(summarize(rec.stats, rec.tools).neverCalled, ['beta']);
});

test('record preserves spaced executable paths and arguments without shell deprecation', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcpt rec '));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = path.join(tmp, 'echo args.cjs');
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const args = ['C:\\My Projects\\server', 'two words', '', 'plain'];
  const run = (command) => new Promise((resolve) => {
    execFile(process.execPath, ['--throw-deprecation', 'cli.js', 'record', '--out', path.join(tmp, 'session.jsonl'), '--', ...command],
      { cwd: root, timeout: 30000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });
  const direct = await run([process.execPath, script, ...args]);
  assert.equal(direct.code, 0, direct.stderr);
  assert.deepEqual(JSON.parse(direct.stdout), args);

  if (process.platform === 'win32') {
    const shim = path.join(tmp, 'echo shim.cmd');
    writeFileSync(shim, `@"${process.execPath}" "%~dp0echo args.cjs" %*\r\n`);
    const throughShim = await run([shim, ...args]);
    assert.equal(throughShim.code, 0, throughShim.stderr);
    assert.deepEqual(JSON.parse(throughShim.stdout), args);
  }
});

test('stats: usage errors, an empty file, and a server that prints to stdout', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcpt-rec-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  assert.equal((await cli('stats')).code, 2);
  assert.equal((await cli('stats', path.join(tmp, 'none.jsonl'))).code, 2);
  assert.equal((await cli('stats', '--format', 'github', 'x')).code, 2);
  assert.equal((await cli('record')).code, 2);
  const empty = path.join(tmp, 'empty.jsonl');
  writeFileSync(empty, '{"type":"meta"}\nnot json\n');
  assert.match((await cli('stats', empty)).stderr, /no JSON-RPC messages/);
  const noisy = path.join(tmp, 'noisy.jsonl');
  writeFileSync(noisy, [
    { type: 'meta', startedAt: 0, command: ['node', 'x.js'] },
    { type: 'raw', dir: 'in', ts: 1, text: 'Server listening' },
    { type: 'rpc', dir: 'out', ts: 2, msg: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
    { type: 'rpc', dir: 'in', ts: 3, msg: { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'a', inputSchema: { type: 'object' } }] } } },
  ].map((l) => JSON.stringify(l)).join('\n'));
  const out = await cli('stats', noisy);
  assert.match(out.stdout, /node x\.js · 0 s · 1 request/);
  assert.match(out.stdout, /No tool was called\./);
  assert.match(out.stdout, /1 line on stdin or stdout wasn't JSON-RPC/);
});
