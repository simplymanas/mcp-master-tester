// Monthly scorecard: list one server's tools and print the result as one JSON line. scan.mjs runs this
// in its own process group, so a server that hangs is killed along with everything it started.
// No tool is ever called. The server is asked server/discover, the question a 2026-07-28 client asks
// first, then tools/list twice, to see whether it gives the same list both times. A server that doesn't
// answer server/discover gets the 2025 handshake (initialize) instead.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const s = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
const cwd = process.argv[3];
const probeMs = Number(process.argv[4]) || 60000;
const started = Date.now();
const print = (r) => process.stdout.write(`${JSON.stringify({ id: s.id, ms: Date.now() - started, ...r })}\n`);

const transport = s.url
  ? new StreamableHTTPClientTransport(new URL(s.url))
  : new StdioClientTransport({
    command: s.command[0], args: s.command.slice(1), cwd, stderr: 'ignore',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...s.env,
      npm_config_ignore_scripts: 'true', npm_config_update_notifier: 'false', NO_UPDATE_NOTIFIER: '1', CI: '1' },
  });
// The SDK's auto negotiation, as MCP Master Tester's own commands use it: server/discover first (on
// stdio, sent to a short-lived second copy of the server, since some older servers exit when the first
// message isn't initialize), and initialize when the server doesn't answer it within probeMs. The list
// is never served from the SDK's cache, so the second listing really asks the server again.
const client = new Client({ name: 'mcp-master-tester-scorecard', version: '1' }, {
  versionNegotiation: { mode: 'auto', probe: { timeoutMs: probeMs } }, defaultCacheTtlMs: 0, listMaxPages: 50,
});
async function listAll() {
  // Without a cursor, listTools fetches every page (up to listMaxPages) and returns them together.
  const { tools } = await client.listTools(undefined, { cacheMode: 'bypass' });
  return tools;
}
// Order doesn't count: the same tools in another order are the same list.
const sameList = (a, b) => {
  const key = (list) => JSON.stringify([...list].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)));
  return key(a) === key(b);
};
try {
  await client.connect(transport);
  const tools = await listAll();
  let relisted = null;
  try {
    const again = await listAll();
    relisted = { same: sameList(tools, again), tools: again.length };
  } catch {}
  const info = client.getServerVersion() ?? {};
  print({ ok: true, server: { name: info.name, version: info.version }, protocolVersion: client.getNegotiatedProtocolVersion() ?? null, tools, relisted });
} catch (e) {
  print({ ok: false, error: String(e?.message ?? e).split('\n')[0].slice(0, 200) });
} finally {
  await client.close().catch(() => {});
  process.exit(0);
}
