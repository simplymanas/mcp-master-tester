// MCP Master Tester — UI
// Author: @simplymanas

import { fixPrompt, recheckCommand } from './prompt.js';
import { lintTools, resultChars, unhelpfulError, wrapsTextOnly, readOnlyDoubt, outputSchemaProblems, lintMarkdown, toolListSize, sizeLines, BIG_RESULT_CHARS, approxTokens } from './lint.js';
import { scanResult } from './hidden.js';
import { esc, SECRET_RE, formFields } from './forms.js';
import { planSmoke, runSmoke, countSmoke } from './smoke.js';
import { profilesFromConfig } from './config-import.js';
import { PROTOCOL_VERSIONS } from './protocol.js';
import { newStats, recordEvent, summarize, readRecording, CONTEXT_WINDOW } from './stats.js';

const $ = (sel) => document.querySelector(sel);

// One smoke-test run. `all` and `timeout` are the user's settings; the rest describes the run.
const newSmoke = (keep = {}) => ({ results: [], total: 0, running: false, ran: false, all: keep.all ?? false, timeout: keep.timeout ?? 30000 });

const state = {
  transport: 'stdio',
  env: [],
  headers: [],
  bearerRequired: false,
  session: null,
  events: null,
  tools: [], resources: [], templates: [], prompts: [], lint: [],
  smoke: newSmoke(),
  tab: 'tools',
  selected: null,         // key of selected item in current tab
  rawMode: false,
  draft: null,            // argument values shown in the current form
  results: {},            // itemKey -> last response
  history: {},            // itemKey -> [{args, ok, ms, ts, traceId}]
  trace: true,            // send a trace id in _meta with each tool call
  bigResults: {},         // tool name -> largest oversized result seen this session (chars), for lint
  badErrors: {},          // tool name -> text of an isError result with no useful message, for lint
  hiddenInResults: {},    // tool name -> what a result said to the model that a person wouldn't see (hidden.js), for lint
  pending: new Map(),     // rpc correlation for latency
  stats: newStats(),      // what this session's traffic says about tool use (Stats tab)
  recording: null,        // a recording opened in the Stats tab: { name, rec }, read in the browser only
  recordingError: null,   // why the last file opened there couldn't be shown
  logFilters: { rpc: true, stderr: true, log: true },
};

// ---------------------------------------------------------------- API

async function api(path, body, method = 'POST') {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw Object.assign(new Error(json.error), json);
  return json;
}

function sessionApi(path, body) {
  if (!state.session) return Promise.reject(Object.assign(new Error('Not connected'), { ok: false, ms: 0 }));
  return api(`/sessions/${state.session.id}${path}`, body ?? {});
}

async function listAll(path, key) {
  const items = [];
  let cursor;
  do {
    const { result } = await sessionApi(path, cursor ? { cursor } : {});
    items.push(...result[key]);
    cursor = result.nextCursor;
  } while (cursor);
  return items;
}

// ---------------------------------------------------------------- connection form

function kvRowHtml(kind, row, i) {
  return `<div class="kv-row" data-kind="${kind}" data-i="${i}">
    <input data-f="key" value="${esc(row.key)}" placeholder="${kind === 'env' ? 'NAME' : 'Header'}" spellcheck="false" />
    <input data-f="value" type="${row.secret ? 'password' : 'text'}" value="${esc(row.value)}" placeholder="value" spellcheck="false" autocomplete="off" />
    <button data-act="secret" class="${row.secret ? 'on' : ''}" title="Treat as secret (masked, never saved)">🔒</button>
    <button data-act="del" title="Remove">✕</button>
  </div>`;
}

function renderKv() {
  $('#envRows').innerHTML = state.env.map((r, i) => kvRowHtml('env', r, i)).join('');
  $('#headerRows').innerHTML = state.headers.map((r, i) => kvRowHtml('headers', r, i)).join('');
}

function setTransport(t) {
  state.transport = t;
  document.querySelectorAll('#transportSeg button').forEach((b) => b.classList.toggle('active', b.dataset.t === t));
  $('#stdioFields').hidden = t !== 'stdio';
  $('#httpFields').hidden = t === 'stdio';
}

function splitArgs(str) {
  return [...str.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

const kvToObject = (rows) => Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));

function buildConfig() {
  const protocol = $('#protocol').value;
  if (state.transport === 'stdio') {
    return { transport: 'stdio', command: $('#command').value.trim(), args: splitArgs($('#args').value), cwd: $('#cwd').value.trim(), env: kvToObject(state.env), protocol };
  }
  const headers = kvToObject(state.headers);
  const bearer = $('#bearer').value.trim();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  return { transport: state.transport, url: $('#url').value.trim(), headers, protocol, discoverOAuth: $('#discoverOAuth').checked };
}

$('#protocol').innerHTML = ['auto', ...PROTOCOL_VERSIONS].map((v) => `<option value="${v}">${v === 'auto' ? 'auto (newest the server knows)' : v}</option>`).join('');

// Ask the user for every secret that is declared but empty.
async function ensureSecrets() {
  const missing = [];
  const rows = state.transport === 'stdio' ? state.env : state.headers;
  rows.forEach((r) => { if (r.secret && r.key.trim() && !r.value) missing.push({ label: r.key, row: r }); });
  if (state.transport !== 'stdio' && state.bearerRequired && !$('#bearer').value) missing.push({ label: 'Bearer token', bearer: true });
  if (!missing.length) return true;

  return openModal(`
    <h3>Secrets required</h3>
    <p class="hint">This profile needs values that are never stored. They stay in memory for this tab only.</p>
    ${missing.map((m, i) => `<label>${esc(m.label)}<input name="s${i}" type="password" required autocomplete="off" /></label>`).join('')}
    <div class="actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Connect</button></div>`,
  (action, form) => {
    if (action !== 'ok') return false;
    missing.forEach((m, i) => {
      const v = form.elements[`s${i}`].value;
      if (m.bearer) $('#bearer').value = v; else m.row.value = v;
    });
    renderKv();
    return true;
  });
}

// Only one connect runs at a time; a second click while one is in flight is ignored,
// otherwise both POSTs spawn a server and the first session is orphaned (process left running).
let connecting = false;

async function connect() {
  if (connecting) return;
  connecting = true;
  try {
    if (!(await ensureSecrets())) return;
    if (state.session) await disconnect();
    const config = buildConfig();
    setStatus('connecting');
    $('#connectError').hidden = true;
    try {
      const { result } = await api('/sessions', config);
      state.session = { ...result, config };
    } catch (err) {
      setStatus('disconnected');
      if (err.authRequired && config.transport !== 'stdio') return askForToken(err.error, err.oauthDiscovery);
      return showConnectError(err);
    }
  } finally {
    connecting = false;
  }
  await onConnected();
}

// Close the server session when the tab goes away, so reloading and reconnecting
// doesn't leave the old server process running (and holding ports or locks).
window.addEventListener('pagehide', () => {
  if (state.session) fetch(`/api/sessions/${state.session.id}`, { method: 'DELETE', keepalive: true });
});

function askForToken(message, discovery) {
  openModal(`
    <h3>Authentication required</h3>
    <p class="hint">${esc(message)}</p>
    ${discovery ? `<p class="hint">${esc(discovery.message)}</p>` : ''}
    <label>Bearer token<input name="token" type="password" required autocomplete="off" /></label>
    <p class="hint">Sent as <code>Authorization: Bearer …</code>. For other schemes, add a header in the connection panel.</p>
    <div class="actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Retry</button></div>`,
  (action, form) => {
    if (action !== 'ok') return false;
    $('#bearer').value = form.elements.token.value;
    setTimeout(connect);
    return true;
  });
}

function showConnectError(err) {
  const box = $('#connectError');
  const stderr = err.stderr ? `\n\n— stderr —\n${err.stderr}` : '';
  const looksLikeKey = /api[_\s-]?key|token|unauthori|credential|missing.*env|environment variable/i.test(`${err.error} ${err.stderr ?? ''}`);
  box.innerHTML = `${esc(err.error)}${esc(stderr)}${looksLikeKey && state.transport === 'stdio'
    ? '\n\n<button class="btn tiny" id="addKeyBtn">This server looks like it needs a key — add one</button>' : ''}`;
  box.hidden = false;
  $('#addKeyBtn')?.addEventListener('click', () => {
    openModal(`
      <h3>Add a key</h3>
      <p class="hint">Passed to the server process as an environment variable.</p>
      <label>Variable name<input name="k" required placeholder="e.g. GITHUB_PERSONAL_ACCESS_TOKEN" spellcheck="false" /></label>
      <label>Value<input name="v" type="password" required autocomplete="off" /></label>
      <div class="actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Add &amp; reconnect</button></div>`,
    (action, form) => {
      if (action !== 'ok') return false;
      state.env.push({ key: form.elements.k.value.trim(), value: form.elements.v.value, secret: true });
      renderKv();
      setTimeout(connect);
      return true;
    });
  });
}

async function disconnect() {
  const s = state.session;
  state.session = null;
  state.events?.close();
  state.events = null;
  if (s) await api(`/sessions/${s.id}`, undefined, 'DELETE').catch(() => {});
  Object.assign(state, { tools: [], resources: [], templates: [], prompts: [], lint: [], smoke: newSmoke(state.smoke), selected: null, results: {}, history: {}, bigResults: {}, badErrors: {}, hiddenInResults: {} });
  setStatus('disconnected');
  render();
}

function setStatus(s) {
  const el = $('#status');
  el.className = `status ${s}`;
  el.textContent = s;
  const on = s === 'connected';
  $('#pingBtn').disabled = !on;
  $('#disconnectBtn').disabled = !on;
  // logging/setLevel is only allowed when the server declares the logging capability; say so
  // instead of leaving a silently disabled dropdown.
  const canLog = on && !!state.session?.capabilities?.logging;
  const level = $('#logLevel');
  level.disabled = !canLog;
  if (!canLog) level.value = '';
  level.options[0].textContent = on && !canLog ? 'no logging support' : 'level…';
  level.title = !on ? 'Connect to set the server\'s log level'
    : canLog ? 'Ask the server to send log messages at this level and above (logging/setLevel)'
    : 'This server doesn\'t declare the "logging" capability, so its log level can\'t be changed';
  $('#logLevelWrap').title = level.title; // disabled controls don't show their own tooltip in every browser
  const si = state.session?.serverInfo;
  $('#serverMeta').textContent = on && si ? `${si.name} v${si.version}${state.session.protocolVersion ? ` · protocol ${state.session.protocolVersion}` : ''}` : '';
  renderConnCard(s);
}

// Sidebar connection card: pill, live-session summary, and button labels follow the state.
function renderConnCard(s) {
  $('#connCard').dataset.state = s;
  $('#connPill').textContent = { disconnected: 'Not connected', connecting: 'Connecting…', connected: 'Connected' }[s];
  $('#connFields').disabled = s === 'connecting';
  const btn = $('#connectBtn');
  btn.disabled = s === 'connecting';
  btn.textContent = { disconnected: 'Connect', connecting: 'Connecting…', connected: 'Reconnect' }[s];
  $('#sideDisconnectBtn').hidden = s !== 'connected';
  $('#connEditHint').hidden = s !== 'connected';
  const box = $('#connSummary');
  const ss = state.session;
  box.hidden = !(s === 'connected' && ss);
  if (box.hidden) return void (box.innerHTML = '');
  const c = ss.config ?? {};
  const target = c.transport === 'stdio' ? [c.command, ...(c.args ?? [])].join(' ') : c.url;
  const transport = { stdio: 'stdio', http: 'Streamable HTTP', sse: 'SSE' }[c.transport] ?? c.transport;
  box.innerHTML = `
    <div class="cs-name">${esc(ss.serverInfo?.title || ss.serverInfo?.name || 'MCP server')} <span class="hint">v${esc(ss.serverInfo?.version)}</span></div>
    <div class="cs-line" title="${esc(target)}">${esc(transport)} · ${esc(target)}</div>
    <div class="cs-line">${[ss.pid && `pid ${ss.pid}`, ss.protocolVersion && `protocol ${esc(ss.protocolVersion)}`].filter(Boolean).join(' · ')}</div>`;
}

async function onConnected() {
  state.stats = newStats();
  setStatus('connected');
  state.events = new EventSource(`/api/sessions/${state.session.id}/events`);
  state.events.onmessage = (e) => onEvent(JSON.parse(e.data));
  await refreshLists();
}

async function refreshLists(only) {
  if (!state.session) return;
  const sid = state.session.id;
  const caps = state.session.capabilities ?? {};
  const jobs = [];
  if (caps.tools && (!only || only === 'tools')) jobs.push(listAll('/tools/list', 'tools').then((v) => { state.tools = v; }));
  if (caps.resources && (!only || only === 'resources')) {
    jobs.push(listAll('/resources/list', 'resources').then((v) => { state.resources = v; }));
    jobs.push(sessionApi('/resources/templates').then(({ result }) => { state.templates = result.resourceTemplates; }));
  }
  if (caps.prompts && (!only || only === 'prompts')) jobs.push(listAll('/prompts/list', 'prompts').then((v) => { state.prompts = v; }));
  const failures = (await Promise.allSettled(jobs)).filter((r) => r.status === 'rejected');
  if (state.session?.id !== sid) return; // disconnected or reconnected meanwhile: results belong to an old session
  failures.forEach((f) => addLogRow({ ts: Date.now(), type: 'error', message: `list failed: ${f.reason.message}` }));
  state.lint = lintServer();
  render();
}

// ---------------------------------------------------------------- events & log

function onEvent(e) {
  if (e.type === 'elicit') return handleElicitation(e);
  if (e.type === 'progress') {
    const btn = document.querySelector('[data-act="run"]:disabled,[data-act="read"]:disabled');
    const { progress, total, message } = e.params;
    if (btn) btn.textContent = `Running… ${progress}${total ? `/${total}` : ''}${message ? ` ${message}` : ''}`;
    return;
  }
  if (e.type === 'list_changed') { addLogRow({ ...e, type: 'log', params: { level: 'notice', data: `${e.kind}/list_changed` } }); return refreshLists(e.kind); }
  if (e.type === 'closed') {
    addLogRow({ ...e, type: 'error', message: 'connection closed by server' });
    const s = state.session;
    if (s) {
      // Keep the lists and results on screen for debugging, but release the dead session on the backend.
      state.session = null;
      state.events?.close();
      state.events = null;
      api(`/sessions/${s.id}`, undefined, 'DELETE').catch(() => {});
      setStatus('disconnected');
    }
    return;
  }
  if (e.type === 'rpc') { recordEvent(state.stats, e); statsChanged(); }
  addLogRow(e);
}

function addLogRow(e) {
  const row = document.createElement('div');
  row.className = 'log-row';
  row.dataset.type = e.type === 'error' ? 'log' : e.type;
  let dir = '', summary = '', ms = '', payload = null;

  if (e.type === 'rpc') {
    const m = e.msg;
    dir = e.dir === 'out' ? '→' : '←';
    payload = m;
    const corr = (side) => `${side}:${m.id}`;
    if (m.method && m.id !== undefined) { // request
      state.pending.set(corr(e.dir === 'out' ? 'c' : 's'), e.ts);
      summary = `${m.method} #${m.id}${m.params?.name ? ` (${m.params.name})` : ''}`;
    } else if (m.method) {
      summary = `${m.method} (notification)`;
    } else {
      const key = corr(e.dir === 'in' ? 'c' : 's');
      if (state.pending.has(key)) { ms = `${e.ts - state.pending.get(key)} ms`; state.pending.delete(key); }
      summary = m.error ? `error #${m.id}: ${m.error.message}` : `result #${m.id}`;
      if (m.error || m.result?.isError) row.classList.add('err');
    }
  } else if (e.type === 'stderr') {
    dir = '⚠'; summary = e.text.trimEnd(); row.classList.add('stderr'); payload = e.text;
  } else if (e.type === 'log') {
    dir = '✎'; payload = e.params;
    summary = `[${e.params?.level ?? 'log'}]${e.params?.logger ? ` ${e.params.logger}:` : ''} ${typeof e.params?.data === 'string' ? e.params.data : JSON.stringify(e.params?.data)}`;
  } else {
    dir = '✕'; summary = e.message; row.classList.add('err');
  }

  row.innerHTML = `<span class="lt">${new Date(e.ts).toLocaleTimeString([], { hour12: false })}</span><span class="ld ${e.dir ?? ''}">${dir}</span><span class="lm">${esc(summary)}</span><span class="lms">${ms}</span>`;
  row.hidden = !state.logFilters[row.dataset.type];
  row.addEventListener('click', (ev) => {
    if (ev.target.closest('pre')) return;
    const open = row.querySelector('pre');
    if (open) return open.remove();
    row.insertAdjacentHTML('beforeend', `<pre>${typeof payload === 'string' ? esc(payload) : highlight(payload)}</pre>`);
  });

  const body = $('#logBody');
  const stick = body.scrollTop + body.clientHeight >= body.scrollHeight - 20;
  body.appendChild(row);
  while (body.childElementCount > 1500) body.firstElementChild.remove();
  if (stick) body.scrollTop = body.scrollHeight;
}

// ---------------------------------------------------------------- elicitation

function handleElicitation(e) {
  const p = e.params;
  const answer = (body) => api(`/sessions/${state.session.id}/elicit/${e.reqId}`, body);

  // A smoke test runs unattended: decline, so the tool can finish instead of waiting for someone to answer.
  if (state.smoke.running) {
    addLogRow({ ts: Date.now(), type: 'log', params: { level: 'notice', logger: 'smoke test', data: 'declined the server\'s request for input (elicitation)' } });
    return void answer({ action: 'decline' });
  }

  if (p.mode === 'url') {
    // The URL comes from the server: only a web address becomes a link (never javascript: or data:).
    const link = /^https?:\/\//i.test(p.url)
      ? `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(p.url)}</a>`
      : `<code>${esc(p.url)}</code> <span class="hint">(not a web address, so it isn't a link)</span>`;
    return openModal(`
      <h3>Server requests you visit a URL</h3>
      <p>${esc(p.message)}</p>
      <p>${link}</p>
      <div class="actions"><button class="btn" value="decline">Decline</button><button class="btn primary" value="accept">Done</button></div>`,
    (action) => { answer({ action: action === 'accept' ? 'accept' : 'decline' }); return true; });
  }

  const schema = p.requestedSchema ?? { type: 'object', properties: {} };
  openModal(`
    <h3>Server is asking for input</h3>
    <p>${esc(p.message)}</p>
    <div id="elicitFields">${formFields(schema)}</div>
    <div class="actions">
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn" value="decline" formnovalidate>Decline</button>
      <button class="btn primary" value="accept">Submit</button>
    </div>`,
  (action, form) => {
    if (action !== 'accept') { answer({ action }); return true; }
    const { args, ok } = collectArgs(form.querySelector('#elicitFields'), schema);
    if (!ok) return false;
    answer({ action: 'accept', content: args });
    return true;
  });
}

// ---------------------------------------------------------------- modal

function openModal(html, onAction) {
  const dlg = $('#modal');
  const form = $('#modalForm');
  form.innerHTML = html;
  return new Promise((resolve) => {
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const action = ev.submitter?.value ?? 'cancel';
      const result = onAction(action, form);
      if (result === false && action !== 'cancel' && action !== 'decline') return; // validation failed: keep open
      dlg.close();
      resolve(result !== false);
    };
    dlg.oncancel = () => { onAction('cancel', form); resolve(false); };
    dlg.showModal();
    form.querySelector('input,select,textarea')?.focus();
  });
}

// ---------------------------------------------------------------- schema forms

// Fail fast: every invalid field is flagged and nothing is sent.
function collectArgs(container, schema) {
  const req = new Set(schema?.required ?? []);
  const args = {};
  let ok = true;
  container.querySelectorAll('.field').forEach((f) => {
    f.classList.remove('invalid');
    f.querySelector('.ferr')?.remove();
    const name = f.dataset.name;
    const el = f.querySelector('input,select,textarea');
    const fail = (msg) => { ok = false; f.classList.add('invalid'); f.insertAdjacentHTML('beforeend', `<div class="ferr">${esc(msg)}</div>`); };
    if (f.dataset.kind === 'multi') {
      const picked = [...el.selectedOptions].map((o) => JSON.parse(o.value));
      if (picked.length) args[name] = picked; else if (req.has(name)) fail('choose at least one');
      return;
    }
    const raw = el.value;
    if (raw.trim() === '') { if (req.has(name)) fail('required'); return; }
    switch (f.dataset.kind) {
      case 'enum': args[name] = JSON.parse(raw); break;
      case 'bool': args[name] = raw === 'true'; break;
      case 'int': if (!Number.isInteger(Number(raw))) fail('must be an integer'); else args[name] = Number(raw); break;
      case 'num': if (Number.isNaN(Number(raw))) fail('must be a number'); else args[name] = Number(raw); break;
      case 'str': args[name] = raw; break;
      default: try { args[name] = JSON.parse(raw); } catch (e) { fail(`invalid JSON: ${e.message}`); }
    }
  });
  return { args, ok };
}

// ---------------------------------------------------------------- rendering

// Multi-line string values (text blocks, tables, logs) wrap into one unreadable line as JSON. Break the
// display after each \n escape and line the next line up under the opening quote. The escape stays
// visible, and Copy JSON still copies the exact JSON.
function multilineStr(str, json, offset) {
  if (!str.includes('\\n')) return str;
  const lineStart = json.lastIndexOf('\n', offset) + 1;
  const col = json.slice(lineStart, offset).replace(/&(?:[a-z]+|#\d+);/g, ' ').length;
  const lineIndent = json.slice(lineStart).match(/^ */)[0].length;
  const pad = ' '.repeat(col + 1 <= 40 ? col + 1 : lineIndent + 4);
  return str.replace(/\\./g, (e) => (e === '\\n' ? `<span class="j-esc">\\n</span>\n${pad}` : e));
}

function highlight(value) {
  const json = esc(JSON.stringify(value, null, 2));
  return json.replace(/(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false)\b|\bnull\b|-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/gi, (m, str, colon, bool, offset) => {
    if (str) return colon ? `<span class="j-key">${str}</span>${colon}` : `<span class="j-str">${multilineStr(str, json, offset)}</span>`;
    if (bool) return `<span class="j-bool">${m}</span>`;
    if (m === 'null') return `<span class="j-null">${m}</span>`;
    return `<span class="j-num">${m}</span>`;
  });
}

function prettyText(text) {
  try { return highlight(JSON.parse(text)); } catch { return esc(text); }
}

function itemsForTab() {
  const q = $('#search').value.toLowerCase();
  const match = (...parts) => parts.join(' ').toLowerCase().includes(q);
  switch (state.tab) {
    case 'tools': return state.tools.filter((t) => match(t.name, t.title, t.description)).map((t) => ({ key: t.name, name: t.title ? `${t.name}` : t.name, desc: t.description, data: t }));
    case 'resources': return [
      ...state.resources.filter((r) => match(r.name, r.uri, r.description)).map((r) => ({ key: `r:${r.uri}`, name: r.name ?? r.uri, desc: r.uri, data: r })),
      ...state.templates.filter((r) => match(r.name, r.uriTemplate, r.description)).map((r) => ({ key: `t:${r.uriTemplate}`, name: r.name ?? r.uriTemplate, desc: r.uriTemplate, data: r, template: true })),
    ];
    case 'prompts': return state.prompts.filter((p) => match(p.name, p.description)).map((p) => ({ key: p.name, name: p.name, desc: p.description, data: p }));
    case 'lint': return state.lint.filter((l) => match(l.target, l.msg)).map((l, i) => ({ key: `l:${i}`, name: l.target, desc: l.msg, data: l, sev: l.sev }));
    case 'smoke': return state.smoke.results.filter((r) => match(r.tool, r.status, r.msg)).map((r, i) => ({ key: `s:${i}`, name: r.tool, desc: smokeLine(r), data: r, dot: SMOKE_STYLE[r.status] }));
    default: return [];
  }
}

function render() {
  $('#cTools').textContent = state.tools.length;
  $('#cResources').textContent = state.resources.length + state.templates.length;
  $('#cPrompts').textContent = state.prompts.length;
  renderLintCount();
  renderSmokeCount();
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  $('.list-pane').hidden = state.tab === 'info' || state.tab === 'stats';
  renderStatsCount();

  const items = itemsForTab();
  const sevDot = { error: 'err', warn: 'warn', info: '' };
  $('#itemList').innerHTML = items.map((it) => {
    const last = state.results[`${state.tab}:${it.key}`];
    const dot = it.dot ?? (it.sev ? sevDot[it.sev] : last ? (last.ok && !last.result?.isError && !last.outputSchemaError ? 'ok' : 'err') : '');
    return `<li data-key="${esc(it.key)}" class="${it.key === state.selected ? 'active' : ''}">
      <div class="iname">${dot ? `<span class="dot ${dot}"></span>` : ''}${esc(it.name)}${it.template ? ' <span class="badge info">template</span>' : ''}</div>
      ${it.desc ? `<div class="idesc">${esc(it.desc)}</div>` : ''}
    </li>`;
  }).join('') || `<li class="hint" style="cursor:default">${state.session ? 'Nothing here.' : 'Not connected.'}</li>`;

  renderDetail(items.find((i) => i.key === state.selected));
}

function renderDetail(item) {
  const d = $('#detail');
  if (state.tab === 'info') return void (d.innerHTML = infoHtml());
  if (state.tab === 'stats') return void (d.innerHTML = statsHtml());
  if (state.tab === 'lint' && !item) return void (d.innerHTML = lintSummaryHtml());
  if (state.tab === 'smoke' && !item) return void (d.innerHTML = smokeHtml());
  if (!state.session) return void (d.innerHTML = '<div class="empty">Connect to an MCP server to begin.</div>');
  if (!item) return void (d.innerHTML = '<div class="empty">Select an item from the list.</div>');
  if (state.tab === 'tools') d.innerHTML = toolHtml(item.data);
  if (state.tab === 'resources') d.innerHTML = resourceHtml(item);
  if (state.tab === 'prompts') d.innerHTML = promptHtml(item.data);
  if (state.tab === 'lint') { state.tab = 'tools'; state.selected = item.data.target; state.draft = null; render(); }
  // A smoke result opens its tool, showing the arguments that were sent and the full result.
  if (state.tab === 'smoke') { state.tab = 'tools'; state.selected = item.data.tool; state.draft = item.data.args ?? null; render(); }
}

function annotationBadges(t) {
  const a = t.annotations ?? {};
  const out = [];
  if (a.readOnlyHint) out.push('<span class="badge ok">read-only</span>');
  if (a.destructiveHint) out.push('<span class="badge err">destructive</span>');
  if (a.idempotentHint) out.push('<span class="badge info">idempotent</span>');
  if (a.openWorldHint) out.push('<span class="badge warn">open-world</span>');
  if (t.outputSchema) out.push('<span class="badge info">outputSchema</span>');
  return out.join('');
}

function runSection(label, schema, key, values) {
  const body = state.rawMode
    ? `<textarea id="rawArgs" spellcheck="false" style="min-height:160px">${esc(JSON.stringify(values ?? {}, null, 2))}</textarea>`
    : `<div id="argForm">${formFields(schema, values)}</div>`;
  return `<div class="section">
    <div class="section-head"><h3>Arguments</h3><div class="spacer"></div>
      <button class="btn tiny" data-act="raw">${state.rawMode ? 'Form' : 'Edit as JSON'}</button>
      <button class="btn tiny" data-act="schema">Schema</button></div>
    <div class="section-body">
      ${body}
      <div class="run-row">
        <button class="btn primary" data-act="run">${label}</button>
        <input id="timeout" type="number" value="60000" min="1000" step="1000" title="Timeout (ms)" />
        <span class="hint">ms timeout · Ctrl/⌘+Enter</span>
        ${key.startsWith('tools:') ? `<label class="chk" title="Sends a new W3C trace id (traceparent) in _meta with each tool call. Turn it off if the server rejects unknown _meta keys."><input type="checkbox" id="trace" ${state.trace ? 'checked' : ''} /> trace id</label>` : ''}
      </div>
      <pre class="json" id="schemaView" hidden>${highlight(schema ?? {})}</pre>
    </div>
  </div>
  <div id="resultArea">${resultHtml(key)}</div>
  ${historyHtml(key)}`;
}

function toolHtml(t) {
  const key = `tools:${t.name}`;
  return `<h1 class="d-title">${esc(t.name)}</h1>
    ${t.title ? `<div>${esc(t.title)}</div>` : ''}
    <div class="badges">${annotationBadges(t)}</div>
    <div class="d-desc">${esc(t.description ?? '')}</div>
    ${runSection('Run tool', t.inputSchema, key, state.draft ?? state.history[key]?.[0]?.args)}`;
}

function resourceHtml(item) {
  const r = item.data;
  const key = `resources:${item.key}`;
  const vars = item.template ? [...r.uriTemplate.matchAll(/\{[+#./;?&]?([^}]+)\}/g)].flatMap((m) => m[1].split(',').map((v) => v.replace(/\*$/, ''))) : [];
  const schema = { type: 'object', properties: Object.fromEntries(vars.map((v) => [v, { type: 'string' }])), required: vars };
  return `<h1 class="d-title">${esc(r.name ?? r.uri ?? r.uriTemplate)}</h1>
    <div class="badges"><span class="badge">${esc(r.uri ?? r.uriTemplate)}</span>${r.mimeType ? `<span class="badge info">${esc(r.mimeType)}</span>` : ''}</div>
    <div class="d-desc">${esc(r.description ?? '')}</div>
    <div class="section"><div class="section-body">
      ${item.template ? `<div id="argForm">${formFields(schema)}</div>` : ''}
      <div class="run-row"><button class="btn primary" data-act="read">Read resource</button>
        <input id="timeout" type="number" value="60000" min="1000" step="1000" title="Timeout (ms)" /><span class="hint">ms timeout</span></div>
    </div></div>
    <div id="resultArea">${resultHtml(key)}</div>`;
}

function promptHtml(p) {
  const key = `prompts:${p.name}`;
  const schema = {
    type: 'object',
    properties: Object.fromEntries((p.arguments ?? []).map((a) => [a.name, { type: 'string', description: a.description }])),
    required: (p.arguments ?? []).filter((a) => a.required).map((a) => a.name),
  };
  return `<h1 class="d-title">${esc(p.name)}</h1>
    <div class="d-desc">${esc(p.description ?? '')}</div>
    ${runSection('Get prompt', schema, key, state.draft ?? state.history[key]?.[0]?.args)}`;
}

function contentHtml(c) {
  const head = `<div class="ctype">${esc(c.type)}${c.mimeType ? ` · ${esc(c.mimeType)}` : ''}</div>`;
  switch (c.type) {
    case 'text': return `<div class="content-item">${head}<pre class="json">${prettyText(c.text)}</pre></div>`;
    case 'image': return `<div class="content-item">${head}<img src="data:${esc(c.mimeType)};base64,${esc(c.data)}" alt="image result" /></div>`;
    case 'audio': return `<div class="content-item">${head}<audio controls src="data:${esc(c.mimeType)};base64,${esc(c.data)}"></audio></div>`;
    case 'resource_link': return `<div class="content-item">${head}<pre class="json">${highlight(c)}</pre></div>`;
    case 'resource': return `<div class="content-item">${head}${resourceContentsHtml(c.resource)}</div>`;
    default: return `<div class="content-item">${head}<pre class="json">${highlight(c)}</pre></div>`;
  }
}

function resourceContentsHtml(rc) {
  if (rc.text !== undefined) return `<div class="ctype">${esc(rc.uri)}</div><pre class="json">${prettyText(rc.text)}</pre>`;
  if (rc.mimeType?.startsWith('image/')) return `<div class="ctype">${esc(rc.uri)}</div><img src="data:${esc(rc.mimeType)};base64,${esc(rc.blob)}" alt="" />`;
  const bytes = Math.round((rc.blob?.length ?? 0) * 0.75);
  return `<div class="ctype">${esc(rc.uri)} · blob ${bytes} bytes</div><a class="btn tiny" download="resource" href="data:${esc(rc.mimeType ?? 'application/octet-stream')};base64,${esc(rc.blob)}">Download</a>`;
}

// The tool answered, but its structuredContent doesn't fit its outputSchema: each problem on its own
// line, above the result itself, with the schema one click away.
function outputSchemaErrorHtml(message, schema) {
  return `<div class="content-item"><div class="ctype"><span class="badge err">outputSchema errors</span></div>
    <ul class="schema-errors">${outputSchemaProblems(message).map((p) => `<li><code>${esc(p)}</code></li>`).join('')}</ul>
    ${schema ? `<details><summary class="hint">outputSchema</summary><pre class="json">${highlight(schema)}</pre></details>` : ''}</div>`;
}

function resultHtml(key) {
  const r = state.results[key];
  if (!r) return '';
  const tool = key.startsWith('tools:') ? state.tools.find((t) => `tools:${t.name}` === key) : null;
  let status, body;
  if (!r.ok) {
    status = `<span class="badge err">${r.authRequired ? 'auth required' : 'protocol error'}${r.code !== null && r.code !== undefined ? ` ${esc(r.code)}` : ''}</span>`;
    body = `<pre class="json">${esc(r.error)}${r.data ? `\n\n${highlight(r.data)}` : ''}</pre>`;
  } else {
    const res = r.result;
    const warnings = [];
    if (!r.outputSchemaError && tool?.outputSchema && res.structuredContent === undefined && !res.isError) warnings.push('<span class="badge warn">outputSchema declared but no structuredContent</span>');
    const chars = resultChars(res);
    if (unhelpfulError(res) !== null) warnings.push('<span class="badge warn" title="A model can\'t recover from this: say what went wrong and how to fix the call.">error message not actionable</span>');
    const [hidden] = scanResult(res);
    if (hidden) warnings.push(`<span class="badge warn" title="The result ${esc(hidden.msg)}">text aimed at the model</span>`);
    if (chars > BIG_RESULT_CHARS) warnings.push(`<span class="badge warn" title="${chars.toLocaleString()} characters. Large results crowd out the client's context window.">~${approxTokens(chars)} tokens: very large</span>`);
    const main = res.isError ? ['err', 'tool error (isError)']
      : r.outputSchemaError ? ['err', res.structuredContent === undefined ? 'no structuredContent for its outputSchema' : 'breaks its outputSchema']
      : ['ok', 'success'];
    status = `<span class="badge ${main[0]}">${main[1]}</span>${warnings.join('')}`;
    const parts = [];
    if (r.outputSchemaError) parts.push(outputSchemaErrorHtml(r.outputSchemaError, tool?.outputSchema));
    (res.content ?? []).forEach((c) => parts.push(contentHtml(c)));
    (res.contents ?? []).forEach((c) => parts.push(`<div class="content-item">${resourceContentsHtml(c)}</div>`));
    (res.messages ?? []).forEach((m) => parts.push(`<div class="content-item"><div class="ctype">role: ${esc(m.role)}</div>${contentHtml(m.content)}</div>`));
    if (res.structuredContent !== undefined) {
      const hint = wrapsTextOnly(res) ? ` <span class="badge info" title="structuredContent is a single string that repeats the text output, so clients get no fields to work with. Python FastMCP does this when a tool returns a str: return a dict or a model instead.">only wraps the text output</span>` : '';
      parts.push(`<div class="content-item"><div class="ctype">structuredContent${hint}</div><pre class="json">${highlight(res.structuredContent)}</pre></div>`);
    }
    body = parts.join('') || '<p class="hint">Empty result.</p>';
  }
  return `<div class="section">
    <div class="section-head"><h3>Result</h3><div class="result-meta">${status}<span class="badge">${r.ms} ms</span></div><div class="spacer"></div>
      <button class="btn tiny" data-act="copy">Copy JSON</button></div>
    <div class="section-body">${body}
      <details><summary class="hint">Raw response</summary><pre class="json">${highlight(r.ok ? r.result : r)}</pre></details>
    </div></div>`;
}

function historyHtml(key) {
  const h = state.history[key];
  if (!h?.length) return '';
  return `<div class="section"><div class="section-head"><h3>History</h3></div><div class="section-body"><ul class="history">
    ${h.map((e, i) => `<li><span class="dot ${e.ok ? 'ok' : 'err'}"></span><span>${new Date(e.ts).toLocaleTimeString([], { hour12: false })}</span><span>${e.ms} ms</span><code>${esc(JSON.stringify(e.args))}</code>${e.traceId ? `<span class="hint" title="Trace id ${esc(e.traceId)}">${esc(e.traceId.slice(0, 8))}…</span><button class="btn tiny" data-act="copytrace" data-i="${i}" title="Copy the trace id, to find this call in the server's logs">Copy trace id</button>` : ''}<button class="btn tiny" data-act="rerun" data-i="${i}">load</button></li>`).join('')}
  </ul></div></div>`;
}

function infoHtml() {
  const s = state.session;
  if (!s) return '<div class="empty">Not connected.</div>';
  const cfg = buildConfig();
  const mask = (o) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, SECRET_RE.test(k) ? '••••••' : v]));
  const shown = { ...cfg, env: cfg.env && mask(cfg.env), headers: cfg.headers && mask(cfg.headers) };
  return `<h1 class="d-title">${esc(s.serverInfo?.name)} <span class="hint">v${esc(s.serverInfo?.version)}</span></h1>
    <div class="badges">
      ${s.protocolVersion ? `<span class="badge info">protocol ${esc(s.protocolVersion)}</span>` : ''}
      ${s.pid ? `<span class="badge">pid ${s.pid}</span>` : ''}
      ${Object.keys(s.capabilities ?? {}).map((c) => `<span class="badge ok">${esc(c)}</span>`).join('')}
    </div>
    ${s.instructions ? `<div class="section"><div class="section-head"><h3>Instructions</h3></div><div class="section-body d-desc">${esc(s.instructions)}</div></div>` : ''}
    <div class="section"><div class="section-head"><h3>Capabilities</h3></div><div class="section-body"><pre class="json">${highlight(s.capabilities)}</pre></div></div>
    <div class="section"><div class="section-head"><h3>serverInfo</h3></div><div class="section-body"><pre class="json">${highlight(s.serverInfo)}</pre></div></div>
    <div class="section"><div class="section-head"><h3>Connection (secrets masked)</h3></div><div class="section-body"><pre class="json">${highlight(shown)}</pre></div></div>`;
}

// ---------------------------------------------------------------- session stats

// Many events can arrive at once (a smoke test, a busy server): redraw at most once per frame.
let statsFrame = 0;
function statsChanged() {
  if (statsFrame) return;
  statsFrame = requestAnimationFrame(() => {
    statsFrame = 0;
    renderStatsCount();
    if (state.tab === 'stats') renderDetail();
  });
}

function renderStatsCount() {
  const s = summarize(state.stats);
  const el = $('#cStats');
  el.textContent = s.toolCalls;
  el.className = `count${s.toolErrors ? ' has-err' : ''}`;
  el.title = `${s.toolCalls} tool call${s.toolCalls === 1 ? '' : 's'}, ${s.toolErrors} failed`;
}

const num = (n) => n.toLocaleString('en-US');
const share = (x) => (x >= 0.1 ? `${Math.round(x * 100)}%` : x > 0 && x < 0.001 ? 'under 0.1%' : `${(x * 100).toFixed(1)}%`);
const duration = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s` : ms < 3600000 ? `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s` : `${Math.floor(ms / 3600000)} h ${Math.round((ms % 3600000) / 60000)} min`);

function statsHtml() {
  const error = state.recordingError ? `<div class="error-box">${esc(state.recordingError)}</div>` : '';
  return error + statsBody();
}

function statsBody() {
  const view = state.recording
    ? { stats: state.recording.rec.stats, tools: state.recording.rec.tools, live: false }
    : { stats: state.stats, tools: state.tools, live: true };
  const s = summarize(view.stats, view.tools);
  const open = '<button class="btn tiny" data-act="openrec" title="A file saved by mcp-master-tester record. It is read here in the browser and sent nowhere.">Open a recording…</button>';
  if (view.live && !state.session && !s.requests) {
    return `<div class="empty">Not connected.<p>Connect to a server to count this session, or ${open}</p>
      <p class="hint">Make a recording of a real client's session with <code>npx -y mcp-master-tester record -- &lt;server command&gt;</code> in the client's config.</p></div>`;
  }
  const win = `${num(CONTEXT_WINDOW / 1000)}k`;
  const unused = view.tools.filter((t) => s.neverCalled.includes(t.name));
  const unusedTokens = unused.length ? toolListSize(unused).tokens : 0;
  const tile = (value, label, sub = '') => `<div class="stat"><strong>${value}</strong><span>${label}</span>${sub ? `<span class="hint">${sub}</span>` : ''}</div>`;
  const ms = (v) => (v === null ? '–' : num(v));
  const r = state.recording?.rec;
  const toolName = (name) => (view.live && state.tools.some((t) => t.name === name)
    ? `<button class="link" data-act="opentool" data-name="${esc(name)}">${esc(name)}</button>` : `<code>${esc(name)}</code>`);
  const head = view.live
    ? `<h1 class="d-title">Session stats</h1>
    <div class="badges">${open}</div>
    <p class="hint">What this session's traffic says about how the tools were used, smoke-test calls included. Tokens are estimated as characters ÷ 4, as lint does. Nothing leaves this machine.</p>`
    : `<h1 class="d-title">Recording: ${esc(state.recording.name)}</h1>
    <div class="badges">${r.server ? `<span class="badge ok">${esc(r.server.name)}${r.server.version ? ` v${esc(r.server.version)}` : ''}</span>` : ''}${r.protocolVersion ? `<span class="badge info">protocol ${esc(r.protocolVersion)}</span>` : ''}${r.meta?.startedAt ? `<span class="badge">${esc(new Date(r.meta.startedAt).toLocaleString())}</span>` : ''}${r.sessions > 1 ? `<span class="badge">${num(r.sessions)} sessions</span>` : ''}
      ${open}<button class="btn tiny" data-act="closerec">Back to this session</button></div>
    <p class="hint">A session saved by <code>mcp-master-tester record</code>${r.meta?.command ? `, running <code>${esc(r.meta.command.join(' '))}</code>` : ''}. Read in this browser only. Tokens are estimated as characters ÷ 4, as lint does.</p>
    ${r.raw ? `<p class="hint warn-text">${num(r.raw)} line${r.raw === 1 ? '' : 's'} on stdin or stdout ${r.raw === 1 ? "wasn't" : "weren't"} JSON-RPC. A server that prints anything else to stdout can break its client.</p>` : ''}`;
  return `${head}
    <div class="stat-tiles">
      ${tile(num(s.toolCalls), 'tool calls', `${num(s.toolErrors)} failed${s.waiting ? ` · ${num(s.waiting)} waiting` : ''}`)}
      ${tile(`~${num(s.definitionTokens)}`, 'tokens of tool definitions', `${share(s.windowShare.definitions)} of a ${win} window, on every model request`)}
      ${tile(`~${num(s.resultTokens)}`, 'tokens of tool results', `${share(s.windowShare.results)} of a ${win} window, added once each`)}
      ${tile(duration(s.durationMs), 'session', `${num(s.requests)} requests${s.serverRequests ? `, ${num(s.serverRequests)} from the server` : ''}`)}
    </div>
    ${s.byTool.length ? `<div class="section"><div class="section-head"><h3>Tools called</h3></div><div class="section-body">
      <table class="grid stats-table"><tr><th>Tool</th><th class="num">Calls</th><th class="num">Failed</th><th class="num">p50 / p95 ms</th><th class="num">Result tokens, average</th><th class="num">Largest</th></tr>
      ${s.byTool.map((t) => `<tr><td>${toolName(t.name)}${t.inputRounds ? ` <span class="badge info" title="Rounds where the server asked for input first (input_required)">${num(t.inputRounds)} input</span>` : ''}</td>
        <td class="num">${num(t.calls)}</td><td class="num">${t.errors ? `<span class="badge err">${num(t.errors)}</span>` : '0'}</td>
        <td class="num">${ms(t.p50)} / ${ms(t.p95)}</td><td class="num">~${num(t.avgTokens)}</td><td class="num">~${num(t.maxTokens)}</td></tr>`).join('')}
      </table></div></div>` : (view.live ? '<p class="hint">No tool has been called yet. Run one from the Tools tab, or run the smoke test.</p>' : '<p class="hint">No tool was called in this recording.</p>')}
    ${unused.length && s.toolCalls ? `<div class="section"><div class="section-head"><h3>Not called (${num(unused.length)} of ${num(view.tools.length)})</h3></div><div class="section-body">
      <p class="hint">Their definitions still cost ~${num(unusedTokens)} tokens on every model request. In a real session, tools a model never calls are the first to leave out of a client's allowlist.</p>
      <div class="badges">${unused.map((t) => (view.live ? `<button class="badge link" data-act="opentool" data-name="${esc(t.name)}">${esc(t.name)}</button>` : `<span class="badge">${esc(t.name)}</span>`)).join('')}</div></div></div>` : ''}
    ${s.byMethod.length ? `<div class="section"><div class="section-head"><h3>Requests</h3><span class="spacer"></span>${view.live ? '<button class="btn tiny" data-act="resetstats" title="Start counting again from now">Reset</button>' : ''}</div><div class="section-body">
      <table class="grid"><tr><th>Method</th><th class="num">Requests</th><th class="num">Errors</th></tr>
      ${s.byMethod.map((m) => `<tr><td><code>${esc(m.method)}</code></td><td class="num">${num(m.requests)}</td><td class="num">${num(m.errors)}</td></tr>`).join('')}</table></div></div>` : ''}`;
}

// ---------------------------------------------------------------- lint

const lintServer = () => lintTools(state.tools, { bigResults: state.bigResults, badErrors: state.badErrors, hiddenInResults: state.hiddenInResults });

// Tab count: errors + warnings, coloured by the worst one, then the info findings muted ("0 · 30"),
// so a clean count never hides that there are suggestions to read.
function renderLintCount() {
  const n = { error: 0, warn: 0, info: 0 };
  for (const l of state.lint) n[l.sev]++;
  const el = $('#cLint');
  el.className = `count${n.error ? ' has-err' : n.warn ? ' has-warn' : ''}`;
  el.innerHTML = `${n.error + n.warn}${n.info ? `<span class="count-sub"> · ${n.info}</span>` : ''}`;
  el.title = `${n.error} error${n.error === 1 ? '' : 's'}, ${n.warn} warning${n.warn === 1 ? '' : 's'}, ${n.info} info`;
}

function lintSummaryHtml() {
  if (!state.session) return '<div class="empty">Not connected.</div>';
  const n = (sev) => state.lint.filter((l) => l.sev === sev).length;
  const cls = { error: 'err', warn: 'warn', info: 'info' };
  return `<h1 class="d-title">Lint report</h1>
    <div class="badges"><span class="badge err">${n('error')} errors</span><span class="badge warn">${n('warn')} warnings</span><span class="badge info">${n('info')} info</span>
      <button class="btn tiny" data-act="copylint" title="A Markdown table, for pasting into an issue or a pull request">Copy as Markdown</button>
      ${state.lint.length ? '<button class="btn tiny" data-act="copyprompt" title="The findings, each tool\'s definition and the command that checks again, as instructions for a coding agent such as Claude Code">Copy as fix prompt</button>' : ''}</div>
    ${state.tools.length ? `<ul class="size-lines">${Object.values(sizeLines(toolListSize(state.tools))).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
    <p class="hint">Static checks of tool definitions against the MCP spec and model-usability practice. Click a finding in the list to open the tool.</p>
    ${state.lint.length ? `<table class="grid"><tr><th>Severity</th><th>Tool</th><th>Finding</th></tr>
      ${state.lint.map((l) => `<tr><td><span class="badge ${cls[l.sev]}">${l.sev}</span></td><td><code>${esc(l.target)}</code></td><td>${esc(l.msg)}</td></tr>`).join('')}</table>`
    : '<p>✓ No findings.</p>'}`;
}

// What a tool call revealed that the lint report should mention.
function noteForLint(name, result) {
  const chars = resultChars(result);
  if (chars > BIG_RESULT_CHARS && chars > (state.bigResults[name] ?? 0)) state.bigResults[name] = chars;
  const vague = unhelpfulError(result);
  if (vague !== null) state.badErrors[name] = vague;
  const [hidden] = scanResult(result);
  if (hidden) state.hiddenInResults[name] = hidden.msg;
  state.lint = lintServer();
}

// ---------------------------------------------------------------- smoke test

const SMOKE_STYLE = { pass: 'ok', warn: 'warn', fail: 'err', skip: '' };
const SMOKE_WORD = { pass: 'passed', warn: 'warning', fail: 'failed', skip: 'skipped' };
const ARG_SOURCE = { given: 'your last run', schema: 'from the schema', 'made-up': 'made up' };
// Clearly read-only: marked so, and nothing in the tool's name or annotations says otherwise.
const isReadOnly = (t) => t.annotations?.readOnlyHint === true && !readOnlyDoubt(t);
const smokeLine = (r) => [r.status === 'pass' ? '' : SMOKE_WORD[r.status], r.ms === undefined ? '' : `${r.ms} ms`, r.msg].filter(Boolean).join(' · ');

// Tab count: failures + warnings, coloured by the worst, then the passes muted ("0 · 9 ok").
function renderSmokeCount() {
  const el = $('#cSmoke');
  const sm = state.smoke;
  if (!sm.ran) { el.className = 'count'; el.textContent = '–'; el.title = 'Not run yet'; return; }
  const c = countSmoke(sm.results);
  el.className = `count${c.fail ? ' has-err' : c.warn ? ' has-warn' : ''}`;
  el.innerHTML = `${c.fail + c.warn}<span class="count-sub"> · ${c.pass} ok</span>`;
  el.title = `${c.fail} failed, ${c.warn} warning${c.warn === 1 ? '' : 's'}, ${c.pass} passed, ${c.skip} skipped${sm.running ? ' (running)' : ''}`;
}

function smokeHtml() {
  const sm = state.smoke;
  // If the server went away during a run (a tool crashed it), the results stay up: they say which tool.
  const connected = !!state.session;
  if (!connected && !sm.ran) return '<div class="empty">Not connected.</div>';
  const others = state.tools.filter((t) => !isReadOnly(t)).length;
  const readOnly = state.tools.length - others;
  const c = countSmoke(sm.results);
  const label = sm.running ? `Running… ${sm.results.length}/${sm.total}` : sm.ran ? 'Run again' : 'Run smoke test';
  const nothing = !readOnly && !sm.all;
  const untested = sm.results.filter((r) => r.guarded).length;
  const args = (r) => (r.args === undefined ? '' : `<code>${esc(JSON.stringify(r.args).slice(0, 120))}</code> <span class="hint">${ARG_SOURCE[r.source]}</span>`);
  return `<h1 class="d-title">Smoke test</h1>
    <p class="hint">Calls each read-only tool once and checks that it answers: no protocol error, no timeout, and a result that fits its outputSchema.
      "Read-only" is the server's own label, so run this against a test instance, not one holding real data.
      A tool gets the arguments you last ran it with in this session. Otherwise its required parameters are filled from the schema's defaults, examples and enums, and made up where the schema gives nothing.</p>
    <div class="run-row">
      <button class="btn primary" data-act="smoke" ${sm.running || nothing || !connected ? 'disabled' : ''}>${label}</button>
      <input id="smokeTimeout" type="number" value="${sm.timeout}" min="1000" step="1000" title="Timeout for each tool (ms)" ${sm.running ? 'disabled' : ''} />
      <span class="hint">ms timeout for each tool</span>
    </div>
    <label class="chk smoke-all"><input type="checkbox" id="smokeAll" ${sm.all ? 'checked' : ''} ${sm.running || !others ? 'disabled' : ''} />
      Also run the ${others} tool${others === 1 ? '' : 's'} that may change data: not marked read-only, or named like a write.</label>
    ${connected ? '' : '<p class="error-box">The connection to the server closed. Reconnect to run again.</p>'}
    ${nothing ? `<p>No tool on this server is clearly read-only (marked <code>annotations.readOnlyHint</code> and not named like a write), so there is nothing safe to run. Tick the box above to run ${others === 1 ? 'it' : 'them'} anyway.</p>` : ''}
    ${sm.ran ? `<div class="badges"><span class="badge err">${c.fail} failed</span><span class="badge warn">${c.warn} warning${c.warn === 1 ? '' : 's'}</span><span class="badge ok">${c.pass} passed</span><span class="badge">${c.skip} skipped</span></div>
      ${!sm.running && untested ? `<p class="smoke-note">${untested} of ${state.tools.length} tools ${untested === 1 ? 'was' : 'were'} not tested because ${untested === 1 ? 'it' : 'they'} may change data. A pass covers only the tools that ran.</p>` : ''}
      <div class="table-wrap"><table class="grid smoke-table"><tr><th>Status</th><th>Tool</th><th>Time</th><th>Finding</th><th>Arguments sent</th></tr>
      ${sm.results.map((r) => `<tr><td><span class="badge ${SMOKE_STYLE[r.status]}">${SMOKE_WORD[r.status]}</span></td><td><code>${esc(r.tool)}</code></td><td>${r.ms === undefined ? '' : `${r.ms}&nbsp;ms`}</td><td>${esc(r.msg)}</td><td>${args(r)}</td></tr>`).join('')}</table></div>
      <p class="hint smoke-foot">Click a tool in the list to open it with the arguments sent and the full result.</p>` : ''}`;
}

async function runSmokeTest() {
  const sm = state.smoke;
  if (!state.session || sm.running) return;
  const sid = state.session.id;
  const given = {};
  for (const t of state.tools) {
    const last = state.history[`tools:${t.name}`]?.[0]?.args;
    if (last) given[t.name] = last;
  }
  const plan = planSmoke(state.tools, { all: sm.all, given });
  const risky = plan.filter((p, i) => p.run && !isReadOnly(state.tools[i])).map((p) => p.tool);
  if (risky.length && !confirm(`Run ${risky.length} tool${risky.length === 1 ? '' : 's'} that may change data?\n\n${risky.join(', ')}\n\nThey aren't clearly read-only, and some get made-up arguments.`)) return;

  Object.assign(sm, { results: [], total: plan.length, running: true, ran: true });
  render();
  const call = async (name, args) => {
    let res;
    try { res = await sessionApi('/tools/call', { name, arguments: args, timeout: sm.timeout, trace: state.trace }); } catch (err) { res = err; res.ms = err.ms ?? 0; }
    if (state.session?.id === sid) { // keep the full result, so opening the tool shows it
      state.results[`tools:${name}`] = res;
      if (res.ok) noteForLint(name, res.result);
    }
    // A result that breaks its outputSchema fails the smoke test, as it does from the command line.
    if (res.ok && res.outputSchemaError) return { ok: false, error: res.outputSchemaError, code: -32602, ms: res.ms };
    return res.ok ? { ok: true, result: res.result, ms: res.ms } : { ok: false, error: res.error ?? res.message, code: res.code, ms: res.ms };
  };
  // state.smoke is replaced on disconnect; a run that is still finishing then stops updating the page.
  const show = () => { if (state.smoke !== sm) return; if (state.tab === 'smoke' && !state.selected) render(); else renderSmokeCount(); };
  await runSmoke(plan, call, (r) => { sm.results.push(r); show(); });
  sm.running = false;
  show();
}

// ---------------------------------------------------------------- actions

function currentItem() { return itemsForTab().find((i) => i.key === state.selected); }

function currentArgs(schema) {
  if (state.rawMode) {
    const raw = $('#rawArgs').value.trim() || '{}';
    try { return { ok: true, args: JSON.parse(raw) }; } catch (e) { alertResult(`Invalid JSON: ${e.message}`); return { ok: false }; }
  }
  const form = $('#argForm');
  return form ? collectArgs(form, schema) : { ok: true, args: {} };
}

function alertResult(msg) { $('#resultArea').innerHTML = `<div class="error-box">${esc(msg)}</div>`; }

async function execute() {
  const item = currentItem();
  if (!item || !state.session) return;
  const timeout = Number($('#timeout')?.value || 60000);
  const key = `${state.tab}:${item.key}`;
  let path, body, schema, args = {};

  if (state.tab === 'tools') {
    schema = item.data.inputSchema;
    const a = currentArgs(schema); if (!a.ok) return; args = a.args;
    if (item.data.annotations?.destructiveHint && !confirm(`"${item.data.name}" is marked destructive. Run it?`)) return;
    path = '/tools/call'; body = { name: item.data.name, arguments: args, timeout, trace: state.trace };
  } else if (state.tab === 'prompts') {
    schema = { required: (item.data.arguments ?? []).filter((x) => x.required).map((x) => x.name) };
    const a = currentArgs(schema); if (!a.ok) return; args = a.args;
    path = '/prompts/get'; body = { name: item.data.name, arguments: args, timeout };
  } else if (state.tab === 'resources') {
    let uri = item.data.uri;
    if (item.template) {
      const form = $('#argForm');
      const vars = [...form.querySelectorAll('.field')].map((f) => f.dataset.name);
      const a = collectArgs(form, { required: vars }); if (!a.ok) return; args = a.args;
      uri = item.data.uriTemplate.replace(/\{([+#./;?&]?)([^}]+)\}/g, (_, op, names) =>
        names.split(',').map((n) => (op === '+' ? args[n.replace(/\*$/, '')] : encodeURIComponent(args[n.replace(/\*$/, '')]))).join(','));
    }
    path = '/resources/read'; body = { uri, timeout };
  }

  const btn = document.querySelector('[data-act="run"],[data-act="read"]');
  btn.disabled = true; btn.textContent = 'Running…';
  let res;
  const sid = state.session.id;
  try { res = await sessionApi(path, body); } catch (err) { res = err; res.ms = err.ms ?? 0; }
  if (state.session?.id !== sid) return; // session was replaced while the call ran
  state.results[key] = res;
  if (path === '/tools/call' && res.ok) noteForLint(body.name, res.result);
  state.draft = args;
  (state.history[key] ??= []).unshift({ args, ok: res.ok && !res.result?.isError && !res.outputSchemaError, ms: res.ms, ts: Date.now(), traceId: res.traceId });
  state.history[key].length = Math.min(state.history[key].length, 20);
  render();
}

// ---------------------------------------------------------------- profiles

const PROFILE_KEY = 'mcpt.profiles';
function loadProfiles() { try { return JSON.parse(localStorage.getItem(PROFILE_KEY)) ?? []; } catch { return []; } }
function storeProfiles(p) { try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch { /* storage unavailable */ } renderProfiles(); }

function renderProfiles() {
  const p = loadProfiles();
  $('#profiles').innerHTML = p.map((x, i) => `<li data-i="${i}"><span class="pname">${esc(x.name)}</span><span class="ptag">${esc(x.transport)}</span><button class="btn tiny ghost danger" data-act="delprofile">✕</button></li>`).join('')
    || '<li class="hint" style="cursor:default;border:0">No saved profiles.</li>';
}

function saveProfile() {
  openModal(`<h3>Save profile</h3><label>Name<input name="n" required value="${esc($('#args').value.split(' ').pop() || $('#url').value || 'server')}" /></label>
    <div class="actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div>`,
  (action, form) => {
    if (action !== 'ok') return false;
    const strip = (rows) => rows.map((r) => ({ key: r.key, secret: r.secret, value: r.secret ? '' : r.value }));
    const profiles = loadProfiles().filter((x) => x.name !== form.elements.n.value);
    profiles.push({
      name: form.elements.n.value, transport: state.transport,
      command: $('#command').value, args: $('#args').value, cwd: $('#cwd').value, url: $('#url').value, protocol: $('#protocol').value,
      env: strip(state.env), headers: strip(state.headers), bearerRequired: !!$('#bearer').value,
    });
    storeProfiles(profiles);
    return true;
  });
}

// Paste a client's config ({ "mcpServers": … }) and get one profile per server. Secret values are
// dropped by profilesFromConfig, so nothing secret reaches localStorage.
function importProfiles() {
  openModal(`<h3>Import servers</h3>
    <p class="hint">Paste the JSON from Claude Desktop (<code>claude_desktop_config.json</code>), Cursor (<code>mcp.json</code>), VS Code (<code>.vscode/mcp.json</code>) or a similar client. Each server becomes a profile. Secret values are not imported: you'll be asked for them when you connect.</p>
    <label>Config<textarea name="cfg" rows="10" spellcheck="false" placeholder='{ "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] } } }'></textarea></label>
    <div class="error-box" data-f="err" hidden></div>
    <div class="actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Import</button></div>`,
  (action, form) => {
    if (action !== 'ok') return false;
    let out;
    try { out = profilesFromConfig(form.elements.cfg.value); } catch (err) {
      const box = form.querySelector('[data-f="err"]'); box.textContent = err.message; box.hidden = false;
      return false;
    }
    const names = new Set(out.profiles.map((p) => p.name));
    storeProfiles([...loadProfiles().filter((p) => !names.has(p.name)), ...out.profiles]);
    const lines = [`Imported ${out.profiles.length} profile${out.profiles.length === 1 ? '' : 's'}: ${[...names].join(', ')}.`];
    for (const s of out.secrets) lines.push(`${s.name}: you'll be asked for ${s.keys.join(', ')} when you connect.`);
    for (const s of out.skipped) lines.push(`Skipped ${s.name}: ${s.reason}.`);
    setTimeout(() => openModal(`<h3>Import done</h3>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}
      <div class="actions"><button class="btn primary" value="ok">OK</button></div>`, () => true));
    return true;
  });
}

function applyProfile(p) {
  setTransport(p.transport);
  $('#command').value = p.command ?? ''; $('#args').value = p.args ?? ''; $('#cwd').value = p.cwd ?? ''; $('#url').value = p.url ?? '';
  $('#bearer').value = '';
  $('#discoverOAuth').checked = false;
  $('#protocol').value = PROTOCOL_VERSIONS.includes(p.protocol) ? p.protocol : 'auto';
  state.env = p.env.map((r) => ({ ...r })); state.headers = p.headers.map((r) => ({ ...r }));
  state.bearerRequired = p.bearerRequired;
  renderKv();
}

// ---------------------------------------------------------------- wiring

$('#aboutBtn').addEventListener('click', () => {
  const d = $('#aboutDialog');
  d.showModal();
  if (!$('#aboutVersion').textContent) fetch('/api/info').then((r) => r.json()).then((i) => { $('#aboutVersion').textContent = `v${i.version}`; }).catch(() => {});
});
$('#aboutDialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }); // backdrop click

$('#transportSeg').addEventListener('click', (e) => { const t = e.target.dataset.t; if (t) setTransport(t); });
$('#connectBtn').addEventListener('click', connect);
$('#disconnectBtn').addEventListener('click', disconnect);
$('#sideDisconnectBtn').addEventListener('click', disconnect);
$('#pingBtn').addEventListener('click', async () => {
  const b = $('#pingBtn');
  try { const r = await sessionApi('/ping'); b.textContent = `Ping ${r.ms} ms`; } catch (e) { b.textContent = 'Ping failed'; addLogRow({ ts: Date.now(), type: 'error', message: e.message }); }
  setTimeout(() => { b.textContent = 'Ping'; }, 2000);
});
$('#saveProfileBtn').addEventListener('click', saveProfile);
$('#importProfilesBtn').addEventListener('click', importProfiles);
$('#bearer').addEventListener('input', () => { state.bearerRequired = false; });

document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => {
  state[b.dataset.add].push({ key: '', value: '', secret: false });
  renderKv();
}));

for (const id of ['#envRows', '#headerRows']) {
  const el = $(id);
  el.addEventListener('input', (e) => {
    const row = e.target.closest('.kv-row'); if (!row) return;
    const r = state[row.dataset.kind][row.dataset.i];
    r[e.target.dataset.f] = e.target.value;
    if (e.target.dataset.f === 'key' && SECRET_RE.test(r.key) && !r.secret) {
      r.secret = true;
      row.querySelector('[data-f="value"]').type = 'password';
      row.querySelector('[data-act="secret"]').classList.add('on');
    }
  });
  el.addEventListener('click', (e) => {
    const act = e.target.dataset.act; if (!act) return;
    const row = e.target.closest('.kv-row');
    const list = state[row.dataset.kind];
    if (act === 'del') list.splice(row.dataset.i, 1);
    if (act === 'secret') list[row.dataset.i].secret = !list[row.dataset.i].secret;
    renderKv();
  });
}

$('#profiles').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]'); if (!li) return;
  const profiles = loadProfiles();
  if (e.target.dataset.act === 'delprofile') { profiles.splice(li.dataset.i, 1); return storeProfiles(profiles); }
  applyProfile(profiles[li.dataset.i]);
});

$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  state.tab = b.dataset.tab; state.selected = null; state.draft = null; render();
});
$('#search').addEventListener('input', render);
// A recording is read here, in the browser; it is never sent to the backend or anywhere else.
$('#recordingFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const rec = readRecording(await file.text());
  state.recordingError = rec.messages ? null : `${file.name} has no JSON-RPC messages. Make a recording with: npx -y mcp-master-tester record -- <server command>`;
  if (rec.messages) state.recording = { name: file.name, rec };
  state.tab = 'stats'; state.selected = null;
  render();
});
$('#itemList').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-key]'); if (!li) return;
  state.selected = li.dataset.key; state.draft = null; render();
});

$('#detail').addEventListener('click', async (e) => {
  const act = e.target.dataset.act; if (!act) return;
  if (act === 'smoke') return runSmokeTest();
  if (act === 'opentool') { state.tab = 'tools'; state.selected = e.target.dataset.name; state.draft = null; return render(); }
  if (act === 'resetstats') { state.stats = newStats(); return render(); }
  if (act === 'openrec') return $('#recordingFile').click();
  if (act === 'closerec') { state.recording = null; return render(); }
  const item = currentItem();
  const key = item && `${state.tab}:${item.key}`;
  if (act === 'run' || act === 'read') execute();
  if (act === 'schema') $('#schemaView').hidden = !$('#schemaView').hidden;
  if (act === 'reveal') { const i = e.target.previousElementSibling; i.type = i.type === 'password' ? 'text' : 'password'; e.target.textContent = i.type === 'password' ? 'show' : 'hide'; }
  if (act === 'copy') navigator.clipboard.writeText(JSON.stringify(state.results[key], null, 2));
  if (act === 'copylint') {
    const b = e.target;
    navigator.clipboard.writeText(lintMarkdown(state.lint, { serverInfo: state.session?.serverInfo, tools: state.tools.length, size: state.tools.length ? toolListSize(state.tools) : undefined }))
      .then(() => { b.textContent = 'Copied'; }, () => { b.textContent = 'Copy failed'; })
      .finally(() => setTimeout(() => { b.textContent = 'Copy as Markdown'; }, 1500));
  }
  if (act === 'copyprompt') {
    const b = e.target;
    const config = state.session?.config;
    const flags = ['--show-info', ...(config?.protocol && config.protocol !== 'auto' ? ['--protocol', config.protocol] : [])];
    const secrets = Object.keys(config?.headers ?? {}).length + Object.keys(config?.env ?? {}).length > 0;
    const fromCalls = [state.bigResults, state.badErrors, state.hiddenInResults].some((o) => Object.keys(o ?? {}).length);
    navigator.clipboard.writeText(fixPrompt(state.lint, { tools: state.tools, serverInfo: state.session?.serverInfo, recheck: recheckCommand(config, flags), headersLeftOut: secrets, fromCalls }))
      .then(() => { b.textContent = 'Copied'; }, () => { b.textContent = 'Copy failed'; })
      .finally(() => setTimeout(() => { b.textContent = 'Copy as fix prompt'; }, 1500));
  }
  if (act === 'raw') {
    if (state.rawMode) {
      try { state.draft = JSON.parse($('#rawArgs').value || '{}'); } catch (err) { return alertResult(`Invalid JSON: ${err.message}`); }
    } else {
      state.draft = collectArgs($('#argForm'), {}).args; // keep whatever is filled in
    }
    state.rawMode = !state.rawMode;
    renderDetail(item);
  }
  if (act === 'copytrace') {
    const b = e.target;
    navigator.clipboard.writeText(state.history[key][b.dataset.i].traceId)
      .then(() => { b.textContent = 'Copied'; }, () => { b.textContent = 'Copy failed'; })
      .finally(() => setTimeout(() => { b.textContent = 'Copy trace id'; }, 1500));
  }
  if (act === 'rerun') { state.draft = state.history[key][e.target.dataset.i].args; renderDetail(item); }
});

$('#detail').addEventListener('change', (e) => {
  if (e.target.id === 'trace') state.trace = e.target.checked;
  if (e.target.id === 'smokeAll') { state.smoke.all = e.target.checked; renderDetail(); }
  if (e.target.id === 'smokeTimeout') state.smoke.timeout = Math.max(1000, Number(e.target.value) || 30000);
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !$('#modal').open) { e.preventDefault(); execute(); }
});

$('#logToggle').addEventListener('click', () => {
  const p = $('#logPanel'); p.classList.toggle('collapsed');
  $('#logToggle').textContent = `${p.classList.contains('collapsed') ? '▸' : '▾'} Protocol log`;
});
$('#logClear').addEventListener('click', () => { $('#logBody').innerHTML = ''; });
document.querySelectorAll('.log-head [data-f]').forEach((c) => c.addEventListener('change', () => {
  state.logFilters[c.dataset.f] = c.checked;
  document.querySelectorAll('.log-row').forEach((r) => { r.hidden = !state.logFilters[r.dataset.type]; });
}));
$('#logLevel').addEventListener('change', async (e) => {
  if (!e.target.value) return;
  try { await sessionApi('/logging/level', { level: e.target.value }); } catch (err) { addLogRow({ ts: Date.now(), type: 'error', message: err.message }); }
});

// Defaults: the reference "everything" server exercises tools, resources, prompts, logging and elicitation.
$('#command').value = 'npx';
$('#args').value = '-y @modelcontextprotocol/server-everything';
renderKv();
renderProfiles();
render();
