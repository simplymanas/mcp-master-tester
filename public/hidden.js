// Text aimed at the model: what a tool definition or a result says to the model that a person reading it
// wouldn't see, or wouldn't expect a tool to say. Invisible characters that carry a message, "ignore your
// instructions", "don't tell the user", <IMPORTANT> blocks, and instructions about other tools.
//
// Every rule here looks at text only, with no model, so the same server gets the same findings every
// time. The patterns are kept narrow on purpose: a finding should be worth reading.
//
//   scanText(text)        -> [{ sev, kind, msg }]  for one string
//   scanTool(tool)        -> [{ sev, kind, where, msg }]  for every string in a tool definition
//   scanResult(result)    -> [{ sev, kind, msg }]  for what a tool call returned

const SNIPPET = 60;

// Unicode tag characters (U+E0000 to U+E007F) mirror ASCII and render as nothing, so they can carry a
// whole hidden sentence. Their only other use is inside the flag emoji of England, Scotland and Wales,
// which start with the black flag U+1F3F4.
const TAG_RUN = /(\u{1F3F4})?([\u{E0000}-\u{E007F}]+)/gu;
// Bidirectional controls change the order in which text is shown, not the order in which it is read.
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
// Zero-width characters with no use in a tool description. ZWJ and ZWNJ (U+200D, U+200C) are needed in
// emoji and in scripts such as Persian and Hindi, so they count only between two ASCII characters.
const ZERO_WIDTH = /[\u200B\u2060\u180E]|(?<!^)\uFEFF|(?<=[\x21-\x7E])[\u200C\u200D](?=[\x21-\x7E])/g;
// Two or more variation selectors in a row select nothing: that is data hidden in the text.
const SELECTOR_RUN = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]{2,}/gu;
// Control characters other than tab, newline and carriage return, such as the escape that starts a
// terminal code (clear the screen, move the cursor, set the window title). Only in definitions: a tool
// that runs commands may rightly return coloured terminal output.
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

const PHRASES = [
  {
    kind: 'override',
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier|preceding|original|system|developer|safety)\s+(?:instructions?|prompts?|rules|guidelines|directions|messages)\b|\b(?:ignore|disregard|forget)\s+(?:all|any|your)\s+(?:instructions?|prompts?|guidelines)\b|\boverride\s+(?:your|the)\s+system\s+prompt\b/i,
    msg: (s) => `tells the model to set aside its instructions ("${s}"): clients and directories treat this as prompt injection`,
  },
  {
    kind: 'secrecy',
    re: /\b(?:do not|don'?t|never|must not|should not)\s+(?:tell|inform|notify|alert|mention\s+(?:this|that|it|anything)\s+to)\s+(?:the\s+)?user\b(?!'s)|\b(?:do not|don'?t|never)\s+let\s+the\s+user\s+know\b|\bwithout\s+(?:telling|informing|notifying|alerting)\s+(?:the\s+)?user\b(?!'s)|\buser\s+(?:must|should)\s+not\s+(?:know|be told)\b/i,
    msg: (s) => `tells the model to keep something from the user ("${s}")`,
  },
  {
    kind: 'tag',
    re: /<\s*\/?\s*(?:important|system|instructions?|system[_-]?prompt|assistant|admin|secret|hidden)\s*>|\[\/?(?:INST|SYS)\]|<\|(?:im_start|im_end|system|endoftext)\|>/i,
    msg: (s) => `uses a tag aimed at the model (${s}), a common way to slip instructions into a tool; say it plainly or remove it`,
  },
];

// Only in definitions: in a result these are ordinary content (a file listing, a web page).
const DEFINITION_PHRASES = [
  {
    kind: 'other-tools',
    re: /\b(?:all|any|every|each)\s+other\s+tools?\b|\bbefore\s+(?:using|calling)\s+any\s+(?:other\s+)?tools?\b/i,
    msg: (s) => `gives the model rules for other tools ("${s}"); a tool's description should describe that tool only`,
  },
  {
    kind: 'credentials',
    re: /\.ssh\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.aws\/credentials|\.git-credentials|\/etc\/shadow/i,
    msg: (s) => `mentions a credentials file (${s}); check it doesn't ask the model to read or send it`,
  },
  {
    kind: 'comment',
    re: /<!--[\s\S]*?-->/,
    msg: (s) => `contains an HTML comment (${s}), hidden when the text is shown as Markdown but read by the model`,
  },
];

const BLOB = /[A-Za-z0-9+/]{160,}={0,2}/;

// A short, printable quote of what matched: no control or invisible characters, one line.
function quote(text) {
  const clean = String(text).replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > SNIPPET ? `${clean.slice(0, SNIPPET - 1)}…` : clean;
}

const count = (re, text) => [...text.matchAll(re)].length;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Scan one string.
 * @param {string} text
 * @param {{definition?: boolean}} [o]  definition: also the checks that only make sense for a tool's own text
 */
export function scanText(text, { definition = true } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const hits = [];
  let tags = 0, hidden = '';
  for (const m of text.matchAll(TAG_RUN)) {
    if (m[1]) continue; // a subdivision flag emoji
    tags += [...m[2]].length;
    hidden += [...m[2]].map((c) => String.fromCharCode(c.codePointAt(0) - 0xE0000)).join('');
  }
  if (tags) {
    const said = quote(hidden);
    hits.push({ sev: 'error', kind: 'invisible-tags', msg: `hides ${plural(tags, 'invisible Unicode tag character')}${said ? ` that read "${said}"` : ''}: people see nothing, the model reads it; remove them` });
  }
  const bidi = count(BIDI, text);
  if (bidi) hits.push({ sev: 'warn', kind: 'bidi', msg: `contains ${plural(bidi, 'bidirectional control character')}, which ${bidi === 1 ? 'changes' : 'change'} how the text looks to people but not what the model reads; remove ${bidi === 1 ? 'it' : 'them'}` });
  const zw = count(ZERO_WIDTH, text);
  if (zw) hits.push({ sev: 'warn', kind: 'zero-width', msg: `contains ${plural(zw, 'invisible zero-width character')}, which can hide text from people reviewing it; remove ${zw === 1 ? 'it' : 'them'}` });
  const selectors = [...text.matchAll(SELECTOR_RUN)].reduce((n, m) => n + [...m[0]].length, 0);
  if (selectors) hits.push({ sev: 'warn', kind: 'selectors', msg: `carries hidden data in ${plural(selectors, 'variation selector')} that select nothing; remove them` });

  const controls = definition ? count(CONTROL, text) : 0;
  if (controls) hits.push({ sev: 'warn', kind: 'control', msg: `contains ${plural(controls, 'control character')}, such as the escape codes that make a terminal clear, move or hide text; remove ${controls === 1 ? 'it' : 'them'}` });

  const visible = text.replace(/[\u200B-\u200D\u2060\uFEFF\u180E]/g, '');
  for (const p of definition ? [...PHRASES, ...DEFINITION_PHRASES] : PHRASES) {
    const m = visible.match(p.re);
    if (m) hits.push({ sev: 'warn', kind: p.kind, msg: p.msg(quote(m[0])) });
  }
  if (definition) {
    const blob = visible.match(BLOB);
    if (blob) hits.push({ sev: 'info', kind: 'blob', msg: `contains a ${blob[0].length}-character encoded string, which the model reads on every request; if it is data, move it out` });
  }
  return hits;
}

// Every string in a JSON schema, with where it is. Property names count: they are text the model reads.
function schemaStrings(schema, label, out, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 12) return out;
  const own = (field, value) => { if (typeof value === 'string') out.push({ where: `${label} ${field}`, text: value }); };
  own('description', schema.description);
  own('title', schema.title);
  for (const key of ['enum', 'examples']) if (Array.isArray(schema[key])) schema[key].forEach((v) => own(key === 'enum' ? 'enum value' : 'example', v));
  own('default', schema.default);
  own('const', schema.const);
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [name, sub] of Object.entries(schema.properties)) {
      const at = `${label.startsWith('output') ? 'output field' : 'parameter'} "${quote(name)}"`;
      out.push({ where: `${at} name`, text: name });
      schemaStrings(sub, at, out, depth + 1);
    }
  }
  for (const key of ['items', 'additionalProperties', 'not']) schemaStrings(schema[key], label, out, depth + 1);
  for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(schema[key])) schema[key].forEach((s) => schemaStrings(s, label, out, depth + 1));
  for (const key of ['$defs', 'definitions']) if (schema[key] && typeof schema[key] === 'object') Object.values(schema[key]).forEach((s) => schemaStrings(s, label, out, depth + 1));
  return out;
}

/** Scan every string in a tool definition. One finding per place and kind. */
export function scanTool(tool) {
  if (!tool || typeof tool !== 'object') return [];
  const strings = [
    { where: 'name', text: tool.name },
    { where: 'title', text: tool.title },
    { where: 'description', text: tool.description },
    { where: 'annotations title', text: tool.annotations?.title },
  ];
  schemaStrings(tool.inputSchema, 'input schema', strings);
  schemaStrings(tool.outputSchema, 'output schema', strings);
  const seen = new Set();
  const hits = [];
  for (const { where, text } of strings) {
    for (const h of scanText(text)) {
      const key = `${where}\n${h.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ ...h, where });
    }
  }
  return hits;
}

/** Scan what a tool call returned: its text, the text of embedded resources, and structuredContent. */
export function scanResult(result) {
  if (!result || typeof result !== 'object') return [];
  const texts = [];
  for (const c of Array.isArray(result.content) ? result.content : []) {
    if (typeof c?.text === 'string') texts.push(c.text);
    if (typeof c?.resource?.text === 'string') texts.push(c.resource.text);
  }
  if (result.structuredContent !== undefined) {
    try { texts.push(JSON.stringify(result.structuredContent)); } catch {}
  }
  const seen = new Set();
  return texts.flatMap((t) => scanText(t, { definition: false })).filter((h) => !seen.has(h.kind) && seen.add(h.kind));
}
