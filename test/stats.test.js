// Tests for session statistics (public/stats.js): counting tool use from the protocol log's events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStats, recordEvent, summarize, percentile, CONTEXT_WINDOW } from '../public/stats.js';
import { toolListSize } from '../public/lint.js';

const out = (ts, msg) => ({ type: 'rpc', dir: 'out', ts, msg: { jsonrpc: '2.0', ...msg } });
const inn = (ts, msg) => ({ type: 'rpc', dir: 'in', ts, msg: { jsonrpc: '2.0', ...msg } });
const call = (id, name) => ({ id, method: 'tools/call', params: { name, arguments: {} } });
const text = (chars) => ({ content: [{ type: 'text', text: 'x'.repeat(chars) }] });
const run = (events, tools) => { const s = newStats(1000); events.forEach((e) => recordEvent(s, e)); return summarize(s, tools); };

const tools = ['search', 'get', 'delete'].map((name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: 'object' } }));

test('a tool call is timed and its result counted as the model would see it', () => {
  const s = run([
    out(1000, call(1, 'search')), inn(1250, { id: 1, result: text(4000) }),
    out(2000, call(2, 'search')), inn(2050, { id: 2, result: text(400) }),
    out(3000, call(3, 'get')), inn(3010, { id: 3, result: { content: [], isError: true } }),
  ], tools);
  assert.deepEqual(s.byTool.map((t) => [t.name, t.calls, t.errors, t.p50, t.p95, t.avgTokens, t.maxTokens]),
    [['search', 2, 0, 50, 250, 550, 1000], ['get', 1, 1, 10, 10, 0, 0]]);
  assert.deepEqual([s.toolCalls, s.toolErrors, s.resultTokens, s.durationMs], [3, 1, 1100, 2010]);
  assert.deepEqual(s.neverCalled, ['delete']);
  assert.equal(s.definitionTokens, toolListSize(tools).tokens);
  assert.equal(s.windowShare.results, 1100 / CONTEXT_WINDOW);
});

test('JSON-RPC errors count as failed, for the tool and for the method', () => {
  const s = run([out(0, call(1, 'nope')), inn(5, { id: 1, error: { code: -32602, message: 'Unknown tool' } })]);
  assert.deepEqual([s.byTool[0].calls, s.byTool[0].errors, s.errors], [1, 1, 1]);
  assert.deepEqual(s.byMethod, [{ method: 'tools/call', requests: 1, errors: 1 }]);
});

test('structuredContent counts when it is larger than the text', () => {
  const s = run([out(0, call(1, 'get')), inn(1, { id: 1, result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { rows: 'y'.repeat(800) } } })]);
  assert.equal(s.byTool[0].avgTokens, Math.round(JSON.stringify({ rows: 'y'.repeat(800) }).length / 4));
});

test('an input_required round is counted apart, and the call it leads to is timed from its own request', () => {
  const s = run([
    out(0, call(1, 'book')), inn(100, { id: 1, result: { resultType: 'input_required', inputRequests: {} } }),
    out(500, call(2, 'book')), inn(530, { id: 2, result: { resultType: 'complete', content: [] } }),
  ]);
  assert.deepEqual([s.byTool[0].calls, s.byTool[0].inputRounds, s.byTool[0].p50], [1, 1, 30]);
});

test('other requests, server requests and notifications are counted, and nothing else breaks it', () => {
  const s = run([
    out(0, { id: 1, method: 'tools/list' }), inn(5, { id: 1, result: { tools: [] } }),
    out(6, { method: 'notifications/initialized' }),
    inn(7, { id: 'srv-1', method: 'elicitation/create', params: {} }),
    out(8, { id: 'srv-1', result: { action: 'accept' } }),
    inn(9, { method: 'notifications/message', params: { level: 'info', data: 'hi' } }),
    inn(10, { id: 99, result: {} }),                  // an answer to nothing we sent
    out(11, { id: 2, method: 'subscriptions/listen' }), // open by design
    out(12, call(3, 'slow')),                         // still waiting
    { type: 'stderr', text: 'noise', ts: 13 }, { type: 'rpc', dir: 'in' }, null,
  ]);
  assert.deepEqual([s.requests, s.serverRequests, s.notifications, s.waiting, s.toolCalls], [3, 1, 1, 1, 0]);
  assert.deepEqual(s.byMethod.map((m) => m.method), ['subscriptions/listen', 'tools/call', 'tools/list']);
});

test('percentile uses the nearest rank', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.equal(percentile([300, 100, 200], 50), 200, 'sorted first');
});
