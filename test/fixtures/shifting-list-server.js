// Fixture MCP server for the scorecard tests: its tool list changes after the first tools/list, so a
// second listing in the same session gives a different answer.
import { serve } from './legacy-mcp.js';

const tool = (name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } });
let calls = 0;
serve({ name: 'shifting-fixture', version: '0.0.1' }, {
  'tools/list': () => ({ tools: ++calls === 1 ? [tool('alpha')] : [tool('alpha'), tool('beta')] }),
});
