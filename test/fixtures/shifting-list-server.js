// Fixture MCP server for the scorecard tests: its tool list changes after the first tools/list, so a
// second listing in the same session gives a different answer.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const tool = (name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } });
let calls = 0;
const server = new Server({ name: 'shifting-fixture', version: '0.0.1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ++calls === 1 ? [tool('alpha')] : [tool('alpha'), tool('beta')] }));
await server.connect(new StdioServerTransport());
