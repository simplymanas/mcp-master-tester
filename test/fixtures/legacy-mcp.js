// A minimal MCP server over stdio for the 2025 protocol versions (initialize, then requests), with no
// dependencies: CI runs these fixtures where only the tester's own dependencies are installed (the
// GitHub Action, the Docker image), and a hand-written server sends exactly what a test needs.
//   serve({ name, version }, { 'tools/list': (params) => result, ... })
// A handler that throws { code, message } answers with that JSON-RPC error; any other throw is -32603.
// A method with no handler answers -32601, which is also how the server answers server/discover.
import { createInterface } from 'node:readline';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const rpcError = (code, message) => Object.assign(new Error(message), { code });

export function serve(serverInfo, handlers, capabilities = { tools: {} }) {
  const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const methods = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion: VERSIONS.includes(protocolVersion) ? protocolVersion : VERSIONS[0],
      capabilities,
      serverInfo,
    }),
    ping: () => ({}),
    ...handlers,
  };
  createInterface({ input: process.stdin }).on('line', async (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined) return; // a notification, such as notifications/initialized
    const handler = methods[msg.method];
    if (!handler) return send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    try {
      send({ id: msg.id, result: await handler(msg.params ?? {}) });
    } catch (err) {
      send({ id: msg.id, error: { code: err.code ?? -32603, message: err.message } });
    }
  });
}
