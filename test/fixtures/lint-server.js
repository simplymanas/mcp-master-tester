// Fixture MCP server for the CLI lint tests: serves tool definitions with known problems.
// Pass "clean" as the first argument to serve one tool that passes every error and warning rule.
import { serve } from './legacy-mcp.js';

const clean = {
  name: 'read_note',
  description: 'Reads one note by id. Don\'t use it to search; use search_notes instead.',
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Note id, e.g. "n_42"' } }, required: ['id'] },
  annotations: { readOnlyHint: true },
};
const broken = [
  clean,
  { ...clean }, // duplicate name: error
  { name: 'send_mail', inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to', 'subject'] } }, // undefined required field: error; no description: warn
];

serve({ name: 'lint-fixture', version: '0.0.1' }, {
  'tools/list': () => ({ tools: process.argv[2] === 'clean' ? [clean] : broken }),
  'tools/call': () => ({ content: [{ type: 'text', text: 'ok' }] }),
});
