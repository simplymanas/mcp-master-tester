// MCP Master Tester — lint rules for tool definitions and tool results
// Author: @simplymanas
//
// Pure functions with no DOM access, so the browser (app.js) and the unit tests (test/lint.test.js)
// share one implementation.

import { scanTool } from './hidden.js';

export const BIG_RESULT_CHARS = 40000;      // ≈10k tokens: one result this big crowds a client's context
export const BIG_DESCRIPTION_CHARS = 2000;  // ≈500 tokens for a single tool description
export const BIG_CATALOG_CHARS = 40000;     // ≈10k tokens for all tool definitions, sent on every model request
export const INDENT_MIN_CHARS = 200;        // ≈50 tokens of indentation a dedent would remove from one description…
export const INDENT_MIN_SHARE = 0.15;       // …that is also at least this share of the description
export const REPEAT_MIN_CHARS = 80;         // ≈20 tokens: a parameter description long enough that repeating it costs something…
export const REPEAT_MIN_TOOLS = 3;          // …on at least this many tools…
export const REPEAT_MIN_EXTRA_CHARS = 400;  // …whose copies beyond the first add up to ≈100 tokens; ≈500 tokens makes it a warning
export const REPEAT_WARN_EXTRA_CHARS = 2000;
export const approxTokens = (chars) => Math.round(chars / 4).toLocaleString('en-US');

/**
 * Lint a server's tool list.
 * @param {object[]} tools  tools from tools/list
 * @param {object} [runtime]  what calls in this session revealed:
 *   bigResults: { [toolName]: chars }    largest oversized result per tool
 *   badErrors:  { [toolName]: string }   text of an isError result with no useful message
 * @param {object} [budget]  token budgets the user set; going over one is an error:
 *   maxTokens:     the whole tool list (replaces the fixed ~10k warning)
 *   maxToolTokens: any one tool definition
 *   tokenizer:     { name, count(text) } to count the budgets with a real tokenizer instead of characters / 4
 *   timeSensitive: names of tools whose results go stale (prices, stock, statuses); each must declare a
 *                  required, non-null source timestamp in its output schema (see freshnessFindings)
 * @returns {{sev: 'error'|'warn'|'info', target: string, msg: string}[]}
 */
export function lintTools(tools, runtime = {}, budget = {}) {
  const out = [];
  const add = (sev, target, msg) => out.push({ sev, target, msg });
  const seen = new Set();

  for (const t of tools) {
    // Text aimed at the model that a person reviewing the tool wouldn't see or expect (hidden.js).
    for (const h of scanTool(t)) add(h.sev, t.name, `${h.where} ${h.msg}`);
    if (seen.has(t.name)) add('error', t.name, 'duplicate tool name');
    seen.add(t.name);
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(t.name)) add('warn', t.name, 'name should match [A-Za-z0-9_.-]{1,128}');
    if (!t.description) add('warn', t.name, 'missing description — models cannot tell when to use it');
    else if (t.description.length < 20) add('info', t.name, 'very short description');
    else if (t.description.length > BIG_DESCRIPTION_CHARS)
      add('warn', t.name, `description is ~${approxTokens(t.description.length)} tokens — it is sent with every request; move detail into parameter descriptions or docs`);
    const indent = t.description ? descriptionIndent(t.description) : 0;
    if (indent >= INDENT_MIN_CHARS && indent >= INDENT_MIN_SHARE * t.description.length)
      add('warn', t.name, `description carries ~${approxTokens(indent)} tokens of indentation (${Math.round((100 * indent) / t.description.length)}% of it), sent with every request — dedent the string (inspect.cleandoc or textwrap.dedent in Python, or trim each line)`);

    const s = t.inputSchema;
    if (!s || s.type !== 'object') { add('error', t.name, 'inputSchema.type must be "object"'); continue; }
    const props = s.properties ?? {};
    const names = Object.keys(props);
    for (const r of s.required ?? []) if (!(r in props)) add('error', t.name, `required "${r}" is not defined in properties`);
    // Without "required", a parameter with no default leaves the model guessing whether to send it.
    const unclear = Array.isArray(s.required) ? [] : names.filter((n) => props[n].default === undefined);
    if (unclear.length)
      add('info', t.name, unclear.length === 1
        ? `no "required" list — say whether "${unclear[0]}" is mandatory (use [] if nothing is)`
        : `no "required" list — say which of ${unclear.map((n) => `"${n}"`).join(', ')} are mandatory (use [] if none are)`);

    for (const [n, p] of Object.entries(props)) {
      if (!p.type && !p.enum && !p.anyOf && !p.oneOf && !p.$ref) add('warn', t.name, `property "${n}" has no type`);
      if (!p.description) add('info', t.name, `property "${n}" has no description`);
      const values = fixedValues(p);
      if (values) add('warn', t.name, `string param "${n}" lists fixed values (${values.map((v) => `"${v}"`).join(', ')}) — make it an enum so clients can validate it`);
      const typed = betterType(n, p);
      if (typed) add(typed.sev, t.name, `string param "${n}" looks like ${typed.what} — ${typed.fix}`);
      const missing = !values && !typed && missingExample(p);
      if (missing === 'enum') add('info', t.name, `enum "${n}" has no description or default — say what the values mean and which to pick when unsure`);
      else if (missing) add('info', t.name, `string param "${n}" has no example — add "examples", a default, or an "e.g." in its description`);
    }

    if (!t.annotations) add('info', t.name, 'no annotations (readOnly/destructive hints)');
    const doubt = readOnlyDoubt(t);
    if (doubt) add('warn', t.name, `${doubt} — clients call read-only tools without asking the user first; fix the name or the annotation`);
    if (t.outputSchema && t.outputSchema.type !== 'object') add('error', t.name, 'outputSchema.type must be "object"');
    if (isListish(t.name) && !names.some((n) => LIMIT_RE.test(n)))
      add('info', t.name, 'list/search-style tool with no limit or pagination parameter — output may be unbounded and flood the client\'s context');
  }

  // Naming conventions: flag tools that break the server's own majority style, else non-snake_case.
  const styles = tools.map((t) => ({ name: t.name, style: nameStyle(t.name) }));
  const counts = {};
  for (const { style } of styles) if (style !== 'single' && style !== 'other') counts[style] = (counts[style] ?? 0) + 1;
  const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const majority = ranked.length > 1 && ranked[0][1] > ranked[1][1] ? ranked[0][0] : null;
  for (const { name, style } of styles) {
    if (style === 'single' || style === 'snake' || style === 'other') continue;
    if (majority && style !== majority) add('warn', name, `name is ${STYLE_LABEL[style]} but most tools on this server are ${STYLE_LABEL[majority]} — pick one convention`);
    else add('info', name, `name is ${STYLE_LABEL[style]}, not snake_case — snake_case is the most common MCP tool naming convention`);
  }

  // The whole catalog is sent to the model on every request. A budget the user set replaces the fixed warning.
  const catalog = tools.reduce((n, t) => n + JSON.stringify(t).length, 0);
  const sized = budget.maxTokens !== undefined || budget.maxToolTokens !== undefined ? toolListSize(tools, budget.tokenizer) : undefined;
  const k = (n) => `${sized?.tokenizer ? '' : '~'}${n.toLocaleString('en-US')}`;
  const unit = sized?.tokenizer ? `${sized.tokenizer} tokens` : 'tokens';
  if (budget.maxTokens !== undefined && tools.length) {
    if (sized.tokens > budget.maxTokens) {
      const top = sized.tools.slice(0, 3).map((t) => `${t.name} ${k(t.tokens)}`).join(', ');
      add('error', sized.tools[0].name, `all ${tools.length} tool definitions add up to ${k(sized.tokens)} ${unit}, over the budget of ${budget.maxTokens.toLocaleString('en-US')}; largest: ${top}`);
    }
  } else if (catalog > BIG_CATALOG_CHARS && tools.length) {
    const largest = tools.reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a));
    add('warn', largest.name, `all ${tools.length} tool definitions add up to ~${approxTokens(catalog)} tokens, sent with every request; this is the largest (~${approxTokens(JSON.stringify(largest).length)})`);
  }

  if (budget.maxToolTokens !== undefined) {
    for (const t of sized.tools) {
      if (t.tokens > budget.maxToolTokens) add('error', t.name, `definition is ${k(t.tokens)} ${unit}, over the per-tool budget of ${budget.maxToolTokens.toLocaleString('en-US')}`);
    }
  }

  if (Array.isArray(budget.timeSensitive) && budget.timeSensitive.length) {
    for (const f of freshnessFindings(tools, budget.timeSensitive)) add(f.sev, f.target, f.msg);
  }

  // The same long parameter description pasted into many tools is sent once per tool, on every request.
  for (const r of repeatedParamDescriptions(tools)) {
    const names = [...new Set(r.params.map((p) => `"${p.param}"`))];
    const where = names.length === 1 ? `parameter ${names[0]}` : `parameters ${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''}`;
    add(r.extraChars >= REPEAT_WARN_EXTRA_CHARS ? 'warn' : 'info', r.params[0].tool,
      `${where} ${names.length === 1 ? 'has' : 'have'} the same ~${approxTokens(r.chars)}-token description in ${r.tools} tools, ~${approxTokens(r.extraChars)} tokens of repeats on every request — say it in full once and keep the other copies to a short line`);
  }

  // Tools a model could mix up.
  const similar = new Map();
  for (const { a, b, why } of confusablePairs(tools)) {
    add('warn', b, why === 'name'
      ? `name is very close to "${a}" — models may confuse them; make the names and descriptions say how they differ`
      : `description is nearly identical to "${a}"'s — models can't tell them apart; say what each is for`);
    similar.set(a, b).set(b, a);
  }

  // Descriptions that never say when NOT to use the tool. More important when a look-alike exists.
  for (const t of tools) {
    if (!t.description || t.description.length < 20 || NEGATIVE_GUIDANCE_RE.test(t.description)) continue;
    const twin = similar.get(t.name);
    add(twin ? 'warn' : 'info', t.name, twin
      ? `description doesn't say when not to use it (vs "${twin}") — e.g. "Use ${twin} instead when …"`
      : 'description doesn\'t say when not to use it — add a "Don\'t use for …" or "Use X instead when …" line');
  }

  // Runtime findings from calls made in this session.
  for (const [name, chars] of Object.entries(runtime.bigResults ?? {}))
    add('warn', name, `a call returned ~${approxTokens(chars)} tokens of output — cap it, paginate, or summarize (threshold ~${approxTokens(BIG_RESULT_CHARS)})`);
  for (const [name, msg] of Object.entries(runtime.hiddenInResults ?? {}))
    add('warn', name, `a call returned text that ${msg.replace(/^hides/, 'hid')}`);
  for (const [name, text] of Object.entries(runtime.badErrors ?? {}))
    add('warn', name, `returned isError with no useful message (${text ? `"${text}"` : 'empty'}) — say what went wrong and how to fix the call, so the model can recover`);

  const order = { error: 0, warn: 1, info: 2 };
  const toolOrder = new Map(tools.map((t, i) => [t.name, i]));
  return out.sort((a, b) => order[a.sev] - order[b.sev] || (toolOrder.get(a.target) ?? 0) - (toolOrder.get(b.target) ?? 0));
}

// The lint report as Markdown, for pasting into an issue or a pull request. Server names, tool names
// and messages come from the server, so table cells lose their pipes, newlines and backticks.
export function lintMarkdown(findings, { serverInfo, tools, size } = {}) {
  const cell = (s) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/`/g, "'");
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const n = (sev) => findings.filter((f) => f.sev === sev).length;
  const name = serverInfo?.name ? `${cell(serverInfo.name)}${serverInfo.version ? ` v${cell(serverInfo.version)}` : ''}` : 'MCP server';
  const out = [`### Lint report: ${name}`, ''];
  out.push(`${tools === undefined ? '' : `${count(tools, 'tool')} · `}${count(n('error'), 'error')}, ${count(n('warn'), 'warning')}, ${n('info')} info`, '');
  if (size) out.push(...Object.values(sizeLines(size)).map((l) => `- ${cell(l)}`), '');
  if (findings.length) {
    out.push('| Level | Tool | Finding |', '|---|---|---|');
    for (const f of findings) out.push(`| ${f.sev} | \`${cell(f.target)}\` | ${cell(f.msg)} |`);
  } else {
    out.push('No findings.');
  }
  out.push('', 'Checked with [MCP Master Tester](https://github.com/simplymanas/mcp-master-tester).');
  return out.join('\n');
}

// ---------------------------------------------------------------- size

/**
 * What a tool list is made of, in tokens. By default they are estimated (characters of compact JSON / 4,
 * as everywhere in lint). With a tokenizer ({ name, count(text) }) they are counted, and the total is
 * the count of all definitions together, the way the scorecard counts them.
 * Parameter descriptions count as part of the input schema, since that's where they are sent.
 * @returns {{ tokens: number, descriptions: number, inputSchemas: number, outputSchemas: number, other: number,
 *   tools: { name: string, tokens: number }[], params: number, paramsNoDescription: number, tokenizer?: string }}
 *   tools is largest first; tokenizer is the tokenizer's name when one counted.
 */
export function toolListSize(tools, tokenizer) {
  const json = (v) => (v === undefined ? '' : JSON.stringify(v));
  const tok = tokenizer ? (text) => (text ? tokenizer.count(text) : 0) : (text) => Math.round(text.length / 4);
  const parts = { all: [], desc: [], input: [], output: [] };
  let params = 0, paramsNoDescription = 0;
  const each = [];
  for (const t of tools) {
    const whole = json(t);
    parts.all.push(whole);
    parts.desc.push(typeof t.description === 'string' ? json(t.description) : '');
    parts.input.push(json(t.inputSchema));
    parts.output.push(json(t.outputSchema));
    each.push({ name: String(t.name), tokens: tok(whole) });
    const props = t.inputSchema?.properties;
    if (props && typeof props === 'object') {
      for (const p of Object.values(props)) {
        params++;
        if (!(p && typeof p === 'object' && p.description)) paramsNoDescription++;
      }
    }
  }
  each.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  const [tokens, descriptions, inputSchemas, outputSchemas] = [parts.all, parts.desc, parts.input, parts.output].map((l) => tok(l.join('')));
  return { tokens, descriptions, inputSchemas, outputSchemas, other: Math.max(0, tokens - descriptions - inputSchemas - outputSchemas),
    tools: each, params, paramsNoDescription, ...(tokenizer ? { tokenizer: tokenizer.name } : {}) };
}

// One line each for the size, the largest tools and the parameters, shared by the CLI and the web UI.
// Estimates carry a "~"; counts from a tokenizer name it instead.
export function sizeLines(size, { largest = 5 } = {}) {
  const k = (n) => `${size.tokenizer ? '' : '~'}${n.toLocaleString('en-US')}`;
  const parts = [`descriptions ${k(size.descriptions)}`, `input schemas ${k(size.inputSchemas)}`];
  if (size.outputSchemas) parts.push(`output schemas ${k(size.outputSchemas)}`);
  parts.push(`other ${k(size.other)}`);
  const lines = { size: `Tool list: ${k(size.tokens)} ${size.tokenizer ? `${size.tokenizer} ` : ''}tokens (${parts.join(', ')})` };
  if (size.tools.length > 1) lines.largest = `Largest: ${size.tools.slice(0, largest).map((t) => `${t.name} ${k(t.tokens)}`).join(', ')}`;
  if (size.params) lines.params = `Parameters: ${size.paramsNoDescription.toLocaleString('en-US')} of ${size.params.toLocaleString('en-US')} have no description`;
  return lines;
}

// ---------------------------------------------------------------- freshness

// A result's age can only be checked if the result says how old it is. MCP results carry no HTTP
// headers, so the time has to be in the payload, and only the output schema can promise it's there.
export const SOURCE_TIME_RE = /^(source_?(updated_?at|timestamp|time|date)|updated_?at|last_?(modified|updated)(_?at)?|as_?of|data_?(timestamp|as_?of)|valid_?at|observed_?at|effective_?at)$/i;
export const FETCHED_TIME_RE = /^(fetched|retrieved|queried|received)_?(at|time|timestamp)$/i;
// Fields that usually go stale, for the hint about tools nobody listed.
const STALE_FIELD_RE = /^(price|prices|unit_?price|amount|balance|rate|rates|fx_?rate|quote|quotes|bid|ask|stock|in_?stock|inventory|availability|available|status|order_?status|eta|fare|fee|fees)$/i;

const canBeNull = (s) => !s || typeof s !== 'object' || s.nullable === true
  || (Array.isArray(s.type) ? s.type.includes('null') : s.type === 'null')
  || [s.anyOf, s.oneOf].some((list) => Array.isArray(list) && list.some((x) => x?.type === 'null'));

// Every object property in a schema, with whether its parent requires it: [{ name, schema, required, path }].
function schemaProperties(schema, path = '', out = [], depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 6) return out;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [name, sub] of Object.entries(schema.properties ?? {})) {
    out.push({ name, schema: sub, required: required.has(name), path: path ? `${path}.${name}` : name });
    schemaProperties(sub, path ? `${path}.${name}` : name, out, depth + 1);
  }
  if (schema.items) schemaProperties(schema.items, `${path}[]`, out, depth + 1);
  for (const key of ['anyOf', 'oneOf', 'allOf']) for (const sub of Array.isArray(schema[key]) ? schema[key] : []) schemaProperties(sub, path, out, depth + 1);
  return out;
}

/**
 * Checks that each time-sensitive tool's output schema promises the result's age.
 * error: a listed tool doesn't exist, has no output schema, or its schema has no source timestamp
 *        that is required and can't be null. A missing source time must read as stale, not current.
 * warn:  no fetched-at time (when this copy was read), which tells a cached result from a fresh one.
 * info:  a tool that isn't listed but returns fields that usually go stale (price, status, stock...):
 *        an unlisted tool is treated as timeless, so a forgotten one slips through.
 * @param {object[]} tools
 * @param {string[]} names  the time-sensitive tools
 */
export function freshnessFindings(tools, names) {
  const out = [];
  const listed = new Set(names);
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of listed) {
    const t = byName.get(name);
    if (!t) { out.push({ sev: 'error', target: name, msg: 'is listed as time-sensitive, but the server has no tool by that name' }); continue; }
    if (!t.outputSchema || typeof t.outputSchema !== 'object') {
      out.push({ sev: 'error', target: name, msg: 'is time-sensitive but has no outputSchema, so nothing promises the result says how old it is — declare one with a required source timestamp, such as "source_updated_at"' });
      continue;
    }
    const props = schemaProperties(t.outputSchema);
    const source = props.filter((p) => SOURCE_TIME_RE.test(p.name));
    const good = source.find((p) => p.required && !canBeNull(p.schema));
    if (!source.length) {
      out.push({ sev: 'error', target: name, msg: 'is time-sensitive but its outputSchema has no source timestamp (when the source last changed the data, such as "source_updated_at" or "as_of"), so a stale result looks current' });
    } else if (!good) {
      const p = source[0];
      out.push({ sev: 'error', target: name, msg: `output field "${p.path}" ${!p.required ? 'is optional' : 'can be null'}, so a result without its source time still passes — make it required and non-null, and have the tool fail rather than leave it out` });
    }
    if (!props.some((p) => FETCHED_TIME_RE.test(p.name))) {
      out.push({ sev: 'warn', target: name, msg: 'outputSchema has no fetched-at time (such as "fetched_at"), so a cached copy can\'t be told from a fresh read' });
    }
  }
  for (const t of tools) {
    if (listed.has(t.name) || !t.outputSchema) continue;
    const stale = schemaProperties(t.outputSchema).find((p) => STALE_FIELD_RE.test(p.name));
    if (stale) out.push({ sev: 'info', target: t.name, msg: `returns "${stale.path}", which usually goes stale, but isn't listed as time-sensitive; an unlisted tool's results are treated as timeless — list it, or leave it out on purpose` });
  }
  return out;
}

// ---------------------------------------------------------------- descriptions

// Characters of indentation a dedent would remove, the way Python's inspect.cleandoc does: leading
// whitespace on the first line, the margin shared by the other non-blank lines, and whitespace-only
// lines. Indentation beyond the shared margin (a nested list, a code sample) is kept, so it isn't
// counted. This catches multi-line strings indented to match the source code around them.
export function descriptionIndent(text) {
  const [first, ...rest] = text.split('\n');
  const lead = (l) => l.match(/^[ \t]*/)[0].length;
  const lines = rest.filter((l) => l.trim());
  const margin = lines.length ? Math.min(...lines.map(lead)) : 0;
  return lead(first) + rest.reduce((n, l) => n + (l.trim() ? margin : l.length), 0);
}

// ---------------------------------------------------------------- results

// Characters a tool result puts into a model's context. structuredContent usually repeats the text
// content (the spec asks servers to send both), so count whichever is larger rather than the sum.
export function resultChars(res) {
  return resultSize(res, (s) => s.length);
}

// Measure each text block and the compact structured output in the same units.
export function resultSize(res, measure) {
  if (!res) return 0;
  let text = 0;
  for (const c of res.content ?? []) {
    if (c.type === 'text') text += measure(c.text ?? '');
    else if (c.type === 'resource') text += measure(c.resource?.text ?? '');
  }
  const structured = res.structuredContent === undefined ? 0 : measure(JSON.stringify(res.structuredContent));
  return Math.max(text, structured);
}

// The problems in an outputSchema error, one per entry, from the message the SDK (and server.js)
// builds around Ajv's text: "data/celsius must be number, data must have required property 'city'"
// becomes ["celsius: must be number", "must have required property 'city'"].
export function outputSchemaProblems(message) {
  if (/did not return structured content/.test(message)) return ['The tool declares an outputSchema but returned no structuredContent.'];
  const detail = message.replace(/^.*?output schema: /, '');
  return detail.split(/, (?=data\b)/).map((p) => {
    const m = /^data(\S*) (.*)$/.exec(p);
    return m ? (m[1] ? `${m[1].replace(/^\//, '')}: ${m[2]}` : m[2]) : p;
  });
}

const GENERIC_ERROR_RE = /^(error|errored|failed|failure|fail|internal( server)? error|unknown error|an error occurred|something went wrong|exception|undefined|null|none|\[object object\]|bad request|invalid( input| request| arguments?)?|not ok|false|-?1)[.!]?$/i;

// For an isError result whose text doesn't help a model fix the call, returns that text ('' when
// there is none); otherwise null.
export function unhelpfulError(res) {
  if (!res?.isError) return null;
  const text = (res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join(' ').replace(/\s+/g, ' ').trim();
  const bare = text.replace(/^(mcp )?error( -?\d+)?:\s*/i, '');
  if (bare.length < 12 || GENERIC_ERROR_RE.test(bare)) return text.slice(0, 60);
  return null;
}

// True when structuredContent is one string field that just repeats the text output, e.g. {"result": "<text>"}.
// That gives clients no fields to work with; Python FastMCP produces it when a tool returns a str.
export function wrapsTextOnly(res) {
  const sc = res?.structuredContent;
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return false;
  const vals = Object.values(sc);
  if (vals.length !== 1 || typeof vals[0] !== 'string') return false;
  const norm = (t) => t.replace(/\s+/g, ' ').trim();
  const text = norm((res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'));
  return text !== '' && norm(vals[0]) === text;
}

// ---------------------------------------------------------------- read-only claims

// readOnlyHint is the server describing itself, and clients act on it: they call read-only tools without
// asking. These verbs in a tool's name say it changes something. Only words that are plainly verbs are
// listed: "order", "book", "charge" and the like are left out because they are just as often nouns
// (order_status), so the check catches careless labels, not every mislabelled tool.
const WRITE_VERBS = new Set(['create', 'add', 'insert', 'update', 'edit', 'modify', 'patch', 'write', 'save', 'delete', 'remove', 'drop',
  'destroy', 'purge', 'clear', 'reset', 'cancel', 'revoke', 'send', 'publish', 'submit', 'upload', 'import', 'move', 'rename', 'restore',
  'approve', 'reject', 'assign', 'pay', 'deploy', 'kill', 'terminate', 'enable', 'disable', 'activate', 'deactivate', 'register',
  'unregister', 'subscribe', 'unsubscribe', 'grant', 'invite', 'ban', 'install', 'uninstall', 'wipe', 'truncate', 'overwrite', 'replace',
  'append', 'upsert', 'erase', 'buy', 'sell', 'withdraw', 'liquidate', 'amend', 'halt', 'retire', 'notify', 'toggle', 'increment', 'decrement']);
// Verbs only when they lead the name. At the end they are nouns: data_set, blog_post, market_close, market_place.
const WRITE_VERBS_FIRST_ONLY = new Set(['set', 'put', 'post', 'close', 'place']);
const READ_FIRST_WORDS = new Set(['get', 'list', 'read', 'find', 'search', 'fetch', 'query', 'show', 'describe', 'view', 'check', 'count',
  'lookup', 'is', 'has', 'can', 'validate', 'verify', 'preview', 'estimate', 'dry', 'simulate', 'explain', 'compare', 'diff']);

// The word in a tool name that says the tool changes something: "cancel" in cancel_booking or
// booking_cancel. Null for names that read as a lookup (get_update_status, validate_delete).
export function writeVerb(name) {
  const words = nameWords(name);
  const first = words[0];
  const last = words[words.length - 1];
  if (WRITE_VERBS.has(first) || WRITE_VERBS_FIRST_ONLY.has(first)) return first;
  if (words.length > 1 && !READ_FIRST_WORDS.has(first) && WRITE_VERBS.has(last)) return last;
  return null;
}

// Why a tool's readOnlyHint: true shouldn't be taken at its word, or null when nothing contradicts it
// (or the tool isn't marked read-only at all). Shared by the lint rule and the smoke test.
export function readOnlyDoubt(tool) {
  if (tool?.annotations?.readOnlyHint !== true) return null;
  if (tool.annotations.destructiveHint === true) return 'marked read-only and destructive at the same time';
  const verb = writeVerb(tool.name);
  return verb ? `marked read-only, but "${verb}" in its name suggests it changes something` : null;
}

// ---------------------------------------------------------------- helpers

const NEGATIVE_GUIDANCE_RE = /\b(do not|don'?t|never|avoid|not (for|to be used|intended|suitable|meant)|instead|rather than|unless|only (use|when|for|if)|prefer\b)/i;
const LIMIT_RE = /^(limit|max|max_?(results|items|count|tokens|length|lines|rows)|page|page_?size|per_?page|cursor|offset|top_?k|count|first|last|size|n)$/i;
const LIST_VERBS = new Set(['list', 'search', 'query', 'find', 'browse', 'scan', 'dump', 'export', 'grep', 'tail']);
const LIST_NOUNS = new Set(['logs', 'history', 'all']);
const STYLE_LABEL = { snake: 'snake_case', kebab: 'kebab-case', camel: 'camelCase', pascal: 'PascalCase', dotted: 'dot.separated', mixed: 'a mix of styles' };

// Split snake_case, kebab-case, dotted and camelCase names into lowercase words.
export const nameWords = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function nameStyle(name) {
  if (/^[a-z][a-z0-9]*$/.test(name)) return 'single';
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(name)) return 'snake';
  if (/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(name)) return 'kebab';
  if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]*)+$/.test(name)) return 'camel';
  if (/^([A-Z][a-z0-9]*){2,}$/.test(name)) return 'pascal';
  if (/^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/.test(name)) return 'dotted';
  if (/^[A-Za-z0-9_.-]+$/.test(name) && /[_.-]/.test(name) && /[A-Z_.-]/.test(name)) return 'mixed';
  return 'other';
}

// Tools that return a collection: the leading verb lists/searches (search_logs, listUsers), or the
// name asks for everything (get_all_users, read_logs). "simulate-research-query" is not one.
export function isListish(name) {
  const w = nameWords(name);
  return LIST_VERBS.has(w[0]) || w.some((x) => LIST_NOUNS.has(x));
}

const isStringSchema = (s) => s.type === 'string' || (Array.isArray(s.type) && s.type.includes('string'));

// "enum" or "string" when a string-ish parameter gives the model nothing concrete to imitate, else null.
export function missingExample(p) {
  const s = p.type === 'array' && p.items ? p.items : p;
  const hasEnum = Array.isArray(s.enum);
  if (!hasEnum && !isStringSchema(s)) return null;
  if (s.const !== undefined || (!hasEnum && (s.format || s.pattern))) return null; // shape already pinned down
  if (p.examples?.length || s.examples?.length || p.default !== undefined || s.default !== undefined) return null;
  const desc = `${p.description ?? ''} ${s === p ? '' : s.description ?? ''}`;
  if (/\b(e\.g\.|eg:|example|for instance|such as|like ["'`])|["'`][^"'`]+["'`]/i.test(desc)) return null;
  if (hasEnum) return s.enum.length > 1 && !desc.trim() ? 'enum' : null; // an enum with a description explaining it is fine
  return 'string';
}

// The values of a free-form string whose description spells out a closed set ("one of 'asc' or
// 'desc'", "Sort order: asc|desc"), or null.
export function fixedValues(p) {
  if (!isStringSchema(p) || p.enum || p.const !== undefined || p.format || p.pattern) return null;
  const d = p.description ?? '';
  const piped = d.match(/(?:^|[\s(:])([a-z0-9_-]{1,24}(?:\s*\|\s*[a-z0-9_-]{1,24}){1,9})(?=$|[\s).,;])/i);
  if (piped) return piped[1].split('|').map((v) => v.trim());
  const listed = d.match(/\b(?:one of|either|must be|should be|can be|valid values?(?: are)?|allowed values?(?: are)?|possible values?(?: are)?|options?(?: are)?|accepts?)\s*(?::\s*)?((?:["'`][^"'`\s]{1,24}["'`](?:(?:\s*(?:,|or|and|\/))+\s*)?){2,10})/i);
  if (listed) return [...listed[1].matchAll(/["'`]([^"'`\s]{1,24})["'`]/g)].map((m) => m[1]);
  return null;
}

// For a string parameter whose name implies a stronger type, what to use instead; otherwise null.
export function betterType(name, p) {
  if (!isStringSchema(p) || p.enum || p.const !== undefined || p.format || p.pattern) return null;
  if (Array.isArray(p.type) && p.type.length > 1) return null; // already a union on purpose
  const w = nameWords(name);
  const last = w[w.length - 1];
  if (['is', 'has', 'should', 'can', 'enable', 'disable', 'include', 'allow', 'use'].includes(w[0]) && w.length > 1
      || ['enabled', 'disabled', 'flag', 'recursive', 'verbose', 'force'].includes(last)
      || /["'`]?\btrue\b["'`]?\s*(or|\/|\|)\s*["'`]?\bfalse\b|\bfalse\b["'`]?\s*(or|\/|\|)\s*["'`]?\btrue\b/i.test(p.description ?? ''))
    return { sev: 'warn', what: 'a boolean', fix: 'use "type": "boolean" so models don\'t send "yes", "1" or "True"' };
  // Last word only, and only words that are numeric in practice ("phone_number" and "last" stay strings).
  if (['count', 'limit', 'offset', 'max', 'min', 'port', 'timeout', 'retries', 'age', 'year', 'days', 'hours', 'minutes', 'seconds', 'ms', 'quantity', 'qty', 'amount', 'k'].includes(last))
    return { sev: 'warn', what: 'a number', fix: 'use "type": "integer" or "number" (with minimum/maximum) instead of a string' };
  if (['at', 'date', 'since', 'until', 'before', 'after', 'timestamp', 'time', 'datetime', 'deadline'].includes(last))
    return { sev: 'info', what: 'a date or time', fix: 'add "format": "date-time" (or "date") so models send ISO 8601' };
  if (['url', 'uri', 'link', 'href', 'endpoint', 'webhook'].includes(last))
    return { sev: 'info', what: 'a URL', fix: 'add "format": "uri"' };
  if (last === 'email')
    return { sev: 'info', what: 'an email address', fix: 'add "format": "email"' };
  return null;
}

// Parameter descriptions repeated word for word across tools, at any depth of the input schemas.
// Whitespace differences don't count. Only long descriptions on several tools are reported, and only
// when the copies beyond the first add up to enough to matter, so a short "The user ID" is left alone.
// @returns {{ text: string, chars: number, tools: number, extraChars: number, params: { tool: string, param: string }[] }[]}
//   largest extraChars first
export function repeatedParamDescriptions(tools) {
  const groups = new Map();
  const visit = (tool, node, path, depth) => {
    if (!node || typeof node !== 'object' || depth > 20) return;
    if (node.properties && typeof node.properties === 'object') {
      for (const [n, p] of Object.entries(node.properties)) {
        if (!p || typeof p !== 'object') continue;
        const param = path ? `${path}.${n}` : n;
        if (typeof p.description === 'string') {
          const text = p.description.trim().replace(/\s+/g, ' ');
          if (text.length >= REPEAT_MIN_CHARS) {
            if (!groups.has(text)) groups.set(text, []);
            groups.get(text).push({ tool: String(tool), param });
          }
        }
        visit(tool, p, param, depth + 1);
      }
    }
    for (const k of ['items', 'additionalProperties']) if (node[k] && typeof node[k] === 'object') visit(tool, node[k], path, depth + 1);
    for (const k of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(node[k])) for (const x of node[k]) visit(tool, x, path, depth + 1);
    for (const k of ['$defs', 'definitions']) if (node[k] && typeof node[k] === 'object') for (const x of Object.values(node[k])) visit(tool, x, path, depth + 1);
  };
  for (const t of tools) visit(t.name, t.inputSchema, '', 0);
  const out = [];
  for (const [text, params] of groups) {
    const toolCount = new Set(params.map((p) => p.tool)).size;
    const extraChars = text.length * (params.length - 1);
    if (toolCount >= REPEAT_MIN_TOOLS && extraChars >= REPEAT_MIN_EXTRA_CHARS) out.push({ text, chars: text.length, tools: toolCount, extraChars, params });
  }
  return out.sort((a, b) => b.extraChars - a.extraChars);
}

// Pairs of tools a model could mix up:
//   name: same words once plurals, word order, casing and filler words are ignored (get_user / getUsers),
//         or names sharing a word whose descriptions are similar
//   description: descriptions nearly identical, whatever the names
export function confusablePairs(tools) {
  const stem = (w) => w.replace(/ies$/, 'y').replace(/(?<=[^s])s$/, '');
  const words = (text, stop) => new Set(nameWords(text ?? '').filter((w) => !stop.has(w)).map(stem));
  const FILLER = new Set(['get', 'the', 'a', 'an', 'all', 'by', 'of', 'for', 'tool', 'do', 'run']);
  const STOP = new Set([...FILLER, 'and', 'or', 'to', 'in', 'on', 'with', 'from', 'is', 'it', 'this', 'that', 'be', 'as', 'at', 'use', 'return', 'given']);
  const jaccard = (a, b) => { const shared = [...a].filter((w) => b.has(w)).length; const union = new Set([...a, ...b]).size; return union ? shared / union : 0; };
  const info = tools.map((t) => ({ name: t.name, nw: words(t.name, FILLER), dw: words(t.description, STOP) }));
  // Words most tools share can't tell tools apart, so they mustn't make two tools look alike: a prefix in every
  // name ("API-"), or a template in at least half the descriptions ("Error Responses: 400", "Commands for managing …").
  // With only two tools every word looks shared, so this starts at three.
  if (info.length >= 3) {
    for (const [key, share] of [['nw', 1], ['dw', 0.5]]) {
      const count = new Map();
      for (const t of info) for (const w of t[key]) count.set(w, (count.get(w) ?? 0) + 1);
      const common = [...count].filter(([, n]) => n >= Math.max(2, share * info.length)).map(([w]) => w);
      for (const t of info) for (const w of common) t[key].delete(w);
    }
  }
  const pairs = [];
  for (let i = 0; i < info.length; i++) {
    for (let j = i + 1; j < info.length; j++) {
      const [a, b] = [info[i], info[j]];
      const nameSim = jaccard(a.nw, b.nw);
      const descSim = a.dw.size >= 4 && b.dw.size >= 4 ? jaccard(a.dw, b.dw) : 0;
      if ((a.nw.size > 0 && nameSim === 1) || (nameSim > 0 && descSim >= 0.6)) pairs.push({ a: a.name, b: b.name, why: 'name' });
      else if (descSim >= 0.8) pairs.push({ a: a.name, b: b.name, why: 'description' });
    }
  }
  return pairs;
}
