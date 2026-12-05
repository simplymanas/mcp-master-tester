// Spec checks for MCP protocol version 2026-07-28, as pure functions over what was sent and received.
// The command line (`mcp-master-tester spec`) makes the requests and records each exchange:
//   { method, params, response: { result } | { error }, http?: { status, headers }, probe? }
// probe names a request sent on purpose to see how the server rejects it (see PROBES).
// Each finding has lint's shape, { sev, target, msg }, with the rule it comes from.

export const SPEC_VERSION = '2026-07-28';
export const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
  logLevel: 'io.modelcontextprotocol/logLevel',
};
export const ERRORS = { methodNotFound: -32601, invalidParams: -32602, headerMismatch: -32020, unsupportedVersion: -32022 };

// Results that must carry ttlMs and cacheScope (Caching, "Cacheable Results").
export const CACHEABLE = ['server/discover', 'tools/list', 'prompts/list', 'resources/list', 'resources/templates/list', 'resources/read'];

// Requests sent to see how the server rejects them. None of them can change anything on the server.
export const PROBES = {
  version: { method: 'server/discover', version: '1999-01-01' },
  unknownMethod: { method: 'mcp-master-tester/no-such-method' },
  missingResource: { method: 'resources/read', uri: 'mcp-master-tester-check://no-such-resource' },
  headerMismatch: { method: 'server/discover', header: 'tools/list' },
};

// The rules, for the docs and for --format json. level is the finding's severity when the rule fails.
export const SPEC_RULES = [
  { id: 'era', level: 'error', rule: 'The server supports 2026-07-28', source: 'Versioning' },
  { id: 'discover', level: 'error', rule: 'server/discover answers with supportedVersions and capabilities (MUST)', source: 'Discovery' },
  { id: 'server-info', level: 'warn', rule: 'server/discover names the server in _meta io.modelcontextprotocol/serverInfo (SHOULD)', source: 'Discovery' },
  { id: 'result-type', level: 'error', rule: 'Every result has resultType (MUST)', source: 'Basic: Results' },
  { id: 'cache-hints', level: 'error', rule: 'Cacheable results carry ttlMs >= 0 and cacheScope "public" or "private" (MUST)', source: 'Caching' },
  { id: 'list-order', level: 'warn', rule: 'tools/list comes back the same, in the same order, when asked twice (SHOULD)', source: 'Tools' },
  { id: 'unsupported-version', level: 'error', rule: 'A request for a version the server lacks gets UnsupportedProtocolVersionError -32022 listing the supported versions, with HTTP 400 (MUST)', source: 'Versioning; Streamable HTTP' },
  { id: 'unknown-method', level: 'error', rule: 'An unknown method gets -32601, with HTTP 404 (MUST)', source: 'Streamable HTTP' },
  { id: 'header-mismatch', level: 'error', rule: 'A request whose Mcp-Method header contradicts its body gets HTTP 400 and HeaderMismatch -32020 (MUST)', source: 'Streamable HTTP' },
  { id: 'resource-not-found', level: 'warn', rule: 'Reading a resource that does not exist gets -32602 (was -32002)', source: 'Resources' },
  { id: 'unasked-logs', level: 'error', rule: 'No notifications/message for a request that did not ask for a log level (MUST NOT)', source: 'Logging' },
  { id: 'session', level: 'warn', rule: 'No Mcp-Session-Id: 2026-07-28 has no sessions', source: 'Streamable HTTP' },
  { id: 'deprecated', level: 'info', rule: 'Deprecated features in use: logging, the HTTP+SSE transport', source: 'Deprecated' },
];

const RULE = Object.fromEntries(SPEC_RULES.map((r) => [r.id, r]));
const finding = (id, target, msg, sev = RULE[id].level) => ({ sev, target, msg, rule: id });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const codeOf = (response) => response?.error?.code;
const describe = (response) => (response?.error ? `error ${response.error.code}: ${String(response.error.message ?? '').slice(0, 120)}`
  : response?.result ? 'a result' : 'no answer');

// The findings for one run. transport is 'stdio', 'http' or 'sse'; capabilities and era come from the
// connection; notifications are every notification the server sent during the run.
export function checkSpec({ exchanges = [], notifications = [], transport = 'stdio', era, capabilities = {} }) {
  if (era !== 'modern') {
    // Over stdio the question goes to a separate copy of the server, so there may be no answer to quote.
    const asked = exchanges.find((e) => e.method === 'server/discover' && !e.probe)?.response;
    const how = asked ? `it answered server/discover with ${describe(asked)}, so the connection used initialize instead` : 'asked with server/discover, it gave no sign of supporting it, so the connection used initialize instead';
    return [finding('era', 'server', `doesn't support ${SPEC_VERSION}: ${how}. Move it to an SDK that supports ${SPEC_VERSION} (for TypeScript, @modelcontextprotocol/server 2.x), or test the version it speaks with lint and smoke.`)];
  }
  const findings = [];
  const http = transport !== 'stdio';
  const ordinary = exchanges.filter((e) => !e.probe);
  const probe = (name) => exchanges.find((e) => e.probe === name);

  // server/discover
  const discover = ordinary.find((e) => e.method === 'server/discover');
  const d = discover?.response?.result;
  if (!d) {
    findings.push(finding('discover', 'server/discover', `must be implemented, but it answered with ${describe(discover?.response)}.`));
  } else {
    if (!Array.isArray(d.supportedVersions) || !d.supportedVersions.includes(SPEC_VERSION)) {
      findings.push(finding('discover', 'server/discover', `supportedVersions must be a list that includes "${SPEC_VERSION}" (got ${JSON.stringify(d.supportedVersions ?? null)}).`));
    }
    if (!isObject(d.capabilities)) findings.push(finding('discover', 'server/discover', 'capabilities must be an object, even an empty one.'));
    const info = d._meta?.[META.serverInfo];
    if (!isObject(info) || typeof info.name !== 'string') {
      findings.push(finding('server-info', 'server/discover', `should name the server in _meta "${META.serverInfo}": { "name": …, "version": … }.`));
    }
  }

  // resultType and cache hints, once per method
  const seen = new Set();
  for (const e of ordinary) {
    const result = e.response?.result;
    if (!isObject(result) || seen.has(e.method)) continue;
    seen.add(e.method);
    if (typeof result.resultType !== 'string') {
      findings.push(finding('result-type', e.method, 'result has no resultType. Every result needs one: "complete", or "input_required" while the server waits for input.'));
    }
    if (CACHEABLE.includes(e.method) && (result.resultType ?? 'complete') === 'complete') {
      const problems = [];
      if (typeof result.ttlMs !== 'number' || !Number.isFinite(result.ttlMs)) problems.push('no ttlMs');
      else if (result.ttlMs < 0) problems.push(`ttlMs is ${result.ttlMs}, below 0`);
      if (result.cacheScope === undefined) problems.push('no cacheScope');
      else if (!['public', 'private'].includes(result.cacheScope)) problems.push(`cacheScope is ${JSON.stringify(result.cacheScope)}, not "public" or "private"`);
      if (problems.length) {
        findings.push(finding('cache-hints', e.method, `result has ${problems.join(' and ')}. Add ttlMs (how many milliseconds a client may reuse it; 0 for never) and cacheScope ("private" if it differs per user).`));
      }
    }
  }

  // The same tool list, in the same order, twice
  const lists = ordinary.filter((e) => e.method === 'tools/list' && !e.params?.cursor).map((e) => e.response?.result?.tools).filter(Array.isArray);
  if (lists.length >= 2) {
    const names = lists.slice(0, 2).map((tools) => tools.map((t) => t?.name));
    if (names[0].join('\n') !== names[1].join('\n')) {
      const sameSet = [...names[0]].sort().join('\n') === [...names[1]].sort().join('\n');
      findings.push(finding('list-order', 'tools/list', sameSet
        ? 'returned the same tools in a different order when asked twice. Return them in a fixed order (sort by name), so clients and model prompt caches can reuse the list.'
        : `returned a different list when asked twice (${names[0].length} tools, then ${names[1].length}), with no change announced. A list must not vary between requests.`));
    }
  }

  // A version the server doesn't support
  const v = probe('version');
  if (v) {
    const err = v.response?.error;
    if (!err) {
      findings.push(finding('unsupported-version', 'versions', `accepted a request for protocol version ${PROBES.version.version}, which no server supports. Reject unknown versions with error -32022 and the list of versions you support.`));
    } else if (err.code !== ERRORS.unsupportedVersion) {
      findings.push(finding('unsupported-version', 'versions', `rejected protocol version ${PROBES.version.version} with ${describe(v.response)}. Use UnsupportedProtocolVersionError: code -32022, with data.supported listing your versions.`));
    } else if (!Array.isArray(err.data?.supported)) {
      findings.push(finding('unsupported-version', 'versions', 'rejected an unsupported version with -32022, but without data.supported. List your versions there, so the client can pick one and retry.'));
    }
    if (http && v.http && v.http.status !== 400) {
      findings.push(finding('unsupported-version', 'versions', `answered an unsupported version with HTTP ${v.http.status}; it must be 400 Bad Request.`));
    }
  }

  // An unknown method
  const u = probe('unknownMethod');
  if (u) {
    if (codeOf(u.response) !== ERRORS.methodNotFound) {
      findings.push(finding('unknown-method', 'methods', `answered an unknown method with ${describe(u.response)}; it must be error -32601 (Method not found).`));
    }
    if (http && u.http && u.http.status !== 404) {
      findings.push(finding('unknown-method', 'methods', `answered an unknown method with HTTP ${u.http.status}; it must be 404 Not Found, with the -32601 error in the body.`));
    }
  }

  // Headers that contradict the body (Streamable HTTP)
  const h = probe('headerMismatch');
  if (h) {
    if (h.response?.result) {
      findings.push(finding('header-mismatch', 'headers', `accepted a request whose Mcp-Method header ("${PROBES.headerMismatch.header}") contradicts its body ("${PROBES.headerMismatch.method}"). Check the Mcp-Method, Mcp-Name and MCP-Protocol-Version headers against the body, and reject a mismatch.`));
    } else if (h.http?.status !== 400 || codeOf(h.response) !== ERRORS.headerMismatch) {
      findings.push(finding('header-mismatch', 'headers', `rejected a header that contradicts the body with HTTP ${h.http?.status ?? '?'} and ${describe(h.response)}; it must be HTTP 400 with HeaderMismatch, error -32020.`));
    }
  }

  // A resource that doesn't exist
  const r = probe('missingResource');
  if (r?.response?.error && r.response.error.code !== ERRORS.invalidParams) {
    findings.push(finding('resource-not-found', 'resources/read', r.response.error.code === -32002
      ? 'answered a missing resource with -32002, the code before 2026-07-28. Use -32602 (Invalid Params).'
      : `answered a missing resource with ${describe(r.response)}. Use -32602 (Invalid Params).`));
  }

  // Logs nobody asked for
  const logs = notifications.filter((n) => n.method === 'notifications/message');
  if (logs.length) {
    findings.push(finding('unasked-logs', 'logging', `sent ${logs.length} log message${logs.length === 1 ? '' : 's'} (notifications/message) though no request asked for a log level. Send logs only for requests whose _meta has "${META.logLevel}", at that level or above.`));
  }

  // Sessions are gone
  if (http && exchanges.some((e) => e.http?.headers?.['mcp-session-id'])) {
    findings.push(finding('session', 'headers', 'sent an Mcp-Session-Id header. 2026-07-28 has no sessions: keep state the client must pass back in explicit handles, such as a tool argument.'));
  }

  // Deprecated, still allowed
  const caps = isObject(d?.capabilities) ? d.capabilities : capabilities;
  if (caps?.logging) findings.push(finding('deprecated', 'logging', 'declares the logging capability, deprecated in 2026-07-28. It still works; for new code, log to stderr (stdio) or use OpenTelemetry.'));
  if (transport === 'sse') findings.push(finding('deprecated', 'transport', 'serves the HTTP+SSE transport, deprecated. Serve Streamable HTTP.'));

  return findings;
}

// The _meta every 2026-07-28 request carries.
export const requestMeta = (version = SPEC_VERSION, clientInfo = { name: 'mcp-master-tester', version: '0' }) => ({
  [META.protocolVersion]: version, [META.clientInfo]: clientInfo, [META.clientCapabilities]: {},
});
