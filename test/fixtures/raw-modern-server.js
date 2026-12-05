// A hand-written MCP server for protocol version 2026-07-28, with no dependencies, for the spec tests.
// It follows the spec unless told to break a rule:
//   node raw-modern-server.js [--http <port>] [fault,fault,...]
// Faults:
//   no-cache         tools/list without ttlMs and cacheScope
//   no-result-type   tools/list without resultType
//   shuffle          every second tools/list in the opposite order
//   any-version      accepts any protocol version
//   old-not-found    a missing resource gets -32002 (the code before 2026-07-28)
//   logs             a log message before each tools/list answer, unasked (stdio only)
//   no-server-info   server/discover without _meta serverInfo
//   no-header-check  (HTTP) doesn't check Mcp-Method and MCP-Protocol-Version against the body
//   session          (HTTP) sends an Mcp-Session-Id header
//   status-200       (HTTP) answers errors with status 200
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const httpAt = args.indexOf('--http');
const port = httpAt === -1 ? null : Number(args[httpAt + 1]);
const rest = httpAt === -1 ? args : args.filter((a, i) => i !== httpAt && i !== httpAt + 1);
const faults = new Set((rest[0] ?? '').split(',').filter(Boolean));

const VERSIONS = ['2026-07-28'];
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const meta = { 'io.modelcontextprotocol/serverInfo': { name: 'raw-modern-fixture', version: '1.0.0' } };
const cache = faults.has('no-cache') ? {} : { ttlMs: 60000, cacheScope: 'public' };
const tool = (name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } });
const fail = (code, message, data) => Object.assign(new Error(message), { code, data });
let lists = 0;

const methods = {
  'server/discover': () => ({
    resultType: 'complete', supportedVersions: VERSIONS, capabilities: { tools: {}, resources: {} },
    ...(faults.has('no-server-info') ? {} : { _meta: meta }), ttlMs: 60000, cacheScope: 'public',
  }),
  'tools/list': () => {
    const tools = [tool('alpha'), tool('beta')];
    if (faults.has('shuffle') && ++lists % 2 === 0) tools.reverse();
    return { ...(faults.has('no-result-type') ? {} : { resultType: 'complete' }), tools, ...cache, _meta: meta };
  },
  'tools/call': () => ({ resultType: 'complete', content: [{ type: 'text', text: 'ok' }], _meta: meta }),
  'resources/list': () => ({ resultType: 'complete', resources: [], ttlMs: 60000, cacheScope: 'public', _meta: meta }),
  'resources/templates/list': () => ({ resultType: 'complete', resourceTemplates: [], ttlMs: 60000, cacheScope: 'public', _meta: meta }),
  'resources/read': ({ uri }) => { throw fail(faults.has('old-not-found') ? -32002 : -32602, `Resource not found: ${uri}`); },
};

// One request in, one JSON-RPC answer out, plus the HTTP status that goes with it.
function answer(msg, log) {
  const respond = (status, body) => ({ status, body: { jsonrpc: '2.0', id: msg.id, ...body } });
  const error = (status, code, message, data) => respond(status, { error: { code, message, ...(data && { data }) } });
  if (msg.method === 'initialize') return error(400, -32022, `Unsupported protocol version: this server speaks only ${VERSIONS.join(', ')}`, { supported: VERSIONS, requested: msg.params?.protocolVersion });
  const version = msg.params?._meta?.[VERSION_KEY];
  if (!faults.has('any-version') && !VERSIONS.includes(version)) return error(400, -32022, 'Unsupported protocol version', { supported: VERSIONS, requested: version ?? null });
  const handler = methods[msg.method];
  if (!handler) return error(404, -32601, 'Method not found');
  if (msg.method === 'tools/list' && faults.has('logs')) log({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'listing tools' } });
  try {
    return respond(200, { result: handler(msg.params ?? {}) });
  } catch (err) {
    return error(400, err.code ?? -32603, err.message, err.data);
  }
}

if (port === null) {
  const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  createInterface({ input: process.stdin }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined) return;
    write(answer(msg, write).body);
  });
} else {
  createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
      const extra = faults.has('session') ? { 'Mcp-Session-Id': 'abc123' } : {};
      if (msg.id === undefined) { res.writeHead(202, extra).end(); return; }
      let out;
      const sameHeaders = req.headers['mcp-method'] === msg.method && req.headers['mcp-protocol-version'] === msg.params?._meta?.[VERSION_KEY];
      if (!faults.has('no-header-check') && !sameHeaders) {
        out = { status: 400, body: { jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'Header mismatch: the Mcp-Method or MCP-Protocol-Version header does not match the body' } } };
      } else {
        out = answer(msg, () => {});
      }
      res.writeHead(faults.has('status-200') ? 200 : out.status, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(out.body));
    });
  }).listen(port, '127.0.0.1', () => console.error(`raw-modern-fixture listening on ${port}`));
}
