// Tests for the monthly scorecard (scorecard/): choosing servers from the registry, starting them,
// checking what the scan returns, and the page. The end-to-end test runs scan.mjs and build.mjs against
// the fixture servers, with no container and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  activeServers, packageCandidates, commandFor, pickTop, planServers, registryStats, pypiName, packageId,
  checkScanResult, serverMetrics, changeSince, median, shownTokens, hasEnum, alreadyThisMonth, partHashes, githubOwner, publisherKind,
} from '../scorecard/lib.mjs';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { reasonFor, buildScorecard } from '../scorecard/build.mjs';
import { renderPage, REASONS, notMeasuredReason, concentration, deleteSentence } from '../scorecard/page.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OFFICIAL = 'io.modelcontextprotocol.registry/official';
const entry = (name, server = {}, meta = {}) => ({
  server: { name, version: '1.0.0', ...server },
  _meta: { [OFFICIAL]: { status: 'active', isLatest: true, publishedAt: '2026-11-20T00:00:00Z', ...meta } },
});
const npmPkg = (identifier, extra = {}) => ({ registryType: 'npm', identifier, version: '1.2.3', transport: { type: 'stdio' }, ...extra });

test('activeServers keeps the latest active version of each server', () => {
  const list = [entry('a/one'), entry('a/two', {}, { status: 'deprecated' }), entry('a/three', {}, { isLatest: false }), { server: {} }];
  assert.deepEqual(activeServers(list).map((e) => e.server.name), ['a/one']);
});

test('packageCandidates: npm and PyPI stdio packages, each once, PyPI names normalised', () => {
  const c = packageCandidates([
    entry('b/second', { packages: [npmPkg('shared-mcp')] }),
    entry('a/first', { packages: [npmPkg('shared-mcp'), { registryType: 'pypi', identifier: 'My_Server.MCP', version: '2.0', transport: { type: 'stdio' } }] }),
    entry('c/docker', { packages: [{ registryType: 'oci', identifier: 'ghcr.io/x/y', transport: { type: 'stdio' } }] }),
    entry('d/http', { packages: [npmPkg('http-only', { transport: { type: 'streamable-http' } })] }),
  ]);
  assert.deepEqual([...c.keys()], ['npm:shared-mcp', 'pypi:my-server-mcp']);
  assert.equal(c.get('npm:shared-mcp').registryName, 'a/first', 'the first by registry name keeps a shared package');
  assert.equal(pypiName('AWSLabs.aws_documentation'), 'awslabs-aws-documentation');
});

test('commandFor: the pinned package, the publisher\'s arguments and defaults, and no made-up secrets', () => {
  const base = { type: 'npm', identifier: '@acme/mcp', version: '1.2.3' };
  assert.deepEqual(commandFor({ ...base, pkg: npmPkg('@acme/mcp') }), { command: ['npx', '-y', '@acme/mcp@1.2.3'], env: {}, needs: [] });

  const full = commandFor({ ...base, pkg: npmPkg('@acme/mcp', {
    packageArguments: [{ type: 'positional', value: 'serve' }, { type: 'named', name: '--mode', default: 'stdio' }, { type: 'named', name: '--verbose' }],
    environmentVariables: [
      { name: 'ACME_REGION', default: 'eu', isRequired: true },
      { name: 'ACME_KEY', isRequired: true, isSecret: true },
      { name: 'ACME_TOKEN', default: 'abc', isSecret: true },
    ],
  }) });
  assert.deepEqual(full.command, ['npx', '-y', '@acme/mcp@1.2.3', 'serve', '--mode', 'stdio']);
  assert.deepEqual(full.env, { ACME_REGION: 'eu' }, 'a secret is never set, even from a default');
  assert.deepEqual(full.needs, ['ACME_KEY']);

  assert.match(commandFor({ ...base, pkg: npmPkg('@acme/mcp', { packageArguments: [{ type: 'positional', isRequired: true, valueHint: 'directory' }] }) }).problem, /needs directory/);
  assert.match(commandFor({ ...base, pkg: npmPkg('@acme/mcp', { packageArguments: [{ type: 'named', name: '--root', value: '{root_dir}' }] }) }).problem, /needs --root/);

  const py = commandFor({ type: 'pypi', identifier: 'acme-mcp', version: '0.4', pkg: { runtimeHint: 'uvx', runtimeArguments: [{ type: 'named', name: '--from', value: 'acme-mcp==0.4' }, { type: 'positional', value: 'acme' }] } });
  assert.deepEqual(py.command, ['uvx', '--from', 'acme-mcp==0.4', 'acme'], 'runtime arguments that name the package replace the default spec');
  assert.deepEqual(commandFor({ type: 'pypi', identifier: 'acme-mcp', version: null, pkg: {} }).command, ['uvx', 'acme-mcp']);
});

test('pickTop and planServers: most downloaded first, the survey servers kept and merged', () => {
  const candidates = packageCandidates([
    entry('x/low', { title: 'Low', packages: [npmPkg('low-mcp')] }),
    entry('x/high', { title: 'High', packages: [npmPkg('high-mcp')] }),
    entry('x/none', { packages: [npmPkg('none-mcp')] }),
    entry('ms/playwright', { packages: [npmPkg('@playwright/mcp')] }),
  ]);
  const downloads = new Map([['npm:low-mcp', 10], ['npm:high-mcp', 500], ['npm:@playwright/mcp', 9000]]);
  const top = pickTop(candidates, downloads, 2);
  assert.deepEqual(top.map((c) => c.identifier), ['@playwright/mcp', 'high-mcp']);

  const baseline = [
    { id: 'playwright', name: 'Playwright MCP', by: 'Microsoft', package: { type: 'npm', identifier: '@playwright/mcp' }, command: ['npx', '-y', '@playwright/mcp', '--headless'] },
    { id: 'deepwiki', name: 'DeepWiki', by: 'Cognition', url: 'https://mcp.deepwiki.com/mcp' },
  ];
  const plan = planServers(top, baseline);
  assert.deepEqual(plan.map((s) => [s.id, s.source, s.rank]), [['playwright', 'both', 1], ['npm-high-mcp', 'top', 2], ['deepwiki', 'baseline', null]]);
  assert.deepEqual(plan[0].command, ['npx', '-y', '@playwright/mcp', '--headless'], 'a survey server keeps its own command');
  assert.deepEqual(plan[1].command, ['npx', '-y', 'high-mcp@1.2.3']);
  assert.equal(plan[1].name, 'High');
  assert.equal(packageId('pypi', 'Awslabs.AWS_docs'), 'pypi-awslabs-aws-docs');
});

test('registryStats describes the registry from its listing alone', () => {
  const s = registryStats([
    entry('io.github.bulk/a', { remotes: [{ url: 'https://a' }] }),
    entry('io.github.bulk/b', { remotes: [{ url: 'https://b' }], packages: [npmPkg('b')] }),
    entry('com.acme/c', { packages: [npmPkg('c'), { registryType: 'pypi', identifier: 'c' }] }, { publishedAt: '2026-01-01T00:00:00Z' }),
    entry('old/d', {}, { status: 'deprecated' }),
  ], new Date('2026-12-01T00:00:00Z'));
  assert.deepEqual(s, { servers: 3, deprecated: 1, publishedLast30Days: 2, remoteOnly: 1, packageOnly: 1, both: 1,
    packageTypes: { npm: 2, pypi: 1 }, publishers: 2, top10PublishersServers: 3 });
});

test('checkScanResult trusts nothing the scan wrote', () => {
  const tools = [{ name: 'ping', inputSchema: { type: 'object' } }];
  assert.equal(checkScanResult({ id: 'other', ok: true, tools }, 'mine'), null, 'a result for another server');
  assert.equal(checkScanResult({ id: 'mine', ok: true, tools: 'lots' }, 'mine'), null);
  assert.equal(checkScanResult({ id: 'mine', ok: true, tools: [{ name: 'x'.repeat(300) }] }, 'mine'), null);
  assert.equal(checkScanResult({ id: 'mine', ok: true, tools: Array(2001).fill({ name: 'a' }) }, 'mine'), null);
  const ok = checkScanResult({ id: 'mine', ok: true, tools, server: { name: 'n'.repeat(500), version: 7 } }, 'mine');
  assert.equal(ok.server.name.length, 200);
  assert.equal(ok.server.version, null);
  assert.deepEqual(checkScanResult({ id: 'mine', ok: false, error: 'e'.repeat(999) }, 'mine').error.length, 200);
  // The second listing is kept only in exactly the expected shape.
  assert.deepEqual(checkScanResult({ id: 'mine', ok: true, tools, relisted: { same: false, tools: 2 } }, 'mine').relisted, { same: false, tools: 2 });
  for (const bad of [{ same: 'no', tools: 2 }, { same: true, tools: -1 }, { same: true, tools: 1.5 }, { same: true }, 'same', [true]]) {
    assert.equal(checkScanResult({ id: 'mine', ok: true, tools, relisted: bad }, 'mine').relisted, null, JSON.stringify(bad));
  }
  assert.equal(checkScanResult({ id: 'mine', ok: true, tools }, 'mine').relisted, null, 'older scans have none');
  assert.equal(checkScanResult({ id: 'mine', ok: true, tools, protocolVersion: '2026-07-28' }, 'mine').protocolVersion, '2026-07-28');
  for (const bad of ['<b>2026</b>', '2026-07-28x', 20260728, { v: 1 }]) {
    assert.equal(checkScanResult({ id: 'mine', ok: true, tools, protocolVersion: bad }, 'mine').protocolVersion, null, JSON.stringify(bad));
  }
});

test('hasEnum and paramsEnum: parameters that list their allowed values', () => {
  assert.ok(hasEnum({ type: 'string', enum: ['asc', 'desc'] }));
  assert.ok(hasEnum({ type: 'array', items: { type: 'string', enum: ['a', 'b'] } }));
  assert.ok(hasEnum({ oneOf: [{ const: 'a' }, { const: 'b' }] }));
  assert.ok(!hasEnum({ anyOf: [{ const: 'a' }, { type: 'string' }] }), 'a choice with a free-form option is not a fixed list');
  assert.ok(!hasEnum({ type: 'string', enum: [] }));
  assert.ok(!hasEnum({ type: 'string', description: 'One of: asc, desc' }), 'options in the description are not an enum');
  assert.ok(!hasEnum(null));
  const m = serverMetrics([{ name: 'sort', inputSchema: { type: 'object', properties: { order: { type: 'string', enum: ['asc', 'desc'] }, by: { type: 'string' }, tags: { type: 'array', items: { enum: ['x'] } } } } }]);
  assert.deepEqual([m.params, m.paramsEnum], [3, 2]);
});

test('alreadyThisMonth: a late scheduled run finds the month\'s scorecard, published or on a branch', () => {
  assert.equal(alreadyThisMonth('2026-12-02', { files: ['2026-11-21.json', '2026-12-01.json'] }), '2026-12-01.json');
  assert.equal(alreadyThisMonth('2026-12-02', { branches: ['main', 'scorecard/2026-12-01'] }), 'scorecard/2026-12-01');
  assert.equal(alreadyThisMonth('2027-01-01', { files: ['2026-12-01.json'], branches: ['scorecard/2026-12-02'] }), null, 'last month does not count');
  assert.equal(alreadyThisMonth('2027-01-01', { files: ['2027-01-01.json.bak', 'notes-2027-01-01.json'] }), null);
  assert.equal(alreadyThisMonth('not a date', { files: ['2027-01-01.json'] }), null);
  assert.equal(alreadyThisMonth('2027-01-01', { files: ['2027-01-1x.json', '2027-01-01-extra.json'], branches: ['scorecard/2027-01-01x'] }), null);
});

test('serverMetrics: the first survey\'s measures, plus what changed since last time', () => {
  const tools = [
    { name: 'read_doc', description: 'Read one document by its id.', inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Document id' }, raw: { type: 'boolean' } } }, annotations: { readOnlyHint: true } },
    { name: 'delete_doc', description: 'Delete a document for good.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { destructiveHint: true }, outputSchema: { type: 'object' } },
    { name: 'bad', inputSchema: { type: 'string' } },
  ];
  const m = serverMetrics(tools);
  assert.equal(m.tools, 3);
  assert.equal(m.tokens, Math.round(tools.reduce((k, t) => k + JSON.stringify(t).length, 0) / 4));
  assert.equal(m.largest.name, 'read_doc');
  assert.equal(m.tokensWithoutOutputSchemas, Math.round(tools.reduce((k, t) => k + JSON.stringify({ ...t, outputSchema: undefined }).length, 0) / 4));
  assert.ok(m.tokensWithoutOutputSchemas < m.tokens);
  assert.equal(m.o200k, undefined, 'no real count without a counter');
  const counted = serverMetrics(tools, { count: countTokens });
  assert.equal(counted.o200k, countTokens(tools.map((t) => JSON.stringify(t)).join('')));
  assert.ok(counted.o200kWithoutOutputSchemas < counted.o200k);
  assert.equal(shownTokens(counted), counted.o200k, 'the page shows the real count when there is one');
  assert.deepEqual({ ...counted.largest, parts: undefined }, { name: 'read_doc', tokens: m.largest.tokens, o200k: countTokens(JSON.stringify(tools[0])), parts: undefined }, 'the largest tool by real count');
  assert.equal(counted.largest.parts.inputSchema, countTokens(JSON.stringify(tools[0].inputSchema)), 'and where its tokens go');
  assert.equal(m.largest.o200k, undefined);
  assert.equal(shownTokens(m), m.tokens);
  assert.deepEqual([m.labelled, m.readOnly, m.destructive, m.noDescription, m.params, m.paramsNoDescription, m.outputSchemas], [2, 1, 1, 1, 3, 2, 1]);
  assert.equal(m.lint.error, 1, 'the input schema that is not an object');
  assert.deepEqual(m.toolNames, ['bad', 'delete_doc', 'read_doc']);
  assert.equal(serverMetrics([...tools].reverse()).hash, m.hash, 'the same tools in another order are not a change');
  assert.notEqual(serverMetrics([{ ...tools[0], description: 'Read a document.' }, ...tools.slice(1)]).hash, m.hash);

  const after = serverMetrics([tools[0], { name: 'search_docs', description: 'Search documents by text.', inputSchema: { type: 'object' } }]);
  const c = changeSince({ metrics: m }, { metrics: after });
  assert.deepEqual([c.added, c.removed, c.changed], [['search_docs'], ['bad', 'delete_doc'], true]);
  assert.equal(c.tokens, after.tokens - m.tokens);
  assert.equal(changeSince(null, { metrics: after }), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 10]), 3);
});

test('reasonFor turns error text into a fixed reason, so none of it reaches the page', () => {
  assert.equal(reasonFor('no answer within 180 s'), 'timeout');
  assert.equal(reasonFor('FIRECRAWL_API_KEY environment variable is required'), 'key');
  assert.equal(reasonFor('MCP error -32000: Connection closed'), 'exited');
  assert.equal(reasonFor('fetch failed'), 'refused');
  assert.equal(reasonFor('something odd'), 'error');
});

const planFor = (servers) => ({ date: '2026-12-01', topN: 100, registry: registryStats([entry('a/b')]), method: { npmSearchDepth: 5000, notes: [] }, servers });

test('the page escapes what servers and the registry say, and shows no error text', () => {
  const hostile = '<script>alert(1)</script>';
  const plan = planFor([
    { id: 'evil', name: hostile, by: hostile, rank: 1, downloads: 5, source: 'top', package: { type: 'npm', identifier: `x${hostile}`, version: '1' }, command: ['x'], env: {}, needs: [] },
    { id: 'down', name: 'Down', by: 'd', rank: 2, downloads: 4, source: 'top', package: { type: 'npm', identifier: 'down', version: '1' }, command: ['x'], env: {}, needs: ['DOWN_API_KEY', 'bad name!'] },
  ]);
  const scan = mkdtempSync(path.join(os.tmpdir(), 'mcpt-sc-'));
  writeFileSync(path.join(scan, 'evil.json'), JSON.stringify({ id: 'evil', ok: true, server: { name: hostile, version: hostile }, tools: [{ name: hostile, description: hostile, inputSchema: { type: 'object' } }] }));
  writeFileSync(path.join(scan, 'down.json'), JSON.stringify({ id: 'down', ok: false, error: `401 ${hostile} visit evil.example` }));
  const html = renderPage(buildScorecard(plan, scan, null, '9.9.9'));
  rmSync(scan, { recursive: true, force: true });
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /evil\.example/, 'error text never appears');
  assert.match(html, /<strong>Down<\/strong>.*needs DOWN_API_KEY/);
  assert.doesNotMatch(html, /bad name!/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  const loaded = [...html.matchAll(/<(?:script|link|img|iframe)\b(?![^>]*rel="canonical")[^>]*?\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(loaded.includes('site.css'));
  assert.deepEqual(loaded.filter((u) => /^(?:[a-z]+:)?\/\//i.test(u)), [], 'the page loads nothing from other hosts');
  assert.ok(Object.values(REASONS).every((r) => !/[<>]/.test(r)));
});

test('the table names each server\'s largest tool, by the count the page shows', () => {
  const plan = planFor([{ id: 'docs', name: 'Docs', by: 'd', rank: 1, downloads: 5, source: 'top', package: { type: 'npm', identifier: 'docs', version: '1' }, command: ['x'], env: {}, needs: [] },
    { id: 'one', name: 'One', by: 'o', rank: 2, downloads: 4, source: 'top', package: { type: 'npm', identifier: 'one', version: '1' }, command: ['x'], env: {}, needs: [] }]);
  const scan = mkdtempSync(path.join(os.tmpdir(), 'mcpt-sc-'));
  const big = { name: 'search_docs', description: 'Search the documents by text. '.repeat(10), inputSchema: { type: 'object' } };
  writeFileSync(path.join(scan, 'docs.json'), JSON.stringify({ id: 'docs', ok: true, server: { name: 'docs' }, tools: [{ name: 'read_doc', inputSchema: { type: 'object' } }, big] }));
  writeFileSync(path.join(scan, 'one.json'), JSON.stringify({ id: 'one', ok: true, server: { name: 'one' }, tools: [{ name: 'only_tool', inputSchema: { type: 'object' } }] }));
  const html = renderPage(buildScorecard(plan, scan, null, '9.9.9'));
  rmSync(scan, { recursive: true, force: true });
  assert.match(html, new RegExp(`largest: search_docs \\(${countTokens(JSON.stringify(big))}, \\d+% description\\)`));
  assert.doesNotMatch(html, /largest: only_tool/, 'not for a server with one tool');
  assert.match(html, /lint --tokenizer o200k<\/code> counts the way this page does/);
});

test('page: tokens per tool, how concentrated size and missing labels are, enums and stable lists', () => {
  const plan = planFor(['big', 'heavy', 'bare', 'a', 'b', 'c'].map((id, i) => ({ id, name: id.toUpperCase(), by: 't', rank: i + 1, downloads: 10 - i, source: 'top', package: { type: 'npm', identifier: id, version: '1' }, command: ['x'], env: {}, needs: [] })));
  const scan = mkdtempSync(path.join(os.tmpdir(), 'mcpt-sc-'));
  const tool = (name, extra = {}) => ({ name, description: `Does ${name}.`, inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] }, q: { type: 'string' } } }, annotations: { readOnlyHint: true }, ...extra });
  const write = (id, tools, relisted) => writeFileSync(path.join(scan, `${id}.json`), JSON.stringify({ id, ok: true, server: { name: id }, tools, ...(relisted ? { relisted } : {}) }));
  write('big', Array.from({ length: 30 }, (_, i) => tool(`t${i}`)), { same: true, tools: 30 });
  write('heavy', [tool('h1', { description: 'Long. '.repeat(400) }), tool('h2', { description: 'Long. '.repeat(400) })], { same: false, tools: 3 });
  write('bare', [tool('x1', { annotations: undefined }), tool('x2', { annotations: undefined }), tool('x3', { annotations: undefined })], { same: true, tools: 3 });
  for (const id of ['a', 'b', 'c']) write(id, [tool(`${id}1`), tool(`${id}2`)], { same: true, tools: 2 });
  const data = buildScorecard(plan, scan, null, '9.9.9');
  rmSync(scan, { recursive: true, force: true });
  const html = renderPage(data);
  const by = Object.fromEntries(data.servers.map((r) => [r.id, r]));
  assert.deepEqual(by.heavy.relisted, { same: false, tools: 3 }, 'the second listing reaches the data');
  assert.match(html, new RegExp(`${Math.round(shownTokens(by.big.metrics) / 30).toLocaleString('en-US')} per tool`), 'tokens per tool in the table');
  assert.match(html, /The 5 largest servers carry \d+% of all the tokens measured/);
  assert.match(html, /the most per tool is HEAVY, at [\d,]+ per tool across 2 tools/);
  assert.match(html, /The 3 tools without labels are on 1 server, and the one with the most account for 100% of them; BARE alone has 3\. 5 of 6 servers label every tool\./);
  assert.match(html, /\d+ of \d+ list their allowed values as an enum/);
  assert.match(html, /1 server gave a different tool list when asked a second time: HEAVY\./);
  assert.match(html, /<code>tools\/list<\/code> \(twice, to check the list is stable\)/);
  assert.match(html, /Clients that load tools on demand/);
  const c = concentration(data.servers.filter((r) => r.metrics));
  assert.deepEqual([c.unlabelledTotal, c.unlabelledServers, c.allLabelled], [3, 1, 5]);

  // A month measured before enums and the second listing: those lines stay out rather than show zeros.
  const old = { ...data, servers: data.servers.map((r) => { const { paramsEnum, ...metrics } = r.metrics; return { ...r, metrics, relisted: undefined }; }) };
  const oldHtml = renderPage(old);
  assert.doesNotMatch(oldHtml, /as an enum|Stable lists|\(twice/);
  assert.match(oldHtml, /Per tool:/);
});

test('baseline.json: the first survey\'s servers, each with a command or a URL', () => {
  const baseline = JSON.parse(readFileSync(path.join(root, 'scorecard/baseline.json'), 'utf8'));
  assert.equal(new Set(baseline.map((b) => b.id)).size, baseline.length, 'ids are unique');
  for (const b of baseline) {
    assert.ok(b.name && b.by, b.id);
    assert.ok(b.url ? /^https:\/\//.test(b.url) : ['npx', 'uvx'].includes(b.command?.[0]), b.id);
    if (b.command) assert.ok(b.package?.identifier && b.command.includes(b.package.identifier), `${b.id} names its package`);
  }
});

test('the workflow keeps the job that runs servers away from write access and caches', () => {
  const yml = readFileSync(path.join(root, '.github/workflows/scorecard.yml'), 'utf8');
  assert.match(yml, /^permissions: \{\}$/m, 'nothing by default');
  const job = (name) => yml.split(/\n {2}(?=[a-z]+:\n)/).find((j) => j.startsWith(`${name}:`));
  const scan = job('scan');
  assert.match(scan, /permissions:\n\s+contents: read\n/);
  assert.doesNotMatch(scan, /write|cache:|secrets\./);
  assert.match(scan, /persist-credentials: false/);
  assert.match(scan, /docker run/, 'servers run inside the container');
  assert.doesNotMatch(job('publish'), /scan\.mjs|docker/, 'the job that can write never runs a server');
  assert.match(readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'), /^\s+workflow_dispatch:/m, 'CI can be started on the scorecard pull request');
  const reminder = readFileSync(path.join(root, '.github/workflows/scorecard-reminder.yml'), 'utf8');
  assert.match(reminder, /cron: '0 9 28 \* \*'/, 'the reminder comes before the 1st');
  assert.deepEqual([...reminder.matchAll(/^\s+(\w[\w-]*): (?:write|read)$/gm)].map((m) => m[1]), ['issues'], 'it can only open issues');
  // A late scheduled run stops when the month already has a scorecard; manual runs always go ahead.
  const select = job('select');
  assert.match(select, /if: github\.event_name == 'schedule'\n\s+run: \|\n\s+git ls-remote --heads origin 'refs\/heads\/scorecard\/\*'/);
  assert.match(select, /node scorecard\/already\.mjs docs\/scorecard >> "\$GITHUB_OUTPUT"/);
  assert.match(select, /- name: Plan the run\n\s+if: steps\.already\.outputs\.skip != 'true'/);
  assert.match(scan, /if: needs\.select\.outputs\.skip != 'true'/);
  assert.match(job('publish'), /needs: scan/, 'publish is skipped with the scan');
});

test('already.mjs prints skip=true only when this month has a scorecard', async () => {
  const run = (date, branches) => new Promise((resolve) => {
    const p = execFile(process.execPath, ['scorecard/already.mjs', 'docs/scorecard', date], { cwd: root }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, stdout, stderr }));
    p.stdin.end(branches.join('\n'));
  });
  const december = await run('2026-12-02', []);
  assert.equal(december.stdout.trim(), 'skip=true', 'docs/scorecard has 2026-12-01.json');
  assert.match(december.stderr, /2026-12-01\.json/);
  assert.equal((await run('2099-03-01', [])).stdout.trim(), 'skip=false');
  assert.equal((await run('2099-03-02', ['scorecard/2099-03-01'])).stdout.trim(), 'skip=true', 'an open scorecard branch counts');
});

const node = (args, opts = {}) => new Promise((resolve) => {
  execFile(process.execPath, args, { cwd: root, timeout: 120000, ...opts }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
});

test('end to end: scan the fixture servers, then build the data and the page', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcpt-sc-e2e-'));
  try {
    const fixture = (f, ...a) => ['node', path.join(root, 'test/fixtures', f), ...a];
    const plan = planFor([
      { id: 'smoke', name: 'Smoke fixture', by: 'tests', rank: 1, downloads: 100, source: 'top', package: { type: 'npm', identifier: 'smoke', version: '1' }, command: fixture('smoke-server.js'), env: {}, needs: [] },
      { id: 'lint', name: 'Lint fixture', by: 'tests', rank: 2, downloads: 50, source: 'top', package: { type: 'npm', identifier: 'lint', version: '1' }, command: fixture('lint-server.js'), env: {}, needs: [] },
      { id: 'modern', name: 'Modern fixture', by: 'tests', rank: 7, downloads: 1, source: 'top', package: { type: 'npm', identifier: 'modern', version: '1' }, command: fixture('raw-modern-server.js'), env: {}, needs: [] },
      { id: 'shifting', name: 'Shifting fixture', by: 'tests', rank: 6, downloads: 1, source: 'top', package: { type: 'npm', identifier: 'shifting', version: '1' }, command: fixture('shifting-list-server.js'), env: {}, needs: [] },
      { id: 'hangs', name: 'Hangs', by: 'tests', rank: 3, downloads: 10, source: 'top', package: null, command: ['node', '-e', 'setInterval(() => {}, 1000)'], env: {}, needs: [] },
      { id: 'missing', name: 'Missing', by: 'tests', rank: 4, downloads: 5, source: 'top', package: null, command: ['no-such-command-mcpt'], env: {}, needs: [] },
      { id: 'setup', name: 'Needs setup', by: 'tests', rank: 5, downloads: 1, source: 'top', package: null, problem: 'needs directory' },
    ]);
    const planFile = path.join(tmp, 'plan.json');
    writeFileSync(planFile, JSON.stringify(plan));
    const scanDir = path.join(tmp, 'scan');
    const scan = await node(['scorecard/scan.mjs', planFile, scanDir, '--timeout', '8000'], { env: { ...process.env, SCORECARD_WORK: path.join(tmp, 'work') } });
    assert.equal(scan.code, 0, scan.stdout + scan.stderr);
    assert.match(scan.stdout, /listed smoke +4 tools/);
    assert.match(scan.stdout, /failed hangs +no answer within 8 s/);
    assert.ok(!existsSync(path.join(scanDir, 'setup.json')), 'a server that needs setup is not started');

    // Last month's scorecard: the smoke fixture had one tool fewer.
    const docs = path.join(tmp, 'docs');
    mkdirSync(path.join(docs, 'scorecard'), { recursive: true });
    const smokeTools = JSON.parse(readFileSync(path.join(scanDir, 'smoke.json'), 'utf8')).tools;
    writeFileSync(path.join(docs, 'scorecard', '2026-11-01.json'), JSON.stringify({ date: '2026-11-01', servers: [{ id: 'smoke', rank: 1, metrics: serverMetrics(smokeTools.slice(0, 3)) }] }));

    const build = await node(['scorecard/build.mjs', planFile, scanDir, docs]);
    assert.equal(build.code, 0, build.stdout + build.stderr);
    assert.match(build.stdout, /scorecard 2026-12-01: 4 of 7 servers measured/);
    const data = JSON.parse(readFileSync(path.join(docs, 'scorecard', '2026-12-01.json'), 'utf8'));
    assert.equal(data.previous, '2026-11-01');
    const by = Object.fromEntries(data.servers.map((r) => [r.id, r]));
    assert.deepEqual(by.smoke.change.added, ['delete_user']);
    assert.equal(by.smoke.metrics.o200k, countTokens(smokeTools.map((t) => JSON.stringify(t)).join('')), 'build counts with o200k');
    assert.ok(by.lint.metrics.lint.error > 0);
    assert.deepEqual([by.hangs.reason, by.missing.reason, by.setup.reason], ['timeout', 'exited', 'setup']);
    assert.deepEqual(by.smoke.relisted, { same: true, tools: 4 }, 'listed twice, the same both times');
    assert.deepEqual(by.shifting.relisted, { same: false, tools: 2 }, 'a list that changes on the second request is caught');
    assert.equal(by.shifting.metrics.tools, 1, 'the first listing is the one measured');
    // A server that speaks only 2026-07-28 rejects initialize; it's measured after server/discover.
    assert.match(scan.stdout, /listed modern +2 tools/);
    assert.deepEqual([by.modern.protocolVersion, by.modern.relisted], ['2026-07-28', { same: true, tools: 2 }]);
    assert.equal(by.modern.server.name, 'raw-modern-fixture', 'its name comes from server/discover');
    assert.equal(by.smoke.protocolVersion, '2025-11-25', 'an older server gets the 2025 handshake');
    const html = readFileSync(path.join(docs, 'scorecard.html'), 'utf8');
    assert.match(html, /Compared with the scorecard of 1 November 2026: 1 server changed its tool list, adding 1 tool/);
    assert.match(html, /<strong>Hangs<\/strong>.*no answer within 3 minutes/);
    assert.match(html, /<strong>Needs setup<\/strong>.*needs a setting/);
    assert.match(html, /1 server gave a different tool list when asked a second time: Shifting fixture\./);
    assert.match(html, /<strong>Protocol:<\/strong> 1 of 4 servers speak 2026-07-28, the stateless revision: Modern fixture\. The others answered with 2025-11-25 \(3\)\./);
    assert.match(html, /Modern fixture<span class="pkg">modern 1.0.0<\/span><span class="pkg">MCP 2026-07-28<\/span>/);
    assert.match(html, /first asked <code>server\/discover<\/code>/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('page: "didn\'t start with its registry entry" only for servers that have one', () => {
  assert.equal(notMeasuredReason({ reason: 'exited', registryName: 'io.github.x/y' }), REASONS.exited);
  assert.equal(notMeasuredReason({ reason: 'exited', registryName: null }), REASONS.stopped);
  assert.doesNotMatch(REASONS.stopped, /registry/);
  assert.equal(notMeasuredReason({ reason: 'key', needs: [] }), REASONS.key);
  assert.equal(notMeasuredReason({ reason: 'exited', needs: ['STRIPE_API_KEY'] }), 'needs STRIPE_API_KEY');
  assert.equal(notMeasuredReason({ reason: 'setup', needs: ['X'] }), REASONS.setup);
  assert.equal(notMeasuredReason({ reason: 'odd' }), REASONS.error);
});

test('January 2027: servers that leave deleting out, the largest tool by part, publishers, a hash per part', () => {
  const notes = [
    { name: 'create_note', description: 'Make a note.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'archive_note', inputSchema: { type: 'object' }, annotations: { destructiveHint: false } },
    { name: 'get_note', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  ];
  const m = serverMetrics(notes);
  assert.deepEqual([m.deletes, m.writes], [0, 1], 'archive is not a delete; create is a write');
  const withDelete = serverMetrics([...notes, { name: 'remove_note', inputSchema: { type: 'object' } }, { name: 'wipe', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } }]);
  assert.equal(withDelete.deletes, 2, 'named for deleting, or marked destructive');

  // One hash per part: a description edit changes only the descriptions hash.
  assert.deepEqual(Object.keys(m.hashes), ['names', 'descriptions', 'inputSchemas', 'outputSchemas', 'annotations']);
  assert.deepEqual(partHashes([...notes].reverse()), m.hashes, 'order does not count');
  const edited = serverMetrics([{ ...notes[0], description: 'Make a new note.' }, ...notes.slice(1)]);
  assert.deepEqual(changeSince({ metrics: m }, { metrics: edited }).parts, ['descriptions']);
  const relabelled = serverMetrics([notes[0], notes[1], { ...notes[2], annotations: { readOnlyHint: true, idempotentHint: true } }]);
  assert.deepEqual(changeSince({ metrics: m }, { metrics: relabelled }).parts, ['annotations']);
  const { hashes, ...december } = m;
  assert.equal(changeSince({ metrics: december }, { metrics: edited }).parts, null, 'a month with only the whole hash cannot name the part');

  // Who published: a domain namespace, a GitHub organization or personal account, or unknown.
  const types = new Map([['microsoft', 'Organization'], ['alice', 'User']]);
  assert.equal(githubOwner('io.github.Microsoft/playwright-mcp'), 'Microsoft');
  assert.equal(githubOwner('com.microsoft/azure'), null);
  assert.deepEqual(['io.github.microsoft/x', 'io.github.alice/x', 'io.github.ghost/x', 'com.supabase/mcp', null, 'odd'].map((r) => publisherKind(r, types)),
    ['org', 'personal', 'unknown', 'domain', 'unknown', 'unknown']);

  assert.equal(deleteSentence({ none: 3, writeNoDelete: 2, readOnly: 1 }), '2 of them still create or change data, so they left deleting out; the other 1 only read.');
  assert.equal(deleteSentence({ none: 2, writeNoDelete: 0, readOnly: 2 }), 'All of them only read.');
  assert.equal(deleteSentence({ none: 1, writeNoDelete: 1, readOnly: 0 }), 'It still creates or changes data, so it left deleting out.');

  // The page, first in January (December has no part hashes), then in February.
  const row = (id, name, publisher, rank) => ({ id, name, by: id, rank, downloads: 10 - rank, source: 'top', registryName: `x/${id}`, publisher,
    package: { type: 'npm', identifier: id, version: '1' }, command: ['x'], env: {}, needs: [] });
  const plan = { ...planFor([row('notes', 'Notes', 'personal', 1), row('big', 'Big', 'domain', 2)]), date: '2027-01-01' };
  const bigTool = { name: 'move_item', description: 'Move an item.', inputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field_${i}`, { type: 'string', description: 'A field of the item.' }])) } };
  const bigTools = [bigTool, { name: 'delete_item', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } }];
  const scan = mkdtempSync(path.join(os.tmpdir(), 'mcpt-sc-'));
  writeFileSync(path.join(scan, 'notes.json'), JSON.stringify({ id: 'notes', ok: true, server: { name: 'notes' }, tools: notes }));
  writeFileSync(path.join(scan, 'big.json'), JSON.stringify({ id: 'big', ok: true, server: { name: 'big' }, tools: bigTools }));
  const prev = { date: '2026-12-01', lintVersion: '1.12.0', servers: [
    { id: 'notes', rank: 1, metrics: december }, { id: 'big', rank: 2, metrics: { ...serverMetrics(bigTools), hashes: undefined, hash: 'old' } }] };
  const jan = buildScorecard(plan, scan, prev, '1.15.0');
  assert.equal(jan.servers.find((r) => r.id === 'notes').publisher, 'personal');
  let html = renderPage(jan);
  assert.match(html, /must treat them as untrusted unless they come from trusted servers/);
  assert.match(html, /By who published the server: a verified domain, 50% of tools labelled \(1 server\); a personal GitHub account, 67% of tools labelled \(1 server\)\./);
  assert.match(html, /<strong>No deleting:<\/strong> 1 of 2 servers have no tool .*It still creates or changes data, so it left deleting out\./);
  assert.match(html, /largest: move_item \(\d+, \d+% input schema\)/);
  assert.match(html, /the part with the most tokens is the input schema for 2 servers\./);
  assert.match(html, /From next month, this section also says which part of each list changed/);
  assert.match(html, /The last scorecard used 1\.12\.0; checks added since/);

  const feb = buildScorecard({ ...plan, date: '2027-02-01' }, scan, { ...jan, servers: jan.servers.map((r) => (r.id === 'notes' ? { ...r, metrics: serverMetrics(notes.map((t) => (t.name === 'get_note' ? { ...t, annotations: {} } : t))) } : r)) }, '1.15.0');
  rmSync(scan, { recursive: true, force: true });
  html = renderPage(feb);
  assert.match(html, /What changed: annotations on 1 server\. On 1 server only the annotations changed\./);
  assert.doesNotMatch(html, /The last scorecard used/, 'same lint version, no note');
});
