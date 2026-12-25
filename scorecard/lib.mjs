// Monthly scorecard: pure functions shared by select.mjs, scan.mjs and build.mjs, and unit-tested in
// test/scorecard.test.js. No network and no file access here.
import { createHash } from 'node:crypto';
import { canonical } from '../public/diff.js';
import { lintTools, writeVerb } from '../public/lint.js';
import { commandFor } from '../public/registry.js';

export const TOP_N = 100;
export const WORK_DIR = '/work';  // a server's working directory inside the scan container
const OFFICIAL = 'io.modelcontextprotocol.registry/official';

// ---------- the registry ----------

// The latest, active version of each server. The registry API returns these with ?version=latest,
// but filtering again keeps a test fixture or an API change from slipping through.
export function activeServers(entries) {
  return entries.filter((e) => {
    const m = e?._meta?.[OFFICIAL];
    return e?.server?.name && m?.status === 'active' && m?.isLatest !== false;
  });
}

// PyPI compares project names in this form (PEP 503), and so does its download data.
export const pypiName = (name) => String(name).toLowerCase().replace(/[-_.]+/g, '-');

const packageKey = (type, identifier) => `${type}:${type === 'pypi' ? pypiName(identifier) : identifier}`;

// Every npm or PyPI package a registry server runs over stdio, once each. When several registry
// entries point at the same package, the first keeps it: the list is sorted by name, so the choice is stable.
export function packageCandidates(servers) {
  const out = new Map();
  for (const { server: s, _meta } of [...servers].sort((a, b) => a.server.name.localeCompare(b.server.name))) {
    for (const p of s.packages ?? []) {
      if (!['npm', 'pypi'].includes(p.registryType) || p.transport?.type !== 'stdio' || typeof p.identifier !== 'string') continue;
      const key = packageKey(p.registryType, p.identifier);
      if (out.has(key)) continue;
      out.set(key, {
        key, type: p.registryType, identifier: p.identifier, version: p.version ?? null,
        registryName: s.name, title: s.title ?? null, publishedAt: _meta?.[OFFICIAL]?.publishedAt ?? null, pkg: p,
      });
    }
  }
  return out;
}

// The command a registry package entry gives, shared with `mcp-master-tester registry`.
export { commandFor };

// The TOP_N most downloaded packages, most first; ties keep registry-name order.
export function pickTop(candidates, downloads, n = TOP_N) {
  return [...candidates.values()]
    .map((c) => ({ ...c, downloads: downloads.get(c.key) ?? 0 }))
    .filter((c) => c.downloads > 0)
    .sort((a, b) => b.downloads - a.downloads || a.registryName.localeCompare(b.registryName))
    .slice(0, n);
}

// A short, stable id for a package: npm-playwright-mcp, pypi-mcp-server-time.
export const packageId = (type, identifier) => `${type}-${(type === 'pypi' ? pypiName(identifier) : identifier).replace(/^@/, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;

// The run list: the top packages, then the baseline servers from the first survey that aren't among them.
// A baseline server that is also in the top keeps its baseline id, name and command, so its history continues.
export function planServers(top, baseline) {
  const byKey = new Map(baseline.filter((b) => b.package).map((b) => [packageKey(b.package.type, b.package.identifier), b]));
  const used = new Set();
  const list = top.map((c, i) => {
    const base = byKey.get(c.key);
    const row = {
      id: base?.id ?? packageId(c.type, c.identifier), name: base?.name ?? c.title ?? c.identifier, by: base?.by ?? c.registryName.split('/')[0],
      rank: i + 1, downloads: c.downloads, registryName: c.registryName,
      package: { type: c.type, identifier: c.identifier, version: c.version },
      source: base ? 'both' : 'top',
    };
    if (base) { used.add(base.id); return { ...row, command: base.command, url: base.url, env: base.env ?? {}, needs: [] }; }
    const cmd = commandFor(c);
    return cmd.problem ? { ...row, problem: cmd.problem } : { ...row, command: cmd.command, env: cmd.env, needs: cmd.needs };
  });
  for (const b of baseline) {
    if (used.has(b.id)) continue;
    list.push({ id: b.id, name: b.name, by: b.by, rank: null, downloads: null, registryName: null, package: b.package ?? null,
      source: 'baseline', command: b.command, url: b.url, env: b.env ?? {}, needs: [] });
  }
  return list;
}

// Facts about the whole registry, from its listing alone: nothing is run.
export function registryStats(entries, now = new Date()) {
  const active = activeServers(entries);
  const since = new Date(now.getTime() - 30 * 86400_000).toISOString();
  const publishers = new Map();
  let remoteOnly = 0, packageOnly = 0, both = 0, recent = 0;
  const types = {};
  for (const { server: s, _meta } of active) {
    const r = (s.remotes ?? []).length > 0, p = (s.packages ?? []).length > 0;
    if (r && p) both++; else if (r) remoteOnly++; else if (p) packageOnly++;
    if ((_meta?.[OFFICIAL]?.publishedAt ?? '') >= since) recent++;
    for (const k of new Set((s.packages ?? []).map((x) => x.registryType))) types[k] = (types[k] ?? 0) + 1;
    const ns = s.name.split('/')[0];
    publishers.set(ns, (publishers.get(ns) ?? 0) + 1);
  }
  const counts = [...publishers.values()].sort((a, b) => b - a);
  const top10 = counts.slice(0, 10).reduce((a, b) => a + b, 0);
  return {
    servers: active.length, deprecated: entries.filter((e) => e?._meta?.[OFFICIAL]?.status === 'deprecated').length,
    publishedLast30Days: recent, remoteOnly, packageOnly, both, packageTypes: types,
    publishers: publishers.size, top10PublishersServers: top10,
  };
}

// ---------- who published a server ----------

// The GitHub account behind an io.github.<owner>/... registry name, or null for other names.
export function githubOwner(registryName) {
  const m = /^io\.github\.([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\//.exec(String(registryName ?? ''));
  return m ? m[1] : null;
}

// Who published a server, from its registry name alone: a domain namespace (com.microsoft/...), which the
// registry only grants after the publisher proves it owns the domain; a GitHub organization; a personal
// GitHub account; or unknown (no registry name, or the account type couldn't be looked up). ownerTypes
// maps a GitHub login to the type GitHub's users API gives: 'Organization' or 'User'.
// This says who published a server, not whether to trust it: that is each client's decision.
export function publisherKind(registryName, ownerTypes = new Map()) {
  if (!registryName) return 'unknown';
  const owner = githubOwner(registryName);
  if (owner) {
    const type = ownerTypes.get(owner.toLowerCase());
    return type === 'Organization' ? 'org' : type === 'User' ? 'personal' : 'unknown';
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(registryName) ? 'domain' : 'unknown';
}
export const PUBLISHER_KINDS = ['domain', 'org', 'personal', 'unknown'];

// ---------- results from the scan ----------

const LIMITS = { tools: 2000, nameChars: 256, textChars: 200 };
const str = (v, max = LIMITS.textChars) => (typeof v === 'string' ? v.slice(0, max) : null);

// A scan result comes from a job that ran other people's code, so it is checked before anything uses it:
// the shape, the sizes, and every string that can reach the page. Returns null when it can't be trusted.
export function checkScanResult(raw, id) {
  if (!raw || typeof raw !== 'object' || raw.id !== id) return null;
  if (!raw.ok) return { ok: false, error: str(raw.error) ?? 'failed', ms: Number.isFinite(raw.ms) ? raw.ms : null };
  if (!Array.isArray(raw.tools) || raw.tools.length > LIMITS.tools) return null;
  if (!raw.tools.every((t) => t && typeof t === 'object' && !Array.isArray(t) && typeof t.name === 'string' && t.name.length <= LIMITS.nameChars)) return null;
  const server = raw.server && typeof raw.server === 'object' ? { name: str(raw.server.name), version: str(raw.server.version) } : { name: null, version: null };
  // The second listing in the same session: kept only when it has exactly the expected shape.
  const re = raw.relisted;
  const relisted = re && typeof re === 'object' && typeof re.same === 'boolean' && Number.isInteger(re.tools) && re.tools >= 0 && re.tools <= LIMITS.tools
    ? { same: re.same, tools: re.tools } : null;
  // The protocol version the server settled on: a date, such as 2026-07-28, or nothing.
  const protocolVersion = typeof raw.protocolVersion === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.protocolVersion) ? raw.protocolVersion : null;
  return { ok: true, tools: raw.tools, server, protocolVersion, relisted, ms: Number.isFinite(raw.ms) ? raw.ms : null };
}

const size = (x) => JSON.stringify(x ?? null).length;
const tokens = (chars) => Math.round(chars / 4);

// The token count the page shows: a real o200k count when there is one, else the characters / 4
// estimate that lint and the first survey use.
export const shownTokens = (m) => m.o200k ?? m.tokens;
export const shownTokensWithoutOutputSchemas = (m) => m.o200kWithoutOutputSchemas ?? m.tokensWithoutOutputSchemas;

// A parameter that lists its allowed values: an enum, an array of enum values, or a choice of constants.
export function hasEnum(p) {
  if (!p || typeof p !== 'object') return false;
  if (Array.isArray(p.enum) && p.enum.length) return true;
  if (p.items && typeof p.items === 'object' && Array.isArray(p.items.enum) && p.items.enum.length) return true;
  const options = Array.isArray(p.oneOf) ? p.oneOf : Array.isArray(p.anyOf) ? p.anyOf : null;
  return Boolean(options?.length && options.every((o) => o && typeof o === 'object' && 'const' in o));
}

// A tool that deletes: marked destructive, or named for one of these verbs (from lint's list of write verbs).
const DELETE_VERBS = new Set(['delete', 'remove', 'drop', 'destroy', 'purge', 'wipe', 'truncate', 'erase']);
const annotationsOf = (t) => (t.annotations && typeof t.annotations === 'object' ? t.annotations : {});
export const deletes = (t) => annotationsOf(t).destructiveHint === true || DELETE_VERBS.has(writeVerb(t.name));
// A tool that changes something: it deletes, is named for a write verb, or says it isn't read-only.
export const writes = (t) => deletes(t) || writeVerb(t.name) !== null || annotationsOf(t).readOnlyHint === false;

// One hash per part of the tool list, so a change can be traced to the part that changed. Each is over
// the tools sorted by name, with that part only; a tool without the part counts as null.
export const HASH_PARTS = { names: null, descriptions: 'description', inputSchemas: 'inputSchema', outputSchemas: 'outputSchema', annotations: 'annotations' };
const shortHash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);
export function partHashes(tools) {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.fromEntries(Object.entries(HASH_PARTS).map(([part, field]) => [part,
    shortHash(field ? sorted.map((t) => [t.name, canonical(t[field] ?? null)]) : sorted.map((t) => t.name))]));
}

// Where one tool's tokens go: its description, input schema and output schema, and the rest (the name,
// title, annotations and the JSON around them). weigh counts a JSON string.
export function toolParts(t, weigh) {
  const all = weigh(JSON.stringify(t));
  const part = (v) => (v === undefined ? 0 : weigh(JSON.stringify(v)));
  const description = part(t.description), inputSchema = part(t.inputSchema), outputSchema = part(t.outputSchema);
  return { description, inputSchema, outputSchema, rest: Math.max(0, all - description - inputSchema - outputSchema) };
}

// The numbers the scorecard shows for one server: the same measures as the first survey, plus a real
// token count when a counter is given (build.mjs passes OpenAI's o200k tokenizer).
export function serverMetrics(tools, { count } = {}) {
  const withoutOut = tools.map((t) => (t.outputSchema === undefined ? t : { ...t, outputSchema: undefined }));
  const real = (list) => (count ? count(list.map((t) => JSON.stringify(t)).join('')) : undefined);
  const findings = (() => { try { return lintTools(tools); } catch { return []; } })();
  const params = tools.flatMap((t) => Object.values(t.inputSchema?.properties ?? {}));
  // The largest tool by the same measure the page shows: the real count when there is one.
  const weigh = count ? (t) => count(JSON.stringify(t)) : size;
  const weighText = count ?? ((text) => tokens(text.length));
  const weights = new Map(tools.map((t) => [t, weigh(t)]));
  const big = tools.reduce((a, t) => (!a || weights.get(t) > weights.get(a) ? t : a), null);
  const ann = (t) => (t.annotations && typeof t.annotations === 'object' ? t.annotations : {});
  return {
    tools: tools.length,
    tokens: tokens(tools.reduce((n, t) => n + size(t), 0)),
    // Some clients don't pass outputSchema on to the model; for them, this is the cost.
    tokensWithoutOutputSchemas: tokens(withoutOut.reduce((n, t) => n + size(t), 0)),
    o200k: real(tools),
    o200kWithoutOutputSchemas: real(withoutOut),
    largest: big ? { name: big.name, tokens: tokens(size(big)), ...(count ? { o200k: weights.get(big) } : {}), parts: toolParts(big, weighText) } : null,
    labelled: tools.filter((t) => t.annotations && Object.keys(t.annotations).length).length,
    readOnly: tools.filter((t) => ann(t).readOnlyHint === true).length,
    destructive: tools.filter((t) => ann(t).destructiveHint === true).length,
    // A server can leave deleting out on purpose (archive instead of delete), or only read.
    deletes: tools.filter(deletes).length,
    writes: tools.filter(writes).length,
    noDescription: tools.filter((t) => !t.description).length,
    params: params.length,
    paramsNoDescription: params.filter((p) => !(p && typeof p === 'object' && p.description)).length,
    paramsEnum: params.filter(hasEnum).length,
    outputSchemas: tools.filter((t) => t.outputSchema).length,
    lint: { error: findings.filter((f) => f.sev === 'error').length, warn: findings.filter((f) => f.sev === 'warn').length },
    toolNames: tools.map((t) => t.name).sort(),
    // Order doesn't count: a server that lists the same tools in another order hasn't changed.
    hash: createHash('sha256').update(JSON.stringify(canonical([...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))))).digest('hex').slice(0, 16),
    hashes: partHashes(tools),
  };
}

// What changed for one server since the previous scorecard.
export function changeSince(prev, cur) {
  if (!prev?.metrics || !cur?.metrics) return null;
  const before = new Set(prev.metrics.toolNames ?? []), after = new Set(cur.metrics.toolNames ?? []);
  return {
    // Compare like with like: real counts when both months have them, else the estimates.
    tokens: prev.metrics.o200k !== undefined && cur.metrics.o200k !== undefined ? cur.metrics.o200k - prev.metrics.o200k : cur.metrics.tokens - prev.metrics.tokens,
    tools: cur.metrics.tools - prev.metrics.tools,
    added: [...after].filter((n) => !before.has(n)),
    removed: [...before].filter((n) => !after.has(n)),
    changed: prev.metrics.hash !== undefined && prev.metrics.hash !== cur.metrics.hash,
    // Which parts changed, once both months have a hash per part (from February 2027).
    parts: prev.metrics.hashes && cur.metrics.hashes
      ? Object.keys(HASH_PARTS).filter((k) => prev.metrics.hashes[k] !== cur.metrics.hashes[k]) : null,
  };
}

// A scheduled run that starts late (GitHub delays cron, sometimes by most of a day) mustn't make a second
// scorecard for a month that already has one, published or waiting as a pull request branch.
// files: names in docs/scorecard; branches: remote branch names. Returns what was found, or null.
export function alreadyThisMonth(date, { files = [], branches = [] } = {}) {
  const month = String(date).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) return null;
  return files.find((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.startsWith(`${month}-`))
    ?? branches.find((b) => /^scorecard\/\d{4}-\d{2}-\d{2}$/.test(b) && b.startsWith(`scorecard/${month}-`)) ?? null;
}

export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
