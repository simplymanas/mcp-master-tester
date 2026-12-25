// Fixture MCP server for the trace id tests: `echo_meta` answers with the _meta it received, and
// `fail` answers with a JSON-RPC error whose message is that _meta.
import { rpcError, serve } from './legacy-mcp.js';

const inputSchema = { type: 'object', properties: {} };

serve({ name: 'meta-fixture', version: '0.0.1' }, {
  'tools/list': () => ({ tools: [{ name: 'echo_meta', inputSchema }, { name: 'fail', inputSchema }] }),
  'tools/call': ({ name, _meta }) => {
    if (name === 'fail') throw rpcError(-32000, JSON.stringify(_meta));
    return { content: [{ type: 'text', text: JSON.stringify(_meta) }] };
  },
});
