// Monthly scorecard: render docs/scorecard.html from one month's data and the month before.
// Every string from a server or the registry is escaped, and the page loads nothing but site.css,
// under the same Content-Security-Policy as the rest of the site.
import { shownTokens as tok, shownTokensWithoutOutputSchemas as tokNoOut, median } from './lib.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (x) => (x === null || x === undefined ? '' : Number(x).toLocaleString('en-US'));
const signed = (x) => (x > 0 ? `+${n(x)}` : x < 0 ? `−${n(-x)}` : '0');
const day = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const plural = (k, word, many = `${word}s`) => `${n(k)} ${k === 1 ? word : many}`;
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

export const REASONS = {
  setup: 'needs a setting the registry entry has no value for',
  key: 'needs a key or sign-in',
  timeout: 'no answer within 3 minutes',
  // Neutral on purpose: a server that exits may need a key or setting its entry doesn't declare, or
  // another operating system, as often as its entry gives a wrong command.
  exited: "exited before listing its tools, started the way its registry entry says",
  stopped: 'stopped before listing its tools, with no key or setting given',
  refused: 'refused the connection',
  error: 'failed to list its tools',
  missing: 'no result from the scan',
};

// Why a server wasn't measured. "exited" names the registry entry, so it applies only to servers that
// have one; a survey server with no entry that exits most likely wanted a key.
export function notMeasuredReason(r) {
  if (r.needs?.length && r.reason !== 'setup') return `needs ${r.needs.join(', ')}`;
  if (r.reason === 'exited' && !r.registryName) return REASONS.stopped;
  return REASONS[r.reason] ?? REASONS.error;
}

function pkgLine(r) {
  if (r.url) { try { const u = new URL(r.url); return `remote: ${u.host}${u.pathname === '/' ? '' : u.pathname}`; } catch { return 'remote'; } }
  if (!r.package) return '';
  const v = r.server?.version ?? r.package.version;
  return `${r.package.identifier}${v ? ` ${v}` : ''}${r.package.type === 'pypi' ? ' (PyPI)' : ''}`;
}

function changeCell(c) {
  if (!c) return '<td class="num muted">new</td>';
  if (!c.changed && c.tokens === 0) return '<td class="num muted">same</td>';
  return `<td class="num">${signed(c.tokens)}</td>`;
}

const head = (d) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'">
  <title>MCP server scorecard · MCP Master Tester</title>
  <meta name="description" content="Every month: the tool lists of the most downloaded servers in the official MCP Registry, measured. How much each sends to the model, and how well its tools are labelled. Updated ${esc(day(d.date))}.">
  <link rel="canonical" href="https://simplymanas.github.io/mcp-master-tester/scorecard.html">
  <meta property="og:type" content="article">
  <meta property="og:title" content="MCP server scorecard, ${esc(day(d.date))}">
  <meta property="og:description" content="The tool lists of the most downloaded MCP servers, measured every month.">
  <meta property="og:url" content="https://simplymanas.github.io/mcp-master-tester/scorecard.html">
  <meta property="og:image" content="https://simplymanas.github.io/mcp-master-tester/screenshot-lint.png">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M8 1l7 7-7 7-7-7z%27 fill=%27%234f9cf9%27/%3E%3C/svg%3E">
  <link rel="stylesheet" href="site.css">
</head>
<body>
<header class="site-header">
  <div class="wrap">
    <a class="brand" href="./"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1l7 7-7 7-7-7z"/></svg>MCP Master Tester</a>
    <nav class="site-nav" aria-label="Site">
      <a href="./" class="hide-sm">Home</a>
      <a href="guide.html">Docs</a>
      <a href="survey.html" class="hide-sm">Survey</a>
      <a href="scorecard.html" aria-current="page">Scorecard</a>
      <a href="stats.html" class="hide-sm">Stats</a>
      <a href="https://github.com/simplymanas/mcp-master-tester" target="_blank" rel="noopener" class="hide-sm">GitHub</a>
    </nav>
  </div>
</header>
`;

const foot = `
<footer class="site-footer">
  <div class="wrap">
    <span>MCP Master Tester · MIT licence · by <a href="https://github.com/simplymanas" target="_blank" rel="noopener">@simplymanas</a></span>
    <nav aria-label="Footer">
      <a href="./">Home</a>
      <a href="guide.html">Docs</a>
      <a href="https://github.com/simplymanas/mcp-master-tester" target="_blank" rel="noopener">GitHub</a>
      <a href="https://www.npmjs.com/package/mcp-master-tester" target="_blank" rel="noopener">npm</a>
    </nav>
  </div>
</footer>
</body>
</html>
`;

function changes(d) {
  if (!d.previous) return '  <p>This is the first scorecard. From next month, this section lists what changed.</p>\n';
  const measured = d.servers.filter((r) => r.metrics && r.change);
  const moved = measured.filter((r) => Math.abs(r.change.tokens) >= 200).sort((a, b) => Math.abs(b.change.tokens) - Math.abs(a.change.tokens)).slice(0, 8);
  const changed = measured.filter((r) => r.change.changed);
  const added = measured.reduce((k, r) => k + r.change.added.length, 0);
  const removed = measured.reduce((k, r) => k + r.change.removed.length, 0);
  // The first survey had no ranking, so "new in the top N" means something only after a scorecard.
  const entered = d.previousKind === 'survey' ? [] : d.servers.filter((r) => r.rank && !r.previousRank);
  const what = d.previousKind === 'survey' ? 'the first survey' : 'the scorecard';
  const out = [changed.length
    ? `  <p>Compared with ${what} of ${esc(day(d.previous))}: ${plural(changed.length, 'server')} changed ${changed.length === 1 ? 'its' : 'their'} tool list, ${added || removed ? `adding ${plural(added, 'tool')} and removing ${n(removed)}` : 'all in descriptions or schemas: no tool was added or removed'}.</p>`
    : `  <p>Compared with ${what} of ${esc(day(d.previous))}: no server changed its tool list.</p>`];
  if (changed.length) {
    const pc = partChanges(changed);
    if (pc.known) {
      const list = Object.keys(CHANGE_PARTS).filter((k) => pc.counts[k]).map((k) => `${CHANGE_PARTS[k]} on ${plural(pc.counts[k], 'server')}`);
      out.push(`  <p>What changed: ${list.join(', ')}${pc.annotationsOnly ? `. On ${plural(pc.annotationsOnly, 'server')} only the annotations changed` : ''}.</p>`);
    } else {
      out.push('  <p>From next month, this section also says which part of each list changed: names, descriptions, input or output schemas, or annotations.</p>');
    }
  }
  if (moved.length) {
    out.push('  <ul>');
    for (const r of moved) {
      const c = r.change;
      const detail = [c.added.length ? `${plural(c.added.length, 'tool')} added` : '', c.removed.length ? `${n(c.removed.length)} removed` : ''].filter(Boolean).join(', ');
      out.push(`    <li><strong>${esc(r.name)}:</strong> ${signed(c.tokens)} tokens, now ${n(tok(r.metrics))}${detail ? ` (${detail})` : ''}.</li>`);
    }
    out.push('  </ul>');
  }
  if (entered.length) out.push(`  <p>New in the top ${n(d.topN)} this month: ${entered.map((r) => esc(r.name)).join(', ')}.</p>`);
  return `${out.join('\n')}\n`;
}

// Tokens per tool, for servers with more than one: many small tools and a few heavy ones are different fixes.
const perTool = (m) => (m.tools ? Math.round(tok(m) / m.tools) : 0);
const perToolLine = (m) => (m.tools > 1 ? `<span class="pkg">${n(perTool(m))} per tool</span>` : '');

// How concentrated the size and the missing labels are: the share held by the few largest.
export function concentration(measured) {
  const total = measured.reduce((k, r) => k + tok(r.metrics), 0);
  const bySize = [...measured].sort((a, b) => tok(b.metrics) - tok(a.metrics));
  const top5Share = total ? Math.round((100 * bySize.slice(0, 5).reduce((k, r) => k + tok(r.metrics), 0)) / total) : 0;
  const multi = measured.filter((r) => r.metrics.tools > 1);
  const heaviest = [...multi].sort((a, b) => perTool(b.metrics) - perTool(a.metrics))[0] ?? null;
  const unlabelled = measured.map((r) => ({ r, k: r.metrics.tools - r.metrics.labelled })).filter((x) => x.k > 0).sort((a, b) => b.k - a.k || a.r.name.localeCompare(b.r.name));
  const unlabelledTotal = unlabelled.reduce((k, x) => k + x.k, 0);
  return {
    top5Share, medianPerTool: median(multi.map((r) => perTool(r.metrics))), heaviest,
    unlabelledTotal, unlabelledServers: unlabelled.length, unlabelledTop: unlabelled.slice(0, 5),
    unlabelledTop5Share: unlabelledTotal ? Math.round((100 * unlabelled.slice(0, 5).reduce((k, x) => k + x.k, 0)) / unlabelledTotal) : 0,
    allLabelled: measured.filter((r) => r.metrics.tools && r.metrics.labelled === r.metrics.tools).length,
  };
}

// The tool to trim first, for servers with more than one.
const largestLine = (m) => {
  if (!m.largest || m.tools < 2) return '';
  const part = mainPart(m.largest.parts);
  return `<span class="pkg wrap">largest: ${esc(m.largest.name)} (${n(m.largest.o200k ?? m.largest.tokens)}${part ? `, ${part.share}% ${PART_NAMES[part.key]}` : ''})</span>`;
};

// Who labels their tools: label coverage by who published the server. Only for months that know it.
export const PUBLISHER_KINDS_ORDER = ['domain', 'org', 'personal', 'unknown'];
export const PUBLISHER_LABELS = { domain: 'a verified domain', org: 'a GitHub organization', personal: 'a personal GitHub account', unknown: 'unknown' };
export function publisherSplit(measured) {
  const out = {};
  for (const r of measured) {
    if (!r.publisher) continue;
    const g = out[r.publisher] ??= { servers: 0, tools: 0, labelled: 0 };
    g.servers++; g.tools += r.metrics.tools; g.labelled += r.metrics.labelled;
  }
  return out;
}

// Servers with no tool that deletes, split into those that still change data and those that only read.
export function deleteCounts(measured) {
  const known = measured.filter((r) => r.metrics.deletes !== undefined && r.metrics.tools);
  const none = known.filter((r) => r.metrics.deletes === 0);
  return { known: known.length, none: none.length, writeNoDelete: none.filter((r) => r.metrics.writes > 0).length, readOnly: none.filter((r) => r.metrics.writes === 0).length };
}

export function deleteSentence({ none, writeNoDelete, readOnly }) {
  if (!none) return '';
  if (writeNoDelete && readOnly) return `${n(writeNoDelete)} of them still create or change data, so they left deleting out; the other ${n(readOnly)} only read.`;
  if (writeNoDelete) return `${none === 1 ? 'It still creates' : 'All of them still create'} or change${none === 1 ? 's' : ''} data, so ${none === 1 ? 'it' : 'they'} left deleting out.`;
  return none === 1 ? 'It only reads.' : 'All of them only read.';
}

// Where each server's largest tool spends its tokens: the part that holds the most.
export const PART_NAMES = { description: 'description', inputSchema: 'input schema', outputSchema: 'output schema', rest: 'name, title and annotations' };
export function mainPart(parts) {
  if (!parts) return null;
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  const [key, value] = Object.entries(parts).sort((a, b) => b[1] - a[1])[0];
  return total ? { key, share: Math.round((100 * value) / total) } : null;
}
export function largestPartCounts(measured) {
  const out = {};
  for (const r of measured) {
    if (r.metrics.tools < 2) continue;
    const m = mainPart(r.metrics.largest?.parts);
    if (m) out[m.key] = (out[m.key] ?? 0) + 1;
  }
  return out;
}

// Which parts changed, across the servers whose tool list changed (from February 2027).
const CHANGE_PARTS = { names: 'tool names', descriptions: 'descriptions', inputSchemas: 'input schemas', outputSchemas: 'output schemas', annotations: 'annotations' };
export function partChanges(changed) {
  const known = changed.filter((r) => Array.isArray(r.change.parts));
  const counts = {};
  for (const r of known) for (const k of r.change.parts) counts[k] = (counts[k] ?? 0) + 1;
  return { known: known.length, counts, annotationsOnly: known.filter((r) => r.change.parts.length === 1 && r.change.parts[0] === 'annotations').length };
}

export function renderPage(d) {
  const rows = d.servers;
  const measured = rows.filter((r) => r.metrics);
  const notMeasured = rows.filter((r) => !r.metrics);
  const tools = measured.reduce((k, r) => k + r.metrics.tools, 0);
  const labelled = measured.reduce((k, r) => k + r.metrics.labelled, 0);
  const params = measured.reduce((k, r) => k + r.metrics.params, 0);
  const paramsNo = measured.reduce((k, r) => k + r.metrics.paramsNoDescription, 0);
  const over = measured.filter((r) => tok(r.metrics) > 10000);
  const reg = d.registry;
  const sorted = [...measured].sort((a, b) => tok(b.metrics) - tok(a.metrics) || a.name.localeCompare(b.name));
  const topCount = rows.filter((r) => r.rank).length;
  const specErrors = measured.filter((r) => r.metrics.lint.error);
  const conc = concentration(measured);
  const split = publisherSplit(measured);
  const dc = deleteCounts(measured);
  const lp = largestPartCounts(measured);
  const lpTotal = Object.values(lp).reduce((a, b) => a + b, 0);
  // Enum counts and the second listing started in January 2027; older data has neither.
  const enumKnown = measured.filter((r) => r.metrics.paramsEnum !== undefined);
  const paramsEnum = enumKnown.reduce((k, r) => k + r.metrics.paramsEnum, 0);
  const paramsEnumOf = enumKnown.reduce((k, r) => k + r.metrics.params, 0);
  const relistKnown = measured.filter((r) => r.relisted);
  const unstable = relistKnown.filter((r) => !r.relisted.same);
  // The protocol version each server settled on started in January 2027; older data has none.
  const protocolKnown = measured.filter((r) => r.protocolVersion);
  const modern = protocolKnown.filter((r) => r.protocolVersion >= '2026');
  const olderCount = {};
  for (const r of protocolKnown) if (r.protocolVersion < '2026') olderCount[r.protocolVersion] = (olderCount[r.protocolVersion] ?? 0) + 1;
  const older = Object.entries(olderCount).sort(([a], [b]) => (a < b ? 1 : -1)).map(([v, k]) => `${esc(v)} (${n(k)})`);

  const table = sorted.map((r) => {
    const m = r.metrics;
    return `<tr><td>${esc(r.name)}<span class="pkg">${esc(pkgLine(r))}</span>${r.protocolVersion >= '2026' ? `<span class="pkg">MCP ${esc(r.protocolVersion)}</span>` : ''}</td>`
      + `<td class="num">${r.rank ? `${n(r.rank)}<span class="pkg">${n(r.downloads)}</span>` : '<span class="muted">survey</span>'}</td>`
      + `<td class="num">${n(m.tools)}</td><td class="num">${n(tok(m))}${perToolLine(m)}${tokNoOut(m) !== undefined && tokNoOut(m) < tok(m) ? `<span class="pkg wrap">${n(tokNoOut(m))} without output schemas</span>` : ''}${largestLine(m)}</td>${changeCell(r.change)}`
      + `<td class="num">${n(m.labelled)} of ${n(m.tools)}</td><td class="num">${n(m.paramsNoDescription)} of ${n(m.params)}</td>`
      + `<td class="num">${m.lint.error ? `<strong>${n(m.lint.error)}</strong>` : '0'} / ${n(m.lint.warn)}</td></tr>`;
  }).join('\n');

  const failed = notMeasured.map((r) => `    <li><strong>${esc(r.name)}</strong> <span class="muted">${esc(pkgLine(r))}</span>: ${esc(notMeasuredReason(r))}${r.rank ? ` (rank ${n(r.rank)})` : ''}</li>`).join('\n');

  return `${head(d)}
<main class="wrap article">
  <p class="kicker">Scorecard · ${esc(day(d.date))}</p>
  <h1>MCP server scorecard</h1>
  <p class="lede">Every month I list the tools of the ${n(d.topN)} most downloaded servers in the official MCP Registry, and of the servers from the <a href="survey.html">first survey</a>, and measure what each sends to the model on every request. Only the tool list is read: no tool is called.</p>

  <ul class="stats">
    <li><strong>${n(measured.length)}</strong><span>servers measured, ${plural(tools, 'tool')}</span></li>
    <li><strong>${n(over.length)}</strong><span>over 10,000 tokens</span></li>
    <li><strong>${n(d.summary.medianTokens)}</strong><span>tokens for the median server</span></li>
    <li><strong>${pct(labelled, tools)}%</strong><span>of tools have safety labels</span></li>
  </ul>

  <h2>${d.previousKind === 'survey' ? 'Since the first survey' : 'Since the last scorecard'}</h2>
${changes(d)}
  <h2>What the numbers say</h2>
  <ul>
    <li><strong>Size:</strong> ${plural(over.length, 'server')} send${over.length === 1 ? 's' : ''} over 10,000 tokens with every request${over.length ? `: ${over.sort((a, b) => tok(b.metrics) - tok(a.metrics)).slice(0, 6).map((r) => `${esc(r.name)} (${n(tok(r.metrics))})`).join(', ')}${over.length > 6 ? ' and others' : ''}` : ''}. Lint warns at about the same point, by its own estimate.${measured.length > 5 ? ` The 5 largest servers carry ${conc.top5Share}% of all the tokens measured.` : ''}</li>${conc.heaviest ? `
    <li><strong>Per tool:</strong> the median server spends ${n(conc.medianPerTool)} tokens on each tool. Some servers are large because they have many small tools, others because each tool is heavy: the most per tool is ${esc(conc.heaviest.name)}, at ${n(perTool(conc.heaviest.metrics))} per tool across ${plural(conc.heaviest.metrics.tools, 'tool')}. Fewer tools and shorter tools are different fixes.</li>` : ''}
    <li><strong>Safety labels:</strong> ${n(labelled)} of ${plural(tools, 'tool')} have annotations such as <code>readOnlyHint</code>. ${plural(measured.filter((r) => r.metrics.tools && !r.metrics.labelled).length, 'server')} label none of ${measured.filter((r) => r.metrics.tools && !r.metrics.labelled).length === 1 ? 'its' : 'their'} tools.${conc.unlabelledTotal ? ` The ${plural(conc.unlabelledTotal, 'tool')} without labels are on ${plural(conc.unlabelledServers, 'server')}, and the ${Math.min(5, conc.unlabelledServers) === 1 ? 'one' : n(Math.min(5, conc.unlabelledServers))} with the most account for ${conc.unlabelledTop5Share}% of them${conc.unlabelledTop[0] ? `; ${esc(conc.unlabelledTop[0].r.name)} alone has ${n(conc.unlabelledTop[0].k)}` : ''}. ${n(conc.allLabelled)} of ${n(measured.length)} servers label every tool.` : ''} The labels are the server describing itself: the spec says clients must treat them as untrusted unless they come from trusted servers, so <code>readOnlyHint</code> is a claim to weigh against who published the server, not a reason to skip asking.${Object.keys(split).some((k) => k !== 'unknown') ? ` By who published the server: ${PUBLISHER_KINDS_ORDER.filter((k) => split[k]).map((k) => `${PUBLISHER_LABELS[k]}, ${pct(split[k].labelled, split[k].tools)}% of tools labelled (${plural(split[k].servers, 'server')})`).join('; ')}.` : ''}</li>${dc.known ? `
    <li><strong>No deleting:</strong> ${n(dc.none)} of ${n(dc.known)} servers have no tool that is marked destructive or named for deleting (delete, remove, drop, purge and the like). ${deleteSentence(dc)} This is a count, not a grade: from the tool list alone, a deliberate choice and a server with nothing to delete look the same.</li>` : ''}${lpTotal ? `
    <li><strong>Largest tools:</strong> in each server's largest tool, the part with the most tokens is ${Object.keys(PART_NAMES).filter((k) => lp[k]).sort((a, b) => lp[b] - lp[a]).map((k) => `the ${PART_NAMES[k]} for ${plural(lp[k], 'server')}`).join(', ')}. A big input schema is often generated from an API's full object type, fields the tool can't set included; a big description is often documentation pasted in. The table shows the share under each server.</li>` : ''}
    <li><strong>Parameters:</strong> ${n(paramsNo)} of ${plural(params, 'parameter')} have no description of their own.${enumKnown.length ? ` ${n(paramsEnum)} of ${n(paramsEnumOf)} list their allowed values as an enum, which lets a model choose a valid value instead of guessing one.` : ''}</li>${relistKnown.length ? `
    <li><strong>Stable lists:</strong> ${unstable.length ? `${plural(unstable.length, 'server')} gave a different tool list when asked a second time: ${unstable.map((r) => esc(r.name)).join(', ')}. A client that lists tools once and keeps the result can then work from a list the server no longer gives.` : `every server that was asked twice gave the same tool list both times${relistKnown.length < measured.length ? ` (${n(relistKnown.length)} of ${n(measured.length)}; the rest didn't answer the second request)` : ''}.`}</li>` : ''}
${protocolKnown.length ? `    <li><strong>Protocol:</strong> ${modern.length ? `${n(modern.length)} of ${n(protocolKnown.length)} servers speak 2026-07-28, the stateless revision${modern.length <= 8 ? `: ${modern.map((r) => esc(r.name)).join(', ')}` : ''}.` : `none of the ${n(protocolKnown.length)} servers speaks 2026-07-28, the stateless revision, yet.`}${older.length ? ` The ${modern.length ? 'others' : 'servers'} answered with ${older.join(', ')}.` : ''}</li>\n` : ''}    <li><strong>Spec errors:</strong> ${specErrors.length ? `${plural(specErrors.length, 'server')} ${specErrors.length === 1 ? 'has' : 'have'} at least one lint error, such as an input schema that isn't an object or a duplicate tool name: ${specErrors.map((r) => esc(r.name)).join(', ')}.` : 'no server has a lint error, such as an input schema that isn\'t an object or a duplicate tool name.'}</li>
  </ul>

  <h2>The registry as a whole</h2>
  <p>The official registry lists ${n(reg.servers)} servers (latest versions, not counting ${n(reg.deprecated)} deprecated), ${n(reg.publishedLast30Days)} of them published or updated in the last 30 days. ${n(reg.remoteOnly)} are remote only, ${n(reg.packageOnly)} are packages only and ${n(reg.both)} are both. They come from ${n(reg.publishers)} publishers, and the 10 largest account for ${n(reg.top10PublishersServers)} servers (${pct(reg.top10PublishersServers, reg.servers)}%), which is why the scorecard ranks by downloads instead of measuring the whole list.</p>

  <h2 id="data">All ${n(measured.length)} servers measured</h2>
  <p>Largest first. Rank is by downloads in the last 30 days, shown under it; "survey" marks a server from the first survey that isn't in the top ${n(d.topN)}. Under the tokens is each server's largest tool, the first place to look when trimming. Change is in tokens since the last scorecard.</p>
  <div class="table-wrap">
<table class="data wide">
<thead><tr><th>Server and package</th><th class="num">Rank</th><th class="num">Tools</th><th class="num">Tokens</th><th class="num">Change</th><th class="num">Labelled</th><th class="num">Params with no description</th><th class="num">Lint errors / warnings</th></tr></thead>
<tbody>
${table}
</tbody></table>
  </div>
${notMeasured.length ? `
  <h2 id="not-measured">Not measured this month</h2>
  <p>${plural(notMeasured.length, 'server')} couldn't be listed. Most servers that need a key still list their tools without one; these didn't${notMeasured.some((r) => r.reason === 'exited' && r.registryName) ? '. A server that exits may need a key or setting its registry entry doesn\'t declare, or a different operating system, and some registry entries give a command that doesn\'t start the server' : ''}.</p>
  <ul>
${failed}
  </ul>
` : ''}
  <h2 id="method">Method</h2>
  <ul>
    <li><strong>When:</strong> ${esc(day(d.date))}, by a scheduled GitHub Actions workflow in this project's repository. The results arrive as a pull request, which I review before it's published.</li>
    <li><strong>Who published a server</strong> comes from its registry name: a domain namespace such as <code>com.microsoft</code>, which the registry grants only after the publisher proves it owns the domain, or <code>io.github.&lt;account&gt;</code>, looked up on GitHub as an organization or a personal account. It says who published a server, not whether to trust it.</li>
    <li><strong>Which servers:</strong> the ${n(topCount)} registry servers whose npm or PyPI package had the most downloads in the last 30 days, run over stdio, plus the servers from the first survey. Download counts come from npm's public API (for scoped packages, from npm's search results, which cover the ${n(d.method.npmSearchDepth)} most relevant "mcp" packages) and from the public PyPI download dataset. Downloads count every install of a package, so a large tool that also includes an MCP server, such as a cloud provider's command line, ranks by all its users. Remote-only servers have no download counts, so only the survey's remote servers are included.${(d.method.notes ?? []).map((x) => ` ${esc(x)}`).join('')}</li>
    <li><strong>How:</strong> each package is the version the registry lists, run with <code>npx</code> or <code>uvx</code> and only the arguments and environment defaults its registry entry gives, read the way the registry's schema defines them. A server whose entry doesn't give a working command is listed as not started; its publisher can fix the entry. No key or token is supplied. Each runs inside a container with no access to the repository's credentials, and its output is checked before use.</li>
    <li><strong>Only tool lists were read.</strong> ${protocolKnown.length ? 'Each server was first asked <code>server/discover</code>, the question a 2026-07-28 client starts with (over stdio, in a separate copy of the server that is stopped straight after). A server that answered got <code>tools/list</code> twice, to check the list is stable; the others got the 2025 handshake, <code>initialize</code>, then <code>tools/list</code> twice. Nothing else was sent' : `Each server got <code>initialize</code> and <code>tools/list</code>${relistKnown.length ? ' (twice, to check the list is stable)' : ''}, nothing else`}. The lists were checked with MCP Master Tester ${esc(d.lintVersion)}'s lint.${d.previousLintVersion && d.previousLintVersion !== d.lintVersion ? ` The last scorecard used ${esc(d.previousLintVersion)}; checks added since, such as those for text aimed at the model, can raise a server's warnings without the server changing.` : ''}</li>
    <li><strong>Tokens are counted</strong> with OpenAI's o200k tokenizer (the one GPT-4o and later use), over each tool definition as compact JSON. Claude's tokenizer isn't published, and other models count differently, so compare servers with each other rather than reading a figure as exact for every model. Clients also wrap tool lists in their own format, which adds a little. The counts include output schemas, which not every client passes to the model; where a server declares them, the table also gives the count without them.</li>
    <li><strong>Earlier figures were estimates.</strong> The first survey estimated tokens as characters divided by four, which comes out about 13% higher than o200k across the survey's servers. The data files keep both. Thanks to a reader on LinkedIn whose question led to the real counts. Lint still estimates by default; <code>mcp-master-tester lint --tokenizer o200k</code> counts the way this page does, so a server's own CI budget can match these numbers.</li>
    <li><strong>Clients differ.</strong> These figures are what a client sends when it puts every tool definition in front of the model on every request, which many clients and agent frameworks still do. Clients that load tools on demand, such as those with tool search, send little more than names up front, then the full definition of each tool they load, so they pay far less up front for a large server.</li>
    <li><strong>Settings change the numbers.</strong> Several servers can expose fewer tools through their options. These figures are for the defaults.</li>
    <li><strong>The data:</strong> every month's numbers are in <a href="https://github.com/simplymanas/mcp-master-tester/tree/main/docs/scorecard" target="_blank" rel="noopener">docs/scorecard</a> as JSON.</li>
  </ul>
  <div class="note">
    <p>I make MCP Master Tester, the tool used for these checks. If a number here is wrong, or your server needs a setting to start, please <a href="https://github.com/simplymanas/mcp-master-tester/issues" target="_blank" rel="noopener">open an issue</a>.</p>
  </div>
</main>
${foot}`;
}
