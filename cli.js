#!/usr/bin/env node
// MCP Master Tester — command line entry point.
//   mcp-master-tester                 start the web UI (server.js)
//   mcp-master-tester lint [...]      check a server's tool definitions
//   mcp-master-tester smoke [...]     call each read-only tool once and check the answers
//   mcp-master-tester snapshot [...]  save the tool list to a lockfile
//   mcp-master-tester diff [...]      compare the tool list with the lockfile, flag breaking changes
//   mcp-master-tester eval [...]      check that a model picks the right tool for each test request
//   mcp-master-tester registry [...]  check a server.json and the command it gives clients
//   mcp-master-tester spec [...]      check the server against the rules of MCP protocol version 2026-07-28
//   mcp-master-tester record [...]    sit between a client and a stdio server and save the session to a file
//   mcp-master-tester stats <file>    how a recorded session used the tools
// lint, smoke, diff, eval and registry exit non-zero on findings, for CI.
// Author: @simplymanas

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport, SSEClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { versionNegotiation, protocolOptions, PROTOCOL_HELP } from './public/protocol.js';
import { checkSpec, requestMeta, PROBES, SPEC_VERSION } from './public/spec.js';
import { readRecording, summarize, CONTEXT_WINDOW } from './public/stats.js';
import { record } from './record.js';
import { lintTools, toolListSize, sizeLines } from './public/lint.js';
import { fixPrompt, recheckCommand } from './public/prompt.js';
import { planSmoke, runSmoke, countSmoke, smokeFailed, untestedTools, NOT_READ_ONLY } from './public/smoke.js';
import { snapshotTools, lockfileText, parseLockfile, diffTools, diffSize, DEFAULT_LOCKFILE, DIFF_LEVELS } from './public/diff.js';
import { checkServerJson, shellLine, REGISTRY_API } from './public/registry.js';
import { parseCases, unknownTools, toApiTools, judgeCase, countEval, countUnknownArgs, passRate, mixUps, caseLabel, shortText, DEFAULT_CASES, DEFAULT_MODEL, EVAL_SYSTEM,
  parseModel, toOpenAITools, fromOpenAI, lockfileTools, differences } from './public/evals.js';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const SEVERITIES = ['error', 'warn', 'info'];

const HELP = `MCP Master Tester ${VERSION}

Usage:
  mcp-master-tester                               Start the web UI (http://127.0.0.1:6280, or set PORT)
  mcp-master-tester lint     [options] <server>   Check the server's tool definitions
  mcp-master-tester smoke    [options] <server>   Call each read-only tool once and check the answers
  mcp-master-tester snapshot [options] <server>   Save the tool list to a lockfile, to commit
  mcp-master-tester diff     [options] <server>   Compare the tool list with the lockfile
  mcp-master-tester eval     [options] <server>   Check that a model picks the right tool for each request
  mcp-master-tester registry [options] [file]     Check a server.json (default ./server.json) for the
                                                  MCP Registry, and the command it gives clients
  mcp-master-tester spec     [options] <server>   Check the server against the rules of MCP protocol
                                                  version 2026-07-28 (calls no tools)
  mcp-master-tester record   [--out <file>] -- <command> [args...]
                                                  Put this in front of a stdio server in a client's
                                                  config: it passes everything through and saves the
                                                  session to a file, for stats
  mcp-master-tester stats    [options] <file>     How a recorded session used the tools

<server> is one of:
  -- <command> [args...]   A stdio server, for example: -- node dist/index.js
  --url <url>              A Streamable HTTP server (add --sse for the legacy SSE transport)

Options for every command:
  --format <format>     text (default), json, or github (GitHub Actions annotations).
                        lint also has prompt: the findings as instructions for a coding agent
  --env KEY=VALUE       Environment variable for a stdio server (repeatable)
  --cwd <dir>           Working directory for a stdio server
  --header "Name: value"  HTTP header (repeatable), e.g. --header "Authorization: Bearer $TOKEN"
  --timeout <ms>        Give up on connecting, listing tools, or one tool call after this long
                        (default 30000)
  --protocol <version>  ${PROTOCOL_HELP}

lint options:
  --fail-on <level>     Exit 1 when there are findings at this level or worse:
                        error (default), warn, info, or never
  --show-info           Also list info findings in text output (they are counted either way)
  --max-tokens <n>      Token budget for the whole tool list: going over it is an error, so CI
                        fails when the list grows past it. Replaces the warning at ~10,000.
  --max-tool-tokens <n> Token budget for any one tool definition
  --tokenizer <name>    How to count tokens for the size and the budgets: estimate (default,
                        characters of compact JSON / 4) or o200k (OpenAI's tokenizer, exact;
                        needs the gpt-tokenizer package, see the README)
  --time-sensitive <tool>  A tool whose results go stale, such as prices, stock or statuses
                        (repeatable, or comma-separated). Its outputSchema must declare a required,
                        non-null source timestamp, so a stale result can't look current.

smoke options:
  --all                 Also run tools that aren't clearly read-only. They may change data.
  --tool <name>         Run only this tool (repeatable), whether or not it is read-only.
                        The safest way to choose: it doesn't rely on the server's own labels.
  --skip <name>         Don't run this tool (repeatable)
  --args <file>         JSON file with the arguments to send: { "tool_name": { "param": "value" } }
                        or an array of argument objects per tool.
                        Tools not in the file get arguments built from their schema.
  --max-result-tokens <n>  Fail when a tool result exceeds this many tokens (default: warn above ~10,000)
  --tokenizer <name>    Count result tokens with estimate (default) or o200k, as for lint
  --print-args          Print the arguments that would be sent, as JSON you can save, edit and
                        pass back with --args. Runs nothing.
  --fail-on <level>     Exit 1 on: fail (default), warn, skip, or never. Each level includes
                        the ones before it; skip also fails when a tool went untested and
                        you didn't leave it out yourself with --skip or --tool.

snapshot options:
  --out <file>          Where to write the lockfile (default ${DEFAULT_LOCKFILE})

diff options:
  --lock <file>         The lockfile to compare with (default ${DEFAULT_LOCKFILE})
  --tokenizer <name>    How to count the change in tokens: estimate (default) or o200k, as in lint
  --fail-on <level>     Exit 1 on: breaking (default), warn, info, or never. breaking: a change
                        that can fail existing callers or clients. warn: a changed description,
                        annotation or default, or a change it can't classify. info: additions.

eval options (calls the model's API with your key; nothing is called on the server):
  --cases <file>        Test requests and the tool each should lead to (default ${DEFAULT_CASES}):
                        [{ "prompt": "Weather in Paris?", "expect": "get_weather", "args": { "city": "Paris" } }]
                        "expect" can be a list of acceptable tools, or null when no tool fits.
  --model <id>          Model to test with (default: "model" in the cases file, else ${DEFAULT_MODEL}).
                        Prefix OpenAI models with "openai:". Repeat it (or comma-separate) to compare
                        models: each case runs on each, and the report lists the cases they disagree on.
  --with <lockfile>     Add another server's tools (a lockfile from snapshot) as distractors, as when
                        an agent has several servers. Cases run with and without them. Repeatable.
  --effort <level>      Effort for Claude models: low, medium, high, xhigh or max (default: the model's own)
  --pass-rate <percent> Pass when at least this share of cases pass (default 100). Models vary a
                        little from run to run, so a large suite may want 90.
  --fail-on <level>     fail (default): exit 1 below --pass-rate. never: report only.
  Needs ANTHROPIC_API_KEY and the Anthropic SDK, which is installed only for eval:
    npx -p mcp-master-tester -p @anthropic-ai/sdk mcp-master-tester eval -- node dist/index.js
  OpenAI models need OPENAI_API_KEY and the openai package (OPENAI_BASE_URL for a compatible API):
    npx -p mcp-master-tester -p openai mcp-master-tester eval --model openai:<model> -- node dist/index.js

spec options (sends no tools/call; a few requests are wrong on purpose, to see that the server rejects them):
  --fail-on <level>     Exit 1 on: error (default, a MUST the server breaks), warn (a SHOULD), info,
                        or never
  --show-info           Also list info findings in text output

record (stdio only; nothing else changes for the client or the server):
  --out <file>          Where to save the session (default: a new file in
                        ~/.mcp-master-tester/recordings)
  In a client's config, put "npx -y mcp-master-tester record --" in front of the server's command.
  The file holds what the client and server exchanged, real data included. It is readable by you
  only and never sent anywhere; delete it when you're done.

stats options:
  --format <format>     text (default) or json
  Open the same file in the web UI's Stats tab for the same view.

registry options (no server needed; reads server.json, or the published entry with --name):
  --name <name>         Check the entry published in the official MCP Registry, such as
                        io.github.you/your-server, instead of a local file
  --start               Also start each npm or PyPI package, and connect to each remote, the way the
                        entry says, and list the tools. This runs the package: only for your own
                        servers, or ones you trust. Pass keys it needs with --env or --header.
  --fail-on <level>     Exit 1 on: error (default), warn, info, or never
  --show-info           Also list info findings in text output
  --timeout <ms>        For --start: give up on one server after this long (default 120000, since
                        the first run downloads the package)

Exit codes: 0 passed, 1 findings or failures at or above --fail-on, 2 usage or connection error.

Examples:
  npx mcp-master-tester lint -- npx -y @modelcontextprotocol/server-everything
  npx mcp-master-tester lint --fail-on warn -- node dist/index.js
  npx mcp-master-tester lint --url https://example.com/mcp --header "Authorization: Bearer $TOKEN"
  npx mcp-master-tester smoke -- node dist/index.js
  npx mcp-master-tester smoke --print-args -- node dist/index.js > smoke.json
  npx mcp-master-tester smoke --args smoke.json -- node dist/index.js
  npx mcp-master-tester snapshot -- node dist/index.js
  npx mcp-master-tester diff -- node dist/index.js
  npx -p mcp-master-tester -p @anthropic-ai/sdk mcp-master-tester eval -- node dist/index.js
  npx mcp-master-tester registry server.json --start
  npx mcp-master-tester registry --name io.github.you/your-server
  npx mcp-master-tester spec --url http://localhost:3000/mcp
  npx -y mcp-master-tester record -- node dist/index.js      (as the command in a client's config)
  npx mcp-master-tester stats ~/.mcp-master-tester/recordings/2026-12-05-140212-node-index.jsonl
`;

class UsageError extends Error {}
// Stops a command with exit code 2 and this message, for problems that aren't about the arguments.
class FatalError extends Error {}

// ---------- arguments ----------

const COMMON_OPTIONS = {
  format: { type: 'string', default: 'text' },
  env: { type: 'string', multiple: true, default: [] },
  cwd: { type: 'string' },
  url: { type: 'string' },
  sse: { type: 'boolean', default: false },
  header: { type: 'string', multiple: true, default: [] },
  timeout: { type: 'string', default: '30000' },
  protocol: { type: 'string', default: 'auto' },
  help: { type: 'boolean', short: 'h', default: false },
};

// Parses what lint and smoke share: where the server is, the output format and the --fail-on level.
function parseCommandArgs(argv, { options, failLevels, formats = ['text', 'json', 'github'] }) {
  const dash = argv.indexOf('--');
  const own = dash === -1 ? argv : argv.slice(0, dash);
  const command = dash === -1 ? [] : argv.slice(dash + 1);
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: own,
      allowPositionals: true,
      options: { ...COMMON_OPTIONS, 'fail-on': { type: 'string', default: failLevels[0] }, ...options },
    }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError(`Unexpected argument "${positionals[0]}". Put the server command after "--".`);
  if (!failLevels.includes(values['fail-on'])) throw new UsageError(`--fail-on must be ${failLevels.slice(0, -1).join(', ')} or ${failLevels.at(-1)} (got "${values['fail-on']}")`);
  if (!formats.includes(values.format)) throw new UsageError(`--format must be ${formats.slice(0, -1).join(', ')} or ${formats.at(-1)} (got "${values.format}")`);
  const timeout = Number(values.timeout);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new UsageError(`--timeout must be a positive number of milliseconds (got "${values.timeout}")`);
  if (values.url && command.length) throw new UsageError('Give either --url or a command after "--", not both.');
  if (!values.url && !command.length) throw new UsageError('No server given: put its command after "--", or use --url.');
  if (values.sse && !values.url) throw new UsageError('--sse needs --url.');
  try { versionNegotiation(values.protocol); } catch (err) { throw new UsageError(err.message); }

  const kv = (list, sep, flag) => Object.fromEntries(list.map((item) => {
    const i = item.indexOf(sep);
    if (i <= 0) throw new UsageError(`${flag} expects ${flag === '--env' ? 'KEY=VALUE' : '"Name: value"'} (got "${item}")`);
    return [item.slice(0, i).trim(), item.slice(i + 1).trim()];
  }));
  const config = values.url
    ? { transport: values.sse ? 'sse' : 'http', url: values.url, headers: kv(values.header, ':', '--header') }
    : { transport: 'stdio', command: command[0], args: command.slice(1), env: kv(values.env, '=', '--env'), cwd: values.cwd };
  config.protocol = values.protocol;
  return { values, config, failOn: values['fail-on'], format: values.format, timeout };
}

const transportLabel = (config) => (config.transport === 'stdio' ? 'stdio' : config.transport === 'sse' ? 'SSE' : 'Streamable HTTP');

// ---------- connection ----------

function buildTransport(config, stderrTail) {
  if (config.transport === 'stdio') {
    const t = new StdioClientTransport({ command: config.command, args: config.args, env: config.env, cwd: config.cwd, stderr: 'pipe' });
    t.stderr?.on('data', (chunk) => { stderrTail.push(chunk.toString()); if (stderrTail.length > 50) stderrTail.shift(); });
    return t;
  }
  let url;
  try { url = new URL(config.url); } catch { throw new UsageError(`Not a valid URL: ${config.url}`); }
  const requestInit = { headers: config.headers };
  return config.transport === 'sse' ? new SSEClientTransport(url, { requestInit }) : new StreamableHTTPClientTransport(url, { requestInit });
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Connects, lists every tool, hands the open connection to `use`, and always closes it afterwards.
async function withServer(config, timeout, use) {
  const stderrTail = [];
  const client = new Client({ name: 'mcp-master-tester', version: VERSION }, {
    capabilities: {},
    ...protocolOptions(config.protocol, timeout),
    // Test what the server sends now: never a list cached from a 2026-07-28 server's ttlMs.
    defaultCacheTtlMs: 0,
  });
  try {
    const transport = buildTransport(config, stderrTail);
    await withTimeout(client.connect(transport), timeout, 'Connecting');
    // Without a cursor, listTools fetches every page and returns them together.
    const { tools = [] } = await withTimeout(client.listTools(undefined, { cacheMode: 'bypass' }), timeout, 'tools/list');
    const server = { ...client.getServerVersion(), protocolVersion: client.getNegotiatedProtocolVersion() ?? null };
    return await use({ client, tools, server, hasTools: !!client.getServerCapabilities()?.tools });
  } catch (err) {
    throw Object.assign(err, { stderr: stderrTail.join('').trim() });
  } finally {
    await client.close().catch(() => {});
  }
}

// Runs a command's work and turns the two expected failures into exit code 2 with a clear message.
async function runCommand(name, argv, spec, work) {
  let opts;
  try {
    opts = parseCommandArgs(argv, spec);
    if (opts.help) { console.log(HELP); return 0; }
    return await work(opts);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`mcp-master-tester ${name}: ${err.message}\nRun "mcp-master-tester ${name} --help" for usage.`);
      return 2;
    }
    if (err instanceof FatalError) { console.error(`mcp-master-tester ${name}: ${err.message}`); return 2; }
    const cause = err.cause?.code ?? err.cause?.message; // e.g. "fetch failed" → ECONNREFUSED
    const pinned = opts?.config?.protocol && opts.config.protocol !== 'auto' ? opts.config.protocol : null;
    if (pinned && /version negotiation|protocol version/i.test(err.message)) {
      console.error(`mcp-master-tester ${name}: the server doesn't support protocol version ${pinned}, which --protocol asks for. Leave --protocol out to connect with the newest version both sides support. (${err.message})`);
      return 2;
    }
    console.error(`mcp-master-tester ${name}: could not list the server's tools: ${err.message}${cause ? ` (${cause})` : ''}`);
    if (err.stderr) console.error(`\nServer stderr (last lines):\n${err.stderr.split('\n').slice(-20).join('\n')}`);
    return 2;
  }
}

// ---------- output ----------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

// Much of what is printed comes from the server: tool names, its messages, its stderr. Keep the colour
// codes paint() adds and drop every other control character, so a server can't clear the screen,
// rewrite a line (\r), set the window title or hide text in your terminal or CI log. JSON output has
// none to drop: JSON.stringify escapes them. record passes the protocol through on stdout directly.
const OUR_COLOURS = /^\x1b\[(?:0|1|2|31|32|33|31;1|32;1)m$/;
const printable = (s) => s.replace(/\x1b\[[0-9;]{0,8}m|[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, (m) => (OUR_COLOURS.test(m) ? m : ''));
for (const method of ['log', 'error']) {
  const write = console[method].bind(console);
  console[method] = (...args) => write(...args.map((a) => (typeof a === 'string' ? printable(a) : a)));
}
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const header = (what, server, tools, config) =>
  `${paint('1', `mcp-master-tester ${what}`)} · ${server.name ?? 'server'}${server.version ? ` v${server.version}` : ''} · ${plural(tools, 'tool')} · ${transportLabel(config)}${server.protocolVersion ? ` · protocol ${server.protocolVersion}` : ''}\n`;
const serverJson = (server) => ({ name: server.name ?? null, version: server.version ?? null, protocolVersion: server.protocolVersion ?? null });

// GitHub Actions workflow commands: findings show up as annotations on the run.
const ghEscape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghAnnotation = (kind, title, msg) => `::${kind} title=${ghEscape(title).replace(/:/g, '%3A').replace(/,/g, '%2C')}::${ghEscape(msg)}`;

// ---------- lint ----------

const LINT_LABEL = { error: paint('31;1', 'error'), warn: paint('33', 'warn '), info: paint('2', 'info ') };
const lintSummary = (counts) => `${plural(counts.error, 'error')}, ${plural(counts.warn, 'warning')}, ${counts.info} info`;

const TOKENIZERS = ['estimate', 'o200k'];
const tokenizerInstall = (command) => '--tokenizer o200k needs the gpt-tokenizer package, which is not installed with MCP Master Tester. Run it with\n'
  + `  npx -p mcp-master-tester -p gpt-tokenizer mcp-master-tester ${command} --tokenizer o200k ...\n`
  + 'or add it to your project: npm install --save-dev gpt-tokenizer';

// gpt-tokenizer is an optional peer dependency, like the Anthropic SDK for eval: only --tokenizer o200k
// needs it. Its o200k counts match OpenAI's tiktoken; the scorecard counts with the same encoding.
async function loadO200k(command) {
  try {
    const { countTokens } = await import('gpt-tokenizer/encoding/o200k_base');
    return { name: 'o200k', count: countTokens };
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND' && /gpt-tokenizer/.test(err.message)) throw new FatalError(tokenizerInstall(command));
    throw err;
  }
}

// --tokenizer for lint, smoke and diff: undefined means the estimate.
async function tokenizerFor(command, name) {
  if (!TOKENIZERS.includes(name)) throw new UsageError(`--tokenizer must be one of ${TOKENIZERS.join(', ')} (got "${name}")`);
  return name === 'o200k' ? loadO200k(command) : undefined;
}

function tokenBudgets(values, flags) {
  const budget = {};
  for (const [flag, key] of flags) {
    if (values[flag] === undefined) continue;
    const n = Number(values[flag]);
    if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--${flag} must be a whole number of tokens above 0 (got "${values[flag]}")`);
    budget[key] = n;
  }
  return budget;
}

const runLint = (argv) => runCommand('lint', argv, {
  failLevels: ['error', 'warn', 'info', 'never'],
  formats: ['text', 'json', 'github', 'prompt'],
  options: {
    'show-info': { type: 'boolean', default: false },
    'max-tokens': { type: 'string' },
    'max-tool-tokens': { type: 'string' },
    tokenizer: { type: 'string', default: 'estimate' },
    'time-sensitive': { type: 'string', multiple: true, default: [] },
  },
}, async ({ values, config, failOn, format, timeout }) => {
  const budget = tokenBudgets(values, [['max-tokens', 'maxTokens'], ['max-tool-tokens', 'maxToolTokens']]);
  const tokenizer = await tokenizerFor('lint', values.tokenizer);
  const { tools, server, hasTools } = await withServer(config, timeout, (s) => s);
  const timeSensitive = [...new Set(values['time-sensitive'].flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean))];
  const findings = lintTools(tools, {}, { ...budget, tokenizer, timeSensitive });
  const size = toolListSize(tools, tokenizer);
  const lines = sizeLines(size);
  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.sev]++;
  const worst = failOn === 'never' ? -1 : SEVERITIES.indexOf(failOn);
  const failed = findings.some((f) => SEVERITIES.indexOf(f.sev) <= worst);

  if (format === 'json') {
    console.log(JSON.stringify({ server: serverJson(server), transport: config.transport, tools: tools.length, counts, failOn, passed: !failed,
      size, ...(Object.keys(budget).length ? { budget } : {}), ...(timeSensitive.length ? { timeSensitive } : {}), findings }, null, 2));
  } else if (format === 'prompt') {
    // The options that change the findings go into the command that checks again; --fail-on doesn't.
    const flags = [];
    if (values['show-info']) flags.push('--show-info');
    for (const flag of ['max-tokens', 'max-tool-tokens']) if (values[flag] !== undefined) flags.push(`--${flag}`, values[flag]);
    if (values.tokenizer !== 'estimate') flags.push('--tokenizer', values.tokenizer);
    if (timeSensitive.length) flags.push('--time-sensitive', timeSensitive.join(','));
    if (config.protocol !== 'auto') flags.push('--protocol', config.protocol);
    const secrets = Object.keys(config.headers ?? {}).length + Object.keys(config.env ?? {}).length > 0;
    process.stdout.write(fixPrompt(findings, { tools, serverInfo: server, showInfo: values['show-info'], recheck: recheckCommand(config, flags), headersLeftOut: secrets }));
  } else if (format === 'github') {
    const kind = { error: 'error', warn: 'warning', info: 'notice' };
    for (const f of findings) console.log(ghAnnotation(kind[f.sev], `MCP lint: ${f.target}`, f.msg));
    console.log(`MCP lint: ${lines.size}.${lines.params ? ` ${lines.params}.` : ''}`);
    console.log(`MCP lint: ${lintSummary(counts)}. Failing on: ${failOn}.`);
  } else {
    console.log(header('lint', server, tools.length, config));
    const showInfo = values['show-info'];
    const shown = findings.filter((f) => showInfo || f.sev !== 'info');
    const width = Math.min(40, Math.max(0, ...shown.map((f) => f.target.length)));
    for (const f of shown) console.log(`  ${LINT_LABEL[f.sev]}  ${f.target.padEnd(width)}  ${f.msg}`);
    if (shown.length) console.log('');
    if (tools.length) {
      const budgetNote = budget.maxTokens ? `, budget ${budget.maxTokens.toLocaleString('en-US')}` : '';
      console.log(`${lines.size.replace(/ tokens \(/, ` tokens${budgetNote} (`)}`);
      for (const key of ['largest', 'params']) if (lines[key]) console.log(lines[key]);
      console.log('');
    }
    const hidden = counts.info && !showInfo ? ' (add --show-info to list the info findings)' : '';
    console.log(`${failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed')}: ${lintSummary(counts)}${hidden}. Failing on: ${failOn}.`);
    if (!hasTools) console.log('Note: the server does not declare the "tools" capability.');
  }
  return failed ? 1 : 0;
});

// ---------- smoke ----------

const SMOKE_LABEL = { pass: paint('32', 'pass'), warn: paint('33', 'warn'), fail: paint('31;1', 'fail'), skip: paint('2', 'skip') };
const smokeSummary = (c) => `${c.fail} failed, ${plural(c.warn, 'warning')}, ${c.pass} passed, ${c.skip} skipped`;

// Up to eight names, then a count, so a server with many tools doesn't flood the log.
const someNames = (names, max = 8) => (names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', '));

// --args file: { "tool_name": { ...arguments } } or an array of argument objects per tool
function readArgsFile(file) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch (err) { throw new UsageError(`--args: could not read ${file}: ${err.message}`); }
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(parsed)) throw new UsageError(`--args: ${file} must hold a JSON object like { "tool_name": { "param": "value" } }`);
  for (const [tool, entry] of Object.entries(parsed)) {
    if (isObject(entry)) continue;
    if (!Array.isArray(entry)) throw new UsageError(`--args: the arguments for "${tool}" in ${file} must be a JSON object or an array of objects`);
    if (entry.length === 0) throw new UsageError(`--args: the arguments array for "${tool}" in ${file} must not be empty`);
    if (!entry.every(isObject)) throw new UsageError(`--args: every entry for "${tool}" in ${file} must be a JSON object`);
  }
  return parsed;
}

const runSmokeCommand = (argv) => runCommand('smoke', argv, {
  failLevels: ['fail', 'warn', 'skip', 'never'],
  options: {
    all: { type: 'boolean', default: false },
    tool: { type: 'string', multiple: true, default: [] },
    skip: { type: 'string', multiple: true, default: [] },
    args: { type: 'string' },
    'max-result-tokens': { type: 'string' },
    tokenizer: { type: 'string', default: 'estimate' },
    'print-args': { type: 'boolean', default: false },
  },
}, async ({ values, config, failOn, format, timeout }) => {
  const budget = tokenBudgets(values, [['max-result-tokens', 'maxResultTokens']]);
  budget.tokenizer = await tokenizerFor('smoke', values.tokenizer);
  const given = values.args ? readArgsFile(values.args) : {};

  return withServer(config, timeout, async ({ client, tools, server }) => {
    // A misspelt name would silently leave a tool untested, so it is an error.
    const known = new Set(tools.map((t) => t.name));
    for (const [flag, names] of [['--tool', values.tool], ['--skip', values.skip], ['--args', Object.keys(given)]]) {
      const unknown = names.filter((n) => !known.has(n));
      if (unknown.length) throw new UsageError(`${flag}: the server has no tool named ${unknown.map((n) => `"${n}"`).join(', ')}. It has: ${[...known].join(', ') || 'no tools'}.`);
    }
    const plan = planSmoke(tools, { all: values.all, only: values.tool, skip: values.skip, given });

    if (values['print-args']) {
      const toRun = plan.filter((p) => p.run);
      const printed = {};
      for (const p of toRun) if (!Object.hasOwn(printed, p.tool)) printed[p.tool] = p.args;
      console.log(JSON.stringify(printed, null, 2));
      const madeUp = toRun.filter((p) => p.made.length).map((p) => `${p.tool} (${p.made.join(', ')})`);
      if (madeUp.length) console.error(`Made-up values to replace with real ones: ${madeUp.join('; ')}`);
      return 0;
    }

    const call = async (name, args) => {
      const started = performance.now();
      try {
        // With the definition, the SDK checks structuredContent against the outputSchema, and on a
        // 2026-07-28 server sends the header any parameter marked x-mcp-header asks for.
        const toolDefinition = tools.find((t) => t.name === name);
        const result = await client.callTool({ name, arguments: args }, { timeout, toolDefinition });
        return { ok: true, result, ms: performance.now() - started };
      } catch (err) {
        return { ok: false, error: err.message, code: err.code ?? null, ms: performance.now() - started };
      }
    };

    // Text output prints each line as its tool finishes, so a long run shows progress.
    const label = (r) => r.label ?? r.tool;
    const width = Math.min(40, Math.max(0, ...plan.map((p) => label(p).length)));
    const line = (r) => `  ${SMOKE_LABEL[r.status]}  ${label(r).padEnd(width)}  ${(r.ms === undefined ? '' : `${r.ms} ms`).padStart(9)}  ${r.msg}`.trimEnd();
    if (format === 'text') console.log(header('smoke', server, tools.length, config));
    const results = await runSmoke(plan, call, (r) => { if (format === 'text') console.log(line(r)); }, budget);

    const counts = countSmoke(results);
    const failed = smokeFailed(results, failOn);
    const ran = counts.pass + counts.warn + counts.fail;
    const untested = untestedTools(results);
    // Held back because they may change data: not marked read-only, or marked but contradicted by their name.
    const guarded = untested.filter((r) => r.guarded);
    const names = guarded.map((r) => r.tool);
    const one = guarded.length === 1;
    const unmarkedOnly = guarded.every((r) => r.msg === NOT_READ_ONLY);
    const because = unmarkedOnly
      ? `${one ? 'it isn\'t' : 'they aren\'t'} marked read-only (annotations.readOnlyHint)`
      : `${one ? 'it isn\'t' : 'they aren\'t'} clearly read-only (not marked read-only, or marked but named like a write)`;

    // A pass covers only the tools that ran. Say which ones didn't, where it can't be missed.
    const coverage = ran > 0 && guarded.length
      ? `${guarded.length} of ${plural(tools.length, 'tool')} ${one ? 'was' : 'were'} not tested because ${because}: ${someNames(names)}. `
        + `Add --all to run ${one ? 'it' : 'them'}, or ${failOn === 'skip' ? `--skip to leave ${one ? 'it' : 'them'} out on purpose` : '--fail-on skip to fail when a tool goes untested'}.`
      : '';
    const whyNothing = ran > 0 ? ''
      : tools.length === 0 ? 'The server lists no tools.'
      : !guarded.length ? 'Every tool was skipped.'
      : unmarkedOnly ? 'No tool is marked read-only (annotations.readOnlyHint). Add --all, or name tools with --tool.'
      : 'No tool is clearly read-only: each is unmarked, or marked read-only but named like a write. Add --all, or name tools with --tool.';

    if (format === 'json') {
      console.log(JSON.stringify({
        server: serverJson(server), transport: config.transport, tools: tools.length, counts, failOn, passed: !failed,
        untested: untested.map((r) => r.tool),
        results: results.map((r) => ({ tool: r.tool, ...(r.label && { label: r.label }), status: r.status, ms: r.ms ?? null, msg: r.msg, args: r.args ?? null, argSource: r.source ?? null })),
      }, null, 2));
    } else if (format === 'github') {
      for (const r of results) {
        if (r.status === 'fail') console.log(ghAnnotation('error', `MCP smoke: ${label(r)}`, r.msg));
        if (r.status === 'warn') console.log(ghAnnotation('warning', `MCP smoke: ${label(r)}`, r.msg));
      }
      if (ran === 0) {
        if (failed) console.log(ghAnnotation('error', 'MCP smoke', `No tools were run. ${whyNothing}`));
      } else {
        if (coverage) console.log(ghAnnotation(failOn === 'skip' ? 'error' : 'warning', 'MCP smoke: untested tools', coverage));
        // With --fail-on skip, every other untested tool fails the run too, so each gets its reason.
        if (failOn === 'skip') for (const r of untested) if (!r.guarded) console.log(ghAnnotation('error', `MCP smoke: ${r.tool}`, `not tested: ${r.msg}`));
      }
      console.log(`MCP smoke: ${smokeSummary(counts)}. Failing on: ${failOn}.`);
    } else {
      const verdict = failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed');
      if (ran === 0 && failed) console.log(`\n${verdict}: no tools were run. Failing on: ${failOn}.\n${whyNothing}`);
      else console.log(`\n${verdict}: ${smokeSummary(counts)}. Failing on: ${failOn}.${ran === 0 ? `\nNo tools were run. ${whyNothing}` : ''}`);
      if (coverage) console.log(paint('33', coverage));
      if (results.some((r) => r.status === 'warn' && r.source === 'made-up')) {
        console.log('A tool that rejects made-up arguments can\'t be checked fully. Save the arguments with --print-args, put in real values, and pass the file with --args.');
      }
    }
    return failed ? 1 : 0;
  });
});

// ---------- snapshot and diff ----------

const runSnapshot = (argv) => runCommand('snapshot', argv, {
  failLevels: ['never'],
  options: { out: { type: 'string', default: DEFAULT_LOCKFILE } },
}, async ({ values, config, timeout }) => {
  const { tools, server } = await withServer(config, timeout, (s) => s);
  const text = lockfileText(snapshotTools(tools, server));
  const file = values.out;
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (before === text) {
    console.log(`${file} is up to date: ${plural(tools.length, 'tool')} from ${server.name ?? 'the server'}.`);
  } else {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    } catch (err) {
      throw new FatalError(`could not write ${file}: ${err.message}`);
    }
    console.log(`${before === null ? 'Wrote' : 'Updated'} ${file}: ${plural(tools.length, 'tool')} from ${server.name ?? 'the server'}. Commit it, and run "mcp-master-tester diff" in CI.`);
  }
  return 0;
});

const DIFF_LABEL = { breaking: paint('31;1', 'breaking'), warn: paint('33', 'warn    '), info: paint('2', 'info    ') };
const diffSummary = (c) => `${c.breaking} breaking, ${plural(c.warn, 'warning')}, ${c.info} info`;

// The change in the tool list's tokens, and the tools behind most of it. No lines when nothing changed.
function diffSizeLines(size, largest = 5) {
  if (!size.change && !size.tools.length) return [];
  const k = (n) => `${size.tokenizer ? '' : '~'}${n.toLocaleString('en-US')}`;
  const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US')}`;
  const percent = size.before > 0 ? `, ${signed(Math.round((size.change / size.before) * 100))}%` : '';
  const lines = [`Tool list: ${k(size.before)} → ${k(size.after)} ${size.tokenizer ? `${size.tokenizer} ` : ''}tokens (${signed(size.change)}${percent})`];
  if (size.tools.length) {
    const each = size.tools.slice(0, largest).map((t) => `${t.name} ${signed(t.change)}${t.before === 0 ? ' (new)' : t.after === 0 ? ' (removed)' : ''}`);
    const more = size.tools.length - each.length;
    lines.push(`Per tool: ${each.join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  return lines;
}

const runDiff = (argv) => runCommand('diff', argv, {
  failLevels: [...DIFF_LEVELS, 'never'],
  options: { lock: { type: 'string', default: DEFAULT_LOCKFILE }, tokenizer: { type: 'string', default: 'estimate' } },
}, async ({ values, config, failOn, format, timeout }) => {
  const file = values.lock;
  if (!existsSync(file)) throw new UsageError(`No lockfile at ${file}. Create one with "mcp-master-tester snapshot" and the same server options, and commit it.`);
  let lock;
  try { lock = parseLockfile(readFileSync(file, 'utf8')); } catch (err) { throw new UsageError(`${file} is ${err.message}`); }
  const tokenizer = await tokenizerFor('diff', values.tokenizer);
  const { tools, server } = await withServer(config, timeout, (s) => s);
  const now = snapshotTools(tools, server);
  const changes = diffTools(lock, now);
  const tokens = diffSize(lock, now, tokenizer); // for information: it never changes the exit code
  const tokenLines = diffSizeLines(tokens);
  const counts = { breaking: 0, warn: 0, info: 0 };
  for (const c of changes) counts[c.sev]++;
  const worst = failOn === 'never' ? -1 : DIFF_LEVELS.indexOf(failOn);
  const failed = changes.some((c) => DIFF_LEVELS.indexOf(c.sev) <= worst);
  const before = Object.keys(lock.tools).length;

  if (format === 'json') {
    console.log(JSON.stringify({ server: serverJson(server), transport: config.transport, lockfile: file, tools: { before, after: tools.length }, counts, failOn, passed: !failed, changes, tokens }, null, 2));
  } else if (format === 'github') {
    const kind = { breaking: 'error', warn: 'warning', info: 'notice' };
    for (const c of changes) console.log(ghAnnotation(kind[c.sev], `MCP diff: ${c.target}`, c.msg));
    // Its own title, so the action's summary doesn't count it as a finding.
    if (tokenLines.length) console.log(ghAnnotation('notice', 'MCP diff tokens', `${tokenLines.join('. ')}.`));
    console.log(`MCP diff: ${changes.length ? diffSummary(counts) : 'no changes'}. Failing on: ${failOn}.`);
  } else {
    console.log(header('diff', server, tools.length, config));
    console.log(`Compared with ${file} (${plural(before, 'tool')}).\n`);
    const width = Math.min(40, Math.max(0, ...changes.map((c) => c.target.length)));
    for (const c of changes) console.log(`  ${DIFF_LABEL[c.sev]}  ${c.target.padEnd(width)}  ${c.msg}`);
    if (changes.length) console.log('');
    if (tokenLines.length) console.log(`${tokenLines.join('\n')}\n`);
    if (!changes.length) console.log(`${paint('32;1', '✔ passed')}: no ${tokenLines.length ? 'graded ' : ''}changes since ${file}.`);
    else console.log(`${failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed')}: ${diffSummary(counts)}. Failing on: ${failOn}.`);
    if (changes.length) console.log(`If these changes are intended, update the lockfile with "mcp-master-tester snapshot" and commit it.`);
  }
  return failed ? 1 : 0;
});

// ---------- eval ----------

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EVAL_LABEL = { pass: paint('32', 'pass '), fail: paint('31;1', 'fail '), error: paint('31', 'error') };
const evalSummary = (c, rate, unknown = 0) => `${c.pass} of ${c.pass + c.fail + c.error} passed (${rate}%), ${c.fail} failed, ${plural(c.error, 'error')}${unknown ? `, ${plural(unknown, 'invented parameter')}` : ''}`;
const unknownList = (r) => r.unknownArgs.map((k) => `"${k}"`).join(', ');
const SDK_INSTALL = 'eval needs the Anthropic SDK, which is not installed with MCP Master Tester. Run it with\n'
  + '  npx -p mcp-master-tester -p @anthropic-ai/sdk mcp-master-tester eval ...\n'
  + 'or add it to your project: npm install --save-dev @anthropic-ai/sdk';

// The SDK is an optional peer dependency: only eval needs it, so everything else stays at one dependency.
async function loadAnthropic() {
  try {
    return (await import('@anthropic-ai/sdk')).default;
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND' && /@anthropic-ai\/sdk/.test(err.message)) throw new FatalError(SDK_INSTALL);
    throw err;
  }
}

// Runs `work` over `items` with at most `limit` at a time; results keep the items' order.
async function pool(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await work(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const OPENAI_INSTALL = 'eval with an OpenAI model needs the openai package, which is not installed with MCP Master Tester. Run it with\n'
  + '  npx -p mcp-master-tester -p openai mcp-master-tester eval --model openai:<model> ...\n'
  + 'or add it to your project: npm install --save-dev openai';

// openai is an optional peer dependency too: only eval with an "openai:" model needs it.
async function loadOpenAI() {
  try {
    return (await import('openai')).default;
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND' && /'openai'|openai/.test(err.message)) throw new FatalError(OPENAI_INSTALL);
    throw err;
  }
}

// Turns an API error into a result for one case, or a fatal message that stops the whole eval (a bad key
// or model fails every case the same way, so it's said once).
function apiFailure(SDK, err, { name, keyVar, model, file }) {
  if (err instanceof SDK.AuthenticationError || err instanceof SDK.PermissionDeniedError) return { fatal: `the ${name} API refused the key (${err.status}). Set ${keyVar} to a valid key.` };
  if (err instanceof SDK.NotFoundError) return { fatal: `model "${model}" was not found (404). Check --model or "model" in ${file}.` };
  if (err instanceof SDK.BadRequestError) return { msg: `the API rejected the request: ${err.message}` };
  if (err instanceof SDK.APIConnectionError) return { msg: `could not reach the ${name} API: ${err.message}` };
  if (err instanceof SDK.APIError) return { msg: `${name} API error${err.status ? ` ${err.status}` : ''}: ${err.message}` };
  const hint = process.env[keyVar] ? '' : ` Set ${keyVar} to an ${name} API key.`;
  return { fatal: `could not call the ${name} API: ${String(err.message).replace(/\.?$/, '.')}${hint}` };
}

const runEval = (argv) => runCommand('eval', argv, {
  failLevels: ['fail', 'never'],
  options: {
    cases: { type: 'string', default: DEFAULT_CASES },
    model: { type: 'string', multiple: true, default: [] },
    effort: { type: 'string' },
    'pass-rate': { type: 'string', default: '100' },
    with: { type: 'string', multiple: true, default: [] },
  },
}, async ({ values, config, failOn, format, timeout }) => {
  const file = values.cases;
  if (!existsSync(file)) throw new UsageError(`No cases file at ${file}. Create one: [{ "prompt": "Weather in Paris?", "expect": "get_weather" }], and pass it with --cases.`);
  let suite;
  try { suite = parseCases(readFileSync(file, 'utf8')); } catch (err) { throw new UsageError(`${file}: ${err.message}`); }
  const required = Number(values['pass-rate']);
  if (!Number.isFinite(required) || required < 0 || required > 100) throw new UsageError(`--pass-rate must be a percentage from 0 to 100 (got "${values['pass-rate']}")`);
  if (values.effort !== undefined && !EFFORTS.includes(values.effort)) throw new UsageError(`--effort must be ${EFFORTS.join(', ')} (got "${values.effort}")`);
  let models;
  try {
    const given = values.model.flatMap((m) => m.split(',')).map((m) => m.trim()).filter(Boolean);
    models = [...new Map((given.length ? given : [suite.model ?? DEFAULT_MODEL]).map((m) => parseModel(m)).map((m) => [m.label, m])).values()];
  } catch (err) { throw new UsageError(`--model: ${err.message}`); }
  // Other servers' tools, from their lockfiles, added as distractors.
  const extra = [];
  for (const lockFile of values.with) {
    if (!existsSync(lockFile)) throw new UsageError(`--with: no lockfile at ${lockFile}. Make one with: mcp-master-tester snapshot --out ${lockFile} -- <the other server>`);
    let lock;
    try { lock = parseLockfile(readFileSync(lockFile, 'utf8')); } catch (err) { throw new UsageError(`--with ${lockFile}: ${err.message}`); }
    extra.push(...lockfileTools(lock, lockFile.split(/[\\/]/).pop()));
  }
  const clients = {};
  if (models.some((m) => m.provider === 'anthropic')) { const Anthropic = await loadAnthropic(); clients.anthropic = { SDK: Anthropic, client: new Anthropic() }; }
  if (models.some((m) => m.provider === 'openai')) {
    const OpenAI = await loadOpenAI();
    let client;
    try { client = new OpenAI(); } catch (err) { throw new FatalError(`could not set up the OpenAI client: ${err.message}`); }
    clients.openai = { SDK: OpenAI, client };
  }
  const { cases } = suite;

  return withServer(config, timeout, async ({ tools, server }) => {
    const unknown = unknownTools(cases, tools);
    if (unknown.length) throw new UsageError(`${file}: the server has no tool named ${unknown.map((n) => `"${n}"`).join(', ')}. It has: ${tools.map((t) => t.name).join(', ') || 'no tools'}.`);
    if (!tools.length) throw new UsageError('The server lists no tools, so there is nothing to choose from.');
    // Each run is one model with one tool list: the server's own, and with --with, also the server's
    // plus the other servers', so the report shows what the extra tools cost.
    const schemaMap = (list) => new Map(list.map((t) => [t.label ?? t.name, t.inputSchema]));
    const toolsets = [{ extra: 0, api: toApiTools(tools), schemas: schemaMap(tools) }];
    if (extra.length) {
      const combined = [...tools, ...extra];
      toolsets.push({ extra: extra.length, api: toApiTools(combined), schemas: schemaMap(combined) });
    }
    const runs = models.flatMap((m) => toolsets.map((ts) => ({
      ...m, extra: ts.extra, api: ts.api, schemas: ts.schemas,
      name: `${m.label}${ts.extra ? ` + ${plural(ts.extra, 'tool')} from ${values.with.join(', ')}` : ''}`,
      tokens: { input: 0, output: 0 },
    })));
    let fatal = null;

    // One request per case and run. Only the request is sent: no tool runs, on the server or anywhere else.
    const ask = async ({ run, c }) => {
      if (fatal) return { status: 'error', chose: null, args: null, msg: 'not run' };
      const { SDK, client } = clients[run.provider];
      try {
        if (run.provider === 'openai') {
          const response = await client.chat.completions.create({
            model: run.model,
            messages: [{ role: 'system', content: EVAL_SYSTEM }, { role: 'user', content: c.prompt }],
            tools: toOpenAITools(run.api.tools),
            tool_choice: 'auto',
            parallel_tool_calls: false,
          });
          run.tokens.input += response.usage?.prompt_tokens ?? 0;
          run.tokens.output += response.usage?.completion_tokens ?? 0;
          return judgeCase(c, fromOpenAI(response), run.api.fromApi, run.schemas);
        }
        const response = await client.messages.create({
          model: run.model,
          max_tokens: 16000,
          system: EVAL_SYSTEM,
          tools: run.api.tools,
          // "auto": the model may also answer without a tool, which is what null cases test.
          tool_choice: { type: 'auto', disable_parallel_tool_use: true },
          messages: [{ role: 'user', content: c.prompt }],
          ...(values.effort ? { output_config: { effort: values.effort } } : {}),
        });
        run.tokens.input += response.usage?.input_tokens ?? 0;
        run.tokens.output += response.usage?.output_tokens ?? 0;
        return judgeCase(c, response, run.api.fromApi, run.schemas);
      } catch (err) {
        const f = run.provider === 'openai'
          ? apiFailure(SDK, err, { name: 'OpenAI', keyVar: 'OPENAI_API_KEY', model: run.model, file })
          : apiFailure(SDK, err, { name: 'Anthropic', keyVar: 'ANTHROPIC_API_KEY', model: run.model, file });
        if (f.fatal) fatal = f.fatal;
        return { status: 'error', chose: null, args: null, msg: f.fatal ?? f.msg };
      }
    };

    const multi = runs.length > 1;
    if (format === 'text') {
      console.log(header('eval', server, tools.length, config));
      console.log(`Model${models.length > 1 ? 's' : ''}: ${models.map((m) => m.label).join(', ')}${values.effort ? ` (effort ${values.effort})` : ''} · ${plural(cases.length, 'case')} from ${file}${multi ? ` · ${plural(runs.length * cases.length, 'request')}` : ''}\n`);
    }
    const jobs = runs.flatMap((run) => cases.map((c) => ({ run, c })));
    const flat = await pool(jobs, 4, ask);
    if (fatal) throw new FatalError(fatal);
    runs.forEach((run, r) => {
      run.results = flat.slice(r * cases.length, (r + 1) * cases.length);
      run.counts = countEval(run.results);
      run.unknownArgs = countUnknownArgs(run.results);
      run.rate = passRate(run.counts);
      run.mixed = mixUps(cases, run.results);
      run.failed = run.rate < required;
    });
    const failed = failOn !== 'never' && runs.some((run) => run.failed);
    const diffs = multi ? differences(runs) : [];
    const resultJson = (run) => run.results.map((r, i) => ({ name: cases[i].name, prompt: cases[i].prompt, expect: cases[i].expect, status: r.status, chose: r.chose, args: r.args, unknownArgs: r.unknownArgs ?? [], msg: r.msg }));

    if (format === 'json') {
      const base = { server: serverJson(server), transport: config.transport, effort: values.effort ?? null, casesFile: file, tools: tools.length, required, failOn, passed: !failed };
      if (!multi) {
        const run = runs[0];
        console.log(JSON.stringify({ ...base, model: run.label, counts: run.counts, unknownArgs: run.unknownArgs, passRate: run.rate, tokens: run.tokens, mixUps: run.mixed, results: resultJson(run) }, null, 2));
      } else {
        console.log(JSON.stringify({ ...base, with: values.with,
          runs: runs.map((run) => ({ model: run.label, provider: run.provider, extraTools: run.extra, counts: run.counts, unknownArgs: run.unknownArgs, passRate: run.rate, passed: !run.failed, tokens: run.tokens, mixUps: run.mixed, results: resultJson(run) })),
          differences: diffs.map((d) => ({ prompt: cases[d.i].prompt, expect: cases[d.i].expect, results: d.results.map((r, k) => ({ run: runs[k].name, ...r })) })),
        }, null, 2));
      }
    } else if (format === 'github') {
      for (const run of runs) {
        const prefix = multi ? `${run.name}: ` : '';
        run.results.forEach((r, i) => {
          if (r.status !== 'pass') console.log(ghAnnotation('error', `MCP eval: ${prefix}${caseLabel(cases[i])}`, `"${shortText(cases[i].prompt)}": ${r.msg}`));
          if (r.unknownArgs?.length) console.log(ghAnnotation('warning', `MCP eval: ${prefix}${caseLabel(cases[i])}`, `"${shortText(cases[i].prompt)}": unknown parameter${r.unknownArgs.length === 1 ? '' : 's'} ${unknownList(r)} on "${r.chose}"`));
        });
        for (const m of run.mixed) console.log(ghAnnotation('warning', `MCP eval: ${prefix}mixed up`, `${m.pair} (${plural(m.n, 'case')})`));
      }
      for (const run of runs) console.log(`MCP eval: ${evalSummary(run.counts, run.rate, run.unknownArgs)}; needs ${required}%. Model: ${run.name}.${multi ? '' : ` Failing on: ${failOn}.`}`);
      if (multi) console.log(`MCP eval: ${diffs.length ? `${plural(diffs.length, 'case')} differ between runs.` : 'every run gave the same results.'} Failing on: ${failOn}.`);
    } else {
      const width = Math.min(30, Math.max(0, ...cases.map((c) => caseLabel(c).length)));
      for (const run of runs) {
        if (multi) console.log(paint('1', `${run.name}`));
        run.results.forEach((r, i) => {
          const c = cases[i];
          console.log(`  ${EVAL_LABEL[r.status]}  ${caseLabel(c).padEnd(width)}  ${shortText(c.prompt, 60)}`);
          if (r.status !== 'pass') console.log(`         ${' '.repeat(width)}  ${paint('2', '→')} ${r.msg}`);
          if (r.unknownArgs?.length) console.log(`         ${' '.repeat(width)}  ${paint('33', '!')} unknown parameter${r.unknownArgs.length === 1 ? '' : 's'}: ${unknownList(r)}`);
        });
        if (multi) {
          console.log(`  ${evalSummary(run.counts, run.rate, run.unknownArgs)}.${run.mixed.length ? ` Mixed up: ${run.mixed.map((m) => `${m.pair}${m.n > 1 ? ` (${m.n})` : ''}`).join(', ')}.` : ''}`);
          console.log(paint('2', `  Tokens: ${run.tokens.input.toLocaleString('en-US')} in, ${run.tokens.output.toLocaleString('en-US')} out.\n`));
        }
      }
      if (!multi) {
        const run = runs[0];
        console.log(`\n${failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed')}: ${evalSummary(run.counts, run.rate, run.unknownArgs)}; needs ${required}%. Failing on: ${failOn}.`);
        if (run.mixed.length) console.log(`Mixed up: ${run.mixed.map((m) => `${m.pair}${m.n > 1 ? ` (${m.n})` : ''}`).join(', ')}. Clearer descriptions usually fix this.`);
        console.log(paint('2', `Tokens: ${run.tokens.input.toLocaleString('en-US')} in, ${run.tokens.output.toLocaleString('en-US')} out.`));
      } else {
        console.log('Compared:');
        const w = Math.max(...runs.map((run) => run.name.length));
        for (const run of runs) console.log(`  ${run.name.padEnd(w)}  ${run.counts.pass} of ${cases.length} passed (${run.rate}%)`);
        if (diffs.length) {
          console.log(`\nDifferent results on ${plural(diffs.length, 'case')}:`);
          for (const d of diffs) {
            console.log(`  ${caseLabel(cases[d.i]).padEnd(width)}  ${shortText(cases[d.i].prompt, 60)}`);
            d.results.forEach((r, k) => console.log(`  ${' '.repeat(width)}    ${runs[k].name}: ${r.status === 'pass' ? 'pass' : r.chose ? `called "${r.chose}"` : r.status === 'error' ? 'error' : 'no tool'}`));
          }
        } else {
          console.log('\nEvery run gave the same results.');
        }
        const below = runs.filter((run) => run.failed).map((run) => run.name);
        console.log(`\n${failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed')}: ${below.length ? `below ${required}%: ${below.join('; ')}` : `every run reached ${required}%`}. Failing on: ${failOn}.`);
      }
    }
    return failed ? 1 : 0;
  });
});

// ---------- registry ----------

// Reads the server.json to check: a local file, or the published entry from the official registry.
async function loadServerJson(values, file) {
  if (values.name) {
    const url = `${REGISTRY_API}/${encodeURIComponent(values.name)}/versions/latest`;
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': `mcp-master-tester/${VERSION}` } });
    } catch (err) {
      throw new FatalError(`could not reach the MCP Registry: ${err.cause?.code ?? err.message}`);
    }
    if (res.status === 404) throw new FatalError(`no server named "${values.name}" in the official MCP Registry`);
    if (!res.ok) throw new FatalError(`the MCP Registry answered HTTP ${res.status}`);
    const body = await res.json().catch(() => null);
    return { doc: body?.server ?? body, source: 'the official registry' };
  }
  if (!existsSync(file)) throw new FatalError(`${file} not found. Give the path to your server.json, or check a published entry with --name.`);
  let doc;
  try { doc = JSON.parse(readFileSync(file, 'utf8')); } catch (err) { throw new FatalError(`${file} is not valid JSON: ${err.message}`); }
  // The registry API wraps each entry as { server, _meta }; accept a saved copy of one too.
  if (doc && typeof doc === 'object' && doc.server && !doc.name) doc = doc.server;
  return { doc, source: file };
}

async function runRegistry(argv) {
  const name = 'registry';
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: 'string', default: 'text' },
        'fail-on': { type: 'string', default: 'error' },
        'show-info': { type: 'boolean', default: false },
        name: { type: 'string' },
        start: { type: 'boolean', default: false },
        env: { type: 'string', multiple: true, default: [] },
        header: { type: 'string', multiple: true, default: [] },
        timeout: { type: 'string', default: '120000' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
    if (values.help) { console.log(HELP); return 0; }
    if (positionals.length > 1) throw new UsageError(`Give one server.json (got ${positionals.length} files).`);
    if (values.name && positionals.length) throw new UsageError('Give either a file or --name, not both.');
    if (!['error', 'warn', 'info', 'never'].includes(values['fail-on'])) throw new UsageError(`--fail-on must be error, warn, info or never (got "${values['fail-on']}")`);
    if (!['text', 'json', 'github'].includes(values.format)) throw new UsageError(`--format must be text, json or github (got "${values.format}")`);
    if (!(Number(values.timeout) > 0)) throw new UsageError(`--timeout must be a positive number of milliseconds (got "${values.timeout}")`);
  } catch (err) {
    if (!(err instanceof UsageError) && !(err instanceof TypeError)) throw err;
    console.error(`mcp-master-tester ${name}: ${err.message}\nRun "mcp-master-tester ${name} --help" for usage.`);
    return 2;
  }
  const pairs = (list, sep, flag) => Object.fromEntries(list.map((item) => {
    const i = item.indexOf(sep);
    if (i <= 0) throw new UsageError(`${flag} expects ${flag === '--env' ? 'KEY=VALUE' : '"Name: value"'} (got "${item}")`);
    return [item.slice(0, i).trim(), item.slice(i + 1).trim()];
  }));
  let userEnv, userHeaders;
  try {
    userEnv = pairs(values.env, '=', '--env');
    userHeaders = pairs(values.header, ':', '--header');
  } catch (err) {
    console.error(`mcp-master-tester ${name}: ${err.message}`);
    return 2;
  }

  let loaded;
  try {
    loaded = await loadServerJson(values, positionals[0] ?? 'server.json');
  } catch (err) {
    if (err instanceof FatalError) { console.error(`mcp-master-tester ${name}: ${err.message}`); return 2; }
    throw err;
  }
  const { doc, source } = loaded;
  const { findings, runs } = checkServerJson(doc);

  // --start: run each entry the way a client would, and list its tools.
  const starts = [];
  if (values.start) {
    for (const r of runs) {
      if (r.problem || r.blocked) { starts.push({ target: r.target, started: false, skipped: r.problem ?? r.blocked }); continue; }
      const config = r.kind === 'package'
        ? { transport: 'stdio', command: r.command[0], args: r.command.slice(1), env: { ...r.env, ...userEnv } }
        : { transport: r.transport === 'sse' ? 'sse' : 'http', url: r.url, headers: { ...r.headers, ...userHeaders } };
      const t0 = Date.now();
      try {
        const tools = await withServer(config, Number(values.timeout), ({ tools: list }) => list.length);
        starts.push({ target: r.target, started: true, tools, ms: Date.now() - t0 });
      } catch (err) {
        const missing = (r.needs ?? []).filter((n) => !(n in userEnv) && !(n in userHeaders));
        const hint = missing.length ? ` It may need ${missing.join(', ')}: pass ${r.kind === 'package' ? '--env NAME=value' : '--header "Name: value"'}.` : '';
        const why = String(err.message ?? err).split('\n')[0].slice(0, 200);
        starts.push({ target: r.target, started: false, error: why });
        findings.push({ sev: 'error', target: r.target, msg: `didn't list its tools when started as the entry says (${why}).${hint}` });
      }
    }
  }

  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.sev]++;
  const failOn = values['fail-on'];
  const worst = failOn === 'never' ? -1 : SEVERITIES.indexOf(failOn);
  const failed = findings.some((f) => SEVERITIES.indexOf(f.sev) <= worst);
  const label = (r) => (r.problem ? `(can't be run as is: ${r.problem})` : r.command ? shellLine(r.command) : r.url);
  const needsNote = (r) => (r.needs?.length ? `  (needs ${r.needs.join(', ')})` : '');

  if (values.format === 'json') {
    console.log(JSON.stringify({ source, name: doc?.name ?? null, version: doc?.version ?? null, counts, failOn, passed: !failed,
      runs, ...(values.start ? { starts } : {}), findings }, null, 2));
  } else if (values.format === 'github') {
    const kind = { error: 'error', warn: 'warning', info: 'notice' };
    for (const f of findings) console.log(ghAnnotation(kind[f.sev], `MCP registry: ${f.target}`, f.msg));
    for (const r of runs) console.log(`MCP registry: ${r.target}: ${label(r)}${needsNote(r)}`);
    console.log(`MCP registry: ${lintSummary(counts)}. Failing on: ${failOn}.`);
  } else {
    console.log(`${paint('1', 'mcp-master-tester registry')} · ${doc?.name ?? 'server.json'}${doc?.version ? ` v${doc.version}` : ''} · from ${source}\n`);
    const shown = findings.filter((f) => values['show-info'] || f.sev !== 'info');
    const width = Math.min(40, Math.max(0, ...shown.map((f) => f.target.length)));
    for (const f of shown) console.log(`  ${LINT_LABEL[f.sev]}  ${f.target.padEnd(width)}  ${f.msg}`);
    if (shown.length) console.log('');
    if (runs.length) {
      console.log('How a client runs it:');
      const w = Math.min(40, Math.max(0, ...runs.map((r) => r.target.length)));
      for (const r of runs) {
        const st = starts.find((x) => x.target === r.target);
        const result = !st ? '' : st.started ? paint('32', `  → listed ${plural(st.tools, 'tool')} in ${(st.ms / 1000).toFixed(1)} s`) : st.error ? paint('31', '  → did not start') : '';
        const blocked = r.blocked ? paint('31', `  (not started: ${r.blocked})`) : '';
        console.log(`  ${r.target.padEnd(w)}  ${label(r)}${needsNote(r)}${result}${values.start ? blocked : ''}`);
      }
      console.log('');
    }
    const hidden = counts.info && !values['show-info'] ? ' (add --show-info to list the info findings)' : '';
    console.log(`${failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed')}: ${lintSummary(counts)}${hidden}. Failing on: ${failOn}.`);
    if (!values.start && runs.some((r) => !r.problem && !r.blocked)) console.log('Add --start to run each one and list its tools.');
  }
  return failed ? 1 : 0;
}

// ---------- spec ----------

// Connects, records every JSON-RPC frame, makes the requests the checks need, and returns what
// checkSpec reads. Ordinary requests go through the SDK. The probes are wrong on purpose, so the SDK
// would never send them: over HTTP they are POSTed by hand; on stdio they go to a second copy of the
// server with no SDK in between, the version probe first, the way a client with a version the server
// lacks would open. (2026-07-28 has no sessions, so a fresh process must answer like the first.)
async function recordSpecRun(config, timeout) {
  const stderrTail = [];
  const exchanges = [];
  const notifications = [];
  const pending = new Map(); // id → the request, until its response arrives
  const client = new Client({ name: 'mcp-master-tester', version: VERSION }, {
    capabilities: {}, ...protocolOptions(config.protocol, timeout), defaultCacheTtlMs: 0,
  });
  let transport;
  try {
    transport = buildTransport(config, stderrTail);
    const send = transport.send.bind(transport);
    transport.send = (msg, opts) => {
      if (msg.id !== undefined && msg.method && !pending.has(msg.id)) pending.set(msg.id, { method: msg.method, params: msg.params });
      return send(msg, opts);
    };
    let handler;
    Object.defineProperty(transport, 'onmessage', {
      configurable: true,
      get: () => handler,
      set: (fn) => {
        handler = fn && ((msg, extra) => {
          if (msg.id !== undefined && ('result' in msg || 'error' in msg)) {
            const request = pending.get(msg.id);
            pending.delete(msg.id);
            if (request) exchanges.push({ ...request, response: 'error' in msg ? { error: msg.error } : { result: msg.result } });
          } else if (msg.method && msg.id === undefined) {
            notifications.push(msg);
          }
          fn(msg, extra);
        });
      },
    });
    await withTimeout(client.connect(transport), timeout, 'Connecting');
  } catch (err) {
    await client.close().catch(() => {});
    throw Object.assign(err, { stderr: stderrTail.join('').trim() });
  }

  const era = client.getProtocolEra();
  const server = { ...client.getServerVersion(), protocolVersion: client.getNegotiatedProtocolVersion() ?? null };
  const capabilities = client.getServerCapabilities() ?? {};
  const quietly = (promise) => withTimeout(promise, timeout, 'request').catch(() => {});
  let probes = 0;

  // stdio: a second copy of the server, spoken to directly. Each probe waits for the answer with its id.
  const rawStdio = async (probesToSend) => {
    const raw = buildTransport(config, []);
    const waiting = new Map();
    raw.onmessage = (msg) => {
      if (msg.id !== undefined && ('result' in msg || 'error' in msg)) waiting.get(msg.id)?.(msg);
      else if (msg.method && msg.id === undefined) notifications.push(msg);
    };
    raw.onerror = () => {};
    try {
      await raw.start();
      for (const [name, method, params] of probesToSend) {
        const id = `mmt-spec-${++probes}`;
        const answered = new Promise((resolve) => waiting.set(id, resolve));
        await raw.send({ jsonrpc: '2.0', id, method, params });
        const reply = await withTimeout(answered, timeout, method).catch(() => null);
        exchanges.push({ method, params, probe: name, response: reply ? ('error' in reply ? { error: reply.error } : { result: reply.result }) : undefined });
      }
    } finally {
      await raw.close().catch(() => {});
    }
  };

  // Over HTTP, POST it by hand, to see the status code and headers too.
  const postRaw = async (name, method, params, { version = SPEC_VERSION, mcpMethod = method, mcpName } = {}) => {
    const id = `mmt-spec-${++probes}`;
    const headers = {
      ...config.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version, 'Mcp-Method': mcpMethod, ...(mcpName && { 'Mcp-Name': mcpName }),
    };
    const exchange = { method, params, probe: name, response: undefined };
    try {
      const res = await fetch(config.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(timeout) });
      exchange.http = { status: res.status, headers: Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v])) };
      const text = await res.text();
      const bodies = (res.headers.get('content-type') ?? '').includes('text/event-stream')
        ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())
        : [text];
      for (const body of bodies) {
        let msg;
        try { msg = JSON.parse(body); } catch { continue; }
        if (msg?.id === id) { exchange.response = 'error' in msg ? { error: msg.error } : { result: msg.result }; break; }
      }
    } catch { /* no answer: the checks report it */ }
    exchanges.push(exchange);
  };

  try {
    if (era === 'modern') {
      // What any client would ask, through the SDK.
      await quietly(client.discover());
      if (capabilities.tools) {
        await quietly(client.listTools(undefined, { cacheMode: 'bypass' }));
        await quietly(client.listTools(undefined, { cacheMode: 'bypass' }));
      }
      if (capabilities.prompts) await quietly(client.listPrompts(undefined, { cacheMode: 'bypass' }));
      if (capabilities.resources) {
        await quietly(client.listResources(undefined, { cacheMode: 'bypass' }));
        await quietly(client.listResourceTemplates(undefined, { cacheMode: 'bypass' }));
      }
      // The probes: wrong on purpose, and none can change anything on the server.
      const meta = (version) => ({ _meta: requestMeta(version, { name: 'mcp-master-tester', version: VERSION }) });
      const missing = { uri: PROBES.missingResource.uri, ...meta() };
      if (config.transport === 'stdio') {
        await rawStdio([
          ['version', PROBES.version.method, meta(PROBES.version.version)],
          ['unknownMethod', PROBES.unknownMethod.method, meta()],
          ...(capabilities.resources ? [['missingResource', PROBES.missingResource.method, missing]] : []),
        ]);
      } else {
        await postRaw('version', PROBES.version.method, meta(PROBES.version.version), { version: PROBES.version.version });
        await postRaw('unknownMethod', PROBES.unknownMethod.method, meta());
        await postRaw('headerMismatch', PROBES.headerMismatch.method, meta(), { mcpMethod: PROBES.headerMismatch.header });
        if (capabilities.resources) await postRaw('missingResource', PROBES.missingResource.method, missing, { mcpName: PROBES.missingResource.uri });
      }
    }
  } finally {
    await client.close().catch(() => {});
  }
  return { era, server, capabilities, exchanges, notifications };
}

const runSpec = (argv) => runCommand('spec', argv, {
  failLevels: ['error', 'warn', 'info', 'never'],
  options: { 'show-info': { type: 'boolean', default: false } },
}, async ({ values, config, failOn, format, timeout }) => {
  if (config.protocol !== 'auto' && config.protocol !== SPEC_VERSION) {
    throw new UsageError(`spec checks protocol version ${SPEC_VERSION}: leave out --protocol, or pass --protocol ${SPEC_VERSION}.`);
  }
  const run = await recordSpecRun(config, timeout);
  const findings = checkSpec({ ...run, transport: config.transport });
  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.sev]++;
  const worst = failOn === 'never' ? -1 : SEVERITIES.indexOf(failOn);
  const failed = findings.some((f) => SEVERITIES.indexOf(f.sev) <= worst);
  const requests = run.exchanges.length;

  if (format === 'json') {
    console.log(JSON.stringify({ server: serverJson(run.server), transport: config.transport, spec: SPEC_VERSION, requests, counts, failOn, passed: !failed, findings }, null, 2));
  } else if (format === 'github') {
    const kind = { error: 'error', warn: 'warning', info: 'notice' };
    for (const f of findings) console.log(ghAnnotation(kind[f.sev], `MCP spec: ${f.target}`, f.msg));
    console.log(`MCP spec: ${lintSummary(counts)} against protocol version ${SPEC_VERSION}. Failing on: ${failOn}.`);
  } else {
    const s = run.server;
    console.log(`${paint('1', 'mcp-master-tester spec')} · ${s.name ?? 'server'}${s.version ? ` v${s.version}` : ''} · ${transportLabel(config)}${s.protocolVersion ? ` · protocol ${s.protocolVersion}` : ''}\n`);
    const shown = findings.filter((f) => values['show-info'] || f.sev !== 'info');
    const width = Math.min(40, Math.max(0, ...shown.map((f) => f.target.length)));
    for (const f of shown) console.log(`  ${LINT_LABEL[f.sev]}  ${f.target.padEnd(width)}  ${f.msg}`);
    if (shown.length) console.log('');
    if (run.era === 'modern') console.log(`Checked against ${SPEC_VERSION} with ${plural(requests, 'request')}; no tool was called.`);
    const hidden = counts.info && !values['show-info'] ? ' (add --show-info to list the info findings)' : '';
    console.log(`${failed ? paint('31;1', '✖ failed') : paint('32;1', '✔ passed')}: ${lintSummary(counts)}${hidden}. Failing on: ${failOn}.`);
  }
  return failed ? 1 : 0;
});

// ---------- record and stats ----------

async function runRecord(argv) {
  const at = argv.indexOf('--');
  const own = at === -1 ? argv : argv.slice(0, at);
  const command = at === -1 ? [] : argv.slice(at + 1);
  let values;
  try {
    ({ values } = parseArgs({ args: own, options: { out: { type: 'string' }, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false } } }));
    if (values.help) { console.log(HELP); return 0; }
    if (!command.length) throw new UsageError('No server given: put its command after "--", for example: record -- node dist/index.js');
  } catch (err) {
    if (!(err instanceof UsageError) && !(err instanceof TypeError)) throw err;
    console.error(`mcp-master-tester record: ${err.message}\nRun "mcp-master-tester record --help" for usage.`);
    return 2;
  }
  // stdout carries the server's answers to the client, so everything else goes to stderr.
  return record({ command, file: values.out, cwd: values.cwd, version: VERSION });
}

const num = (n) => n.toLocaleString('en-US');
const pctOf = (x) => (x >= 0.1 ? `${Math.round(x * 100)}%` : x > 0 && x < 0.001 ? 'under 0.1%' : `${(x * 100).toFixed(1)}%`);
const lasted = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s` : ms < 3600000 ? `${Math.floor(ms / 60000)} min` : `${Math.floor(ms / 3600000)} h ${Math.round((ms % 3600000) / 60000)} min`);

function statsText(file, rec, s) {
  const win = `${num(CONTEXT_WINDOW / 1000)}k`;
  const server = rec.server ? `${rec.server.name}${rec.server.version ? ` ${rec.server.version}` : ''}` : (rec.meta?.command ?? []).join(' ') || 'unknown server';
  const lines = [
    `mcp-master-tester stats · ${file}`,
    `${server}${rec.protocolVersion ? ` · protocol ${rec.protocolVersion}` : ''} · ${rec.sessions > 1 ? `${rec.sessions} sessions over ` : ''}${lasted(s.durationMs)} · ${plural(s.requests, 'request')}`,
    '',
    `Tool calls:       ${num(s.toolCalls)}, ${num(s.toolErrors)} failed${s.waiting ? `, ${num(s.waiting)} unanswered` : ''}`,
    `Tool definitions: ~${num(s.definitionTokens)} tokens (${pctOf(s.windowShare.definitions)} of a ${win} window), on every model request`,
    `Tool results:     ~${num(s.resultTokens)} tokens (${pctOf(s.windowShare.results)} of a ${win} window), added once each`,
  ];
  if (s.byTool.length) {
    const rows = s.byTool.map((t) => [t.name, num(t.calls), num(t.errors), `${t.p50 ?? '-'} / ${t.p95 ?? '-'}`, `~${num(t.avgTokens)}`, `~${num(t.maxTokens)}`]);
    const head = ['Tool', 'Calls', 'Failed', 'p50 / p95 ms', 'Avg tokens', 'Largest'];
    const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const row = (r) => r.map((c, i) => (i === 0 ? c.padEnd(width[i]) : c.padStart(width[i]))).join('  ').trimEnd();
    lines.push('', row(head), ...rows.map(row));
  } else {
    lines.push('', 'No tool was called.');
  }
  if (s.neverCalled.length && rec.tools.length) {
    const unused = rec.tools.filter((t) => s.neverCalled.includes(t.name));
    lines.push('', `Not called (${num(unused.length)} of ${num(rec.tools.length)}), ~${num(toolListSize(unused).tokens)} tokens of definitions on every request:`, `  ${s.neverCalled.join(', ')}`);
  }
  if (rec.raw) lines.push('', `${plural(rec.raw, 'line')} on stdin or stdout ${rec.raw === 1 ? "wasn't" : "weren't"} JSON-RPC. A server that prints anything else to stdout can break its client.`);
  if (rec.bad) lines.push('', `${plural(rec.bad, 'line')} of the file couldn't be read.`);
  return lines.join('\n');
}

async function runStats(argv) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { format: { type: 'string', default: 'text' }, help: { type: 'boolean', short: 'h', default: false } } }));
    if (values.help) { console.log(HELP); return 0; }
    if (positionals.length !== 1) throw new UsageError('Give one recording, made with "mcp-master-tester record".');
    if (!['text', 'json'].includes(values.format)) throw new UsageError(`--format must be text or json (got "${values.format}")`);
    if (!existsSync(positionals[0])) throw new UsageError(`No file at ${positionals[0]}`);
  } catch (err) {
    if (!(err instanceof UsageError) && !(err instanceof TypeError)) throw err;
    console.error(`mcp-master-tester stats: ${err.message}\nRun "mcp-master-tester stats --help" for usage.`);
    return 2;
  }
  const file = positionals[0];
  const rec = readRecording(readFileSync(file, 'utf8'));
  if (!rec.messages) {
    console.error(`mcp-master-tester stats: ${file} has no JSON-RPC messages. Make a recording with "mcp-master-tester record".`);
    return 2;
  }
  const s = summarize(rec.stats, rec.tools);
  if (values.format === 'json') {
    console.log(JSON.stringify({ file, server: rec.server, protocolVersion: rec.protocolVersion, recordedWith: rec.meta?.version ?? null,
      command: rec.meta?.command ?? null, exitCode: rec.end?.code ?? null, sessions: rec.sessions, messages: rec.messages, rawLines: rec.raw, unreadableLines: rec.bad, ...s }, null, 2));
  } else {
    console.log(statsText(file, rec, s));
  }
  return 0;
}

// ---------- dispatch ----------

const COMMANDS = { lint: runLint, smoke: runSmokeCommand, snapshot: runSnapshot, diff: runDiff, eval: runEval, registry: runRegistry, spec: runSpec, record: runRecord, stats: runStats };
const [sub, ...rest] = process.argv.slice(2);
if (Object.hasOwn(COMMANDS, sub)) {
  // Exit explicitly (a remote transport can keep the event loop alive), but only after stdout has
  // flushed: on macOS, pipes are asynchronous, and piped output (CI logs, | jq) could be cut short.
  const code = await COMMANDS[sub](rest);
  const flushed = (stream) => new Promise((resolve) => stream.write('', resolve));
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
} else if (sub === '--version' || sub === '-v') {
  console.log(VERSION);
} else if (sub === '--help' || sub === '-h' || sub === 'help') {
  console.log(HELP);
} else if (sub === undefined) {
  await import('./server.js');
} else {
  console.error(`Unknown command "${sub}".\n\n${HELP}`);
  process.exitCode = 2;
}
