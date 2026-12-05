// Fixture MCP server built on the v2 SDK, for the 2026-07-28 protocol (no initialize, server/discover).
//   (no argument)  serves both eras, like most servers built on the v2 SDK
//   strict         2026-07-28 only: a 2025 initialize is refused
import { Server, inputRequired } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const mode = process.argv[2];
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const weatherOut = { type: 'object', properties: { city: { type: 'string' }, celsius: { type: 'number' } }, required: ['city', 'celsius'] };

const tools = [
  {
    name: 'get_weather',
    description: 'Current weather for a city.',
    inputSchema: { type: 'object', properties: { city: { type: 'string', enum: ['Pune', 'Oslo'] } }, required: ['city'] },
    outputSchema: weatherOut,
    annotations: { readOnlyHint: true },
    // Logs at info: on 2026-07-28 the client gets it only when the request carries a log level.
    run: async ({ city }, ctx) => {
      await ctx.mcpReq.log('info', `weather for ${city}`);
      return { ...text(`${city}: 21`), structuredContent: { city, celsius: 21 } };
    },
  },
  {
    name: 'book_table',
    description: 'Books a table, asking the user how many people are coming.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: false },
    // 2026-07-28: the server asks for input by answering input_required; the client retries with the answer.
    run: (args, ctx) => {
      const answer = ctx.mcpReq.inputResponses?.people;
      if (!answer) {
        return inputRequired({
          inputRequests: {
            people: { method: 'elicitation/create', params: { mode: 'form', message: 'How many people?', requestedSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] } } },
          },
        });
      }
      return answer.action === 'accept' ? text(`Booked for ${answer.content.count}`) : text('Not booked');
    },
  },
];

serveStdio(() => {
  const server = new Server({ name: 'modern-fixture', version: '2.0.0' }, { capabilities: { tools: { listChanged: true }, logging: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: tools.map(({ run, ...tool }) => tool) }));
  server.setRequestHandler('tools/call', (request, ctx) => {
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) throw new Error(`Unknown tool: ${request.params.name}`);
    return tool.run(request.params.arguments ?? {}, ctx);
  });
  return server;
}, { legacy: mode === 'strict' ? 'reject' : 'serve' });
