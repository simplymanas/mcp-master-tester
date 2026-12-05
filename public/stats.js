// Session statistics: what a session's JSON-RPC traffic says about how its tools were used.
// Pure functions over the protocol log's events ({ type: 'rpc', dir: 'out' | 'in', ts, msg }), so the
// web UI's live session and a recorded session can be summarised the same way.
//
//   const stats = newStats();
//   for (const e of events) recordEvent(stats, e);
//   const summary = summarize(stats, tools);
import { resultChars, toolListSize } from './lint.js';

export const CONTEXT_WINDOW = 200000; // tokens: the window a share is given against

const tokens = (chars) => Math.round(chars / 4);

export function newStats(startedAt = Date.now()) {
  return {
    startedAt,
    lastAt: startedAt,
    pending: new Map(),   // id of a client request -> { method, name, ts }
    calls: new Map(),     // tool name -> { calls, errors, inputRounds, ms: [], chars: [] }
    methods: new Map(),   // method -> { requests, errors }
    serverRequests: 0,    // requests the server sent the client, such as elicitation/create
    notifications: 0,     // notifications from the server, log messages included
  };
}

// What a result adds to the model's context: for a tool, what lint counts; otherwise the result as JSON.
function charsOf(method, result) {
  if (!result) return 0;
  if (method === 'tools/call') return resultChars(result);
  return JSON.stringify(result).length;
}

function slot(map, key, fresh) {
  if (!map.has(key)) map.set(key, fresh());
  return map.get(key);
}

export function recordEvent(stats, e) {
  if (e?.type !== 'rpc' || !e.msg || typeof e.msg !== 'object') return;
  const m = e.msg;
  // A recording is a file anyone could have written: every field is checked before use.
  const ts = Number.isFinite(e.ts) && Math.abs(e.ts) < 1e15 ? e.ts : stats.lastAt;
  stats.lastAt = Math.max(stats.lastAt, ts);
  const method = typeof m.method === 'string' ? m.method : null;
  if (e.dir === 'out') {
    if (method && m.id !== undefined) {
      stats.pending.set(m.id, { method, name: method === 'tools/call' ? String(m.params?.name ?? '') : null, ts });
      slot(stats.methods, method, () => ({ requests: 0, errors: 0 })).requests++;
    }
    return;
  }
  // From the server: a request to the client, a notification, or the answer to one of ours.
  if (m.method !== undefined) {
    if (m.id !== undefined) stats.serverRequests++;
    else stats.notifications++;
    return;
  }
  const req = stats.pending.get(m.id);
  if (!req) return;
  stats.pending.delete(m.id);
  const failed = Boolean(m.error) || m.result?.isError === true;
  if (failed) stats.methods.get(req.method).errors++;
  if (req.method !== 'tools/call') return;
  const tool = slot(stats.calls, req.name, () => ({ calls: 0, errors: 0, inputRounds: 0, ms: [], chars: [] }));
  // 2026-07-28: a server that needs input answers input_required, and the client asks again with the
  // answers. That round isn't a finished call, so it's counted apart and not timed.
  if (m.result?.resultType === 'input_required') { tool.inputRounds++; return; }
  tool.calls++;
  if (failed) tool.errors++;
  tool.ms.push(Math.max(0, ts - req.ts));
  tool.chars.push(charsOf(req.method, m.result));
}

// The value below which the given share of the sorted numbers fall (nearest rank).
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const sum = (values) => values.reduce((a, b) => a + b, 0);

/**
 * Summarise a session.
 * @param {object} stats  from newStats and recordEvent
 * @param {object[]} [tools]  the server's tool list, to cost it and to find the tools never called
 */
export function summarize(stats, tools = []) {
  const byTool = [...stats.calls].map(([name, t]) => ({
    name,
    calls: t.calls,
    errors: t.errors,
    inputRounds: t.inputRounds,
    p50: percentile(t.ms, 50),
    p95: percentile(t.ms, 95),
    tokens: tokens(sum(t.chars)),
    avgTokens: t.calls ? tokens(sum(t.chars) / t.calls) : 0,
    maxTokens: tokens(Math.max(0, ...t.chars)),
  })).sort((a, b) => b.calls - a.calls || b.tokens - a.tokens || a.name.localeCompare(b.name));
  const called = new Set(byTool.map((t) => t.name));
  const definitions = tools.length ? toolListSize(tools).tokens : 0;
  const resultTokens = sum(byTool.map((t) => t.tokens));
  const requests = sum([...stats.methods.values()].map((v) => v.requests));
  return {
    durationMs: Math.max(0, stats.lastAt - stats.startedAt),
    requests,
    errors: sum([...stats.methods.values()].map((v) => v.errors)),
    toolCalls: sum(byTool.map((t) => t.calls)),
    toolErrors: sum(byTool.map((t) => t.errors)),
    serverRequests: stats.serverRequests,
    notifications: stats.notifications,
    // Requests still unanswered, not counting the subscriptions/listen stream, which stays open by design.
    waiting: [...stats.pending.values()].filter((r) => r.method !== 'subscriptions/listen').length,
    definitionTokens: definitions,
    resultTokens,
    windowShare: { definitions: definitions / CONTEXT_WINDOW, results: resultTokens / CONTEXT_WINDOW },
    byTool,
    byMethod: [...stats.methods].map(([method, v]) => ({ method, ...v })).sort((a, b) => b.requests - a.requests || a.method.localeCompare(b.method)),
    neverCalled: tools.map((t) => t.name).filter((n) => !called.has(n)),
  };
}

/**
 * Read a recording made by `mcp-master-tester record`: one JSON object per line.
 * Returns the stats, the tool list the server gave (the last listing, all its pages), what the server
 * said about itself, and the recording's own first and last lines. Lines that don't parse are counted.
 */
export function readRecording(text) {
  const lines = String(text).split('\n').filter((l) => l.trim());
  let meta = null, end = null, bad = 0, raw = 0, sessions = 0;
  const entries = [];
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { bad++; continue; }
    if (!e || typeof e !== 'object') { bad++; continue; }
    // record appends, so a file given with --out can hold several sessions, each starting with meta.
    if (e.type === 'meta') { sessions++; if (!meta) meta = e; else entries.push({ type: 'session' }); }
    else if (e.type === 'end') end = e;
    else if (e.type === 'raw') raw++;
    else if (e.type === 'rpc' && e.msg && typeof e.msg === 'object') entries.push(e);
  }
  const finite = (n) => (Number.isFinite(n) && Math.abs(n) < 1e15 ? n : null);
  const startedAt = finite(meta?.startedAt) ?? finite(entries.find((e) => e.ts !== undefined)?.ts) ?? Date.now();
  const stats = newStats(startedAt);
  const isTool = (t) => t && typeof t === 'object' && !Array.isArray(t) && typeof t.name === 'string';
  // Which of our requests each answer belongs to, to find the tool list and the server's details.
  const asked = new Map();
  let tools = [], listing = [], server = null, protocolVersion = null;
  for (const e of entries) {
    // A new session reuses request ids from 1: forget what the last one left unanswered.
    if (e.type === 'session') { stats.pending.clear(); asked.clear(); continue; }
    recordEvent(stats, e);
    const m = e.msg;
    if (e.dir === 'out' && typeof m.method === 'string' && m.id !== undefined) { asked.set(m.id, m); continue; }
    if (e.dir !== 'in' || m.method || !asked.has(m.id) || !m.result) continue;
    const req = asked.get(m.id);
    asked.delete(m.id);
    if (req.method === 'initialize') {
      server = m.result.serverInfo ?? server;
      protocolVersion = m.result.protocolVersion ?? protocolVersion;
    } else if (req.method === 'server/discover') {
      server = m.result._meta?.['io.modelcontextprotocol/serverInfo'] ?? server;
      protocolVersion = req.params?._meta?.['io.modelcontextprotocol/protocolVersion'] ?? protocolVersion;
    } else if (req.method === 'tools/list' && Array.isArray(m.result.tools)) {
      // A listing without a cursor starts over; one with a cursor continues it.
      const page = m.result.tools.filter(isTool);
      listing = req.params?.cursor ? [...listing, ...page] : page;
      tools = listing;
    }
  }
  // On 2026-07-28 there is no initialize: the version each request carries is the one in use.
  if (!protocolVersion) protocolVersion = entries.find((e) => e.dir === 'out' && e.msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'])?.msg.params._meta['io.modelcontextprotocol/protocolVersion'] ?? null;
  if (finite(end?.ts)) stats.lastAt = Math.max(stats.lastAt, end.ts);
  const command = Array.isArray(meta?.command) ? meta.command.map((c) => String(c)) : null;
  return {
    meta: meta && { version: typeof meta.version === 'string' ? meta.version : null, transport: typeof meta.transport === 'string' ? meta.transport : null, command, startedAt: finite(meta.startedAt) },
    end: end && { code: Number.isInteger(end.code) ? end.code : null, ts: finite(end.ts) },
    stats, tools, sessions: Math.max(1, sessions),
    server: server && typeof server === 'object' ? { name: String(server.name ?? ''), version: String(server.version ?? '') } : null,
    protocolVersion: typeof protocolVersion === 'string' ? protocolVersion : null,
    messages: entries.filter((e) => e.type === 'rpc').length, raw, bad,
  };
}
