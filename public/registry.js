// Checks a server.json, the file a publisher sends to the official MCP Registry, and builds the
// command it gives a client, exactly as the registry's schema defines it. Clients that follow the
// schema run that command, so an entry that builds a broken one breaks every install from the
// registry, even when the package itself works. Used by `mcp-master-tester registry` and the
// monthly scorecard. No network and no file access here.

export const REGISTRY_API = 'https://registry.modelcontextprotocol.io/v0/servers';

// The command each package type runs with. Only npm and PyPI packages are started for now.
const RUNNER = { npm: 'npx', pypi: 'uvx', oci: 'docker', nuget: 'dnx' };
const TRANSPORTS = ['stdio', 'streamable-http', 'sse'];
const REMOTE_TRANSPORTS = ['streamable-http', 'sse'];
const NAME_RE = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
// The registry rejects version ranges: ^1.2.3, ~1.2.3, >=1.2.3, 1.x, 1.*, and "latest" isn't a version.
const isRange = (v) => /^[\^~<>=]|(^|\.)[xX*](\.|$)|\|\||\s-\s/.test(v) || /^latest$/i.test(v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const filled = (v) => v !== undefined && v !== null && v !== '';
const quote = (s) => `"${String(s).slice(0, 60)}"`;

// A value with {placeholders} filled in from the input's own variables, as the schema defines them.
// Returns { value } or, when a placeholder has no value or default, { missing: [names] }.
export function resolveVariables(value, variables = {}) {
  const missing = [];
  const out = String(value).replace(/\{([^{}]+)\}/g, (whole, name) => {
    const v = isObject(variables) ? variables[name] : undefined;
    const got = v?.value ?? v?.default;
    if (filled(got)) return String(got);
    missing.push(name);
    return whole;
  });
  return missing.length ? { missing } : { value: out };
}

// Arguments from a registry package entry. A value the publisher gave is used as is; an argument with
// no value or default is left out, unless it is required, which makes the server one that can't start
// without configuring it. Values with {placeholders} are filled from the argument's variables.
function registryArgs(list = []) {
  const argv = [];
  for (const a of Array.isArray(list) ? list : []) {
    if (!isObject(a)) continue;
    const raw = a.value ?? a.default;
    const what = a.valueHint ?? a.name ?? a.description ?? 'an argument';
    if (!filled(raw)) {
      if (a.isRequired) return { problem: `needs ${String(what).slice(0, 60)}` };
      continue;
    }
    const r = resolveVariables(raw, a.variables);
    if (r.missing) return { problem: `needs ${String(what).slice(0, 60)}` };
    if (a.type === 'named') argv.push(String(a.name), r.value);
    else argv.push(r.value);
  }
  return { argv };
}

// The command that starts a registry package, or the reason it can't be started unattended.
// c is { type: 'npm' | 'pypi', identifier, version, pkg: the package entry }.
// Environment variables get only the defaults the publisher set; no key or token is ever made up,
// so a server that needs one either starts without it (most still list their tools) or fails to.
export function commandFor(c) {
  const runner = c.type === 'npm' ? 'npx' : 'uvx';
  const spec = c.version ? `${c.identifier}@${c.version}` : c.identifier;
  const runtime = c.pkg.runtimeHint === runner ? registryArgs(c.pkg.runtimeArguments) : { argv: [] };
  const pkgArgs = registryArgs(c.pkg.packageArguments);
  const problem = runtime.problem ?? pkgArgs.problem;
  if (problem) return { problem };
  const rt = runtime.argv.filter((a) => a !== '-y');
  const namesPackage = rt.some((a) => a === c.identifier || a.startsWith(`${c.identifier}@`) || a.startsWith(`${c.identifier}=`));
  const command = [runner, ...(runner === 'npx' ? ['-y'] : []), ...rt, ...(namesPackage ? [] : [spec]), ...pkgArgs.argv];
  const env = {};
  const needs = [];
  for (const v of c.pkg.environmentVariables ?? []) {
    if (!v?.name) continue;
    if (filled(v.default) && !v.isSecret) env[v.name] = String(v.default);
    else if (v.isRequired) needs.push(String(v.name));
  }
  return { command, env, needs };
}

// The same, for a package entry as it appears in server.json.
export const packageCommand = (pkg) => commandFor({ type: pkg.registryType, identifier: pkg.identifier, version: pkg.version, pkg });

// Quotes a command for display, so it can be pasted into a shell.
export const shellLine = (argv) => argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`)).join(' ');

/**
 * Check a server.json and work out how a client would run each package and remote in it.
 * @param {object} doc  the parsed server.json (or the "server" object of a registry API entry)
 * @returns {{ findings: {sev: 'error'|'warn'|'info', target: string, msg: string}[],
 *   runs: { target: string, kind: 'package'|'remote', command?: string[], env?: object, needs?: string[],
 *     url?: string, transport?: string, headers?: object, problem?: string, blocked?: string }[] }}
 *   problem: why no command could be built. blocked: why the built command must not be run.
 */
export function checkServerJson(doc) {
  const findings = [];
  const runs = [];
  const add = (sev, target, msg) => findings.push({ sev, target, msg });
  const top = 'server.json';
  if (!isObject(doc)) {
    add('error', top, 'is not a JSON object');
    return { findings, runs };
  }

  // ---- the server itself
  if (!filled(doc.name)) add('error', top, 'has no "name"; it must be reverse-DNS with one slash, like io.github.you/your-server');
  else if (typeof doc.name !== 'string' || !NAME_RE.test(doc.name) || doc.name.length < 3 || doc.name.length > 200) add('error', top, `"name" ${quote(doc.name)} isn't reverse-DNS with exactly one slash, like io.github.you/your-server`);
  if (!filled(doc.description)) add('error', top, 'has no "description"');
  else if (String(doc.description).length > 100) add('error', top, `"description" is ${String(doc.description).length} characters; the registry allows 100`);
  if (filled(doc.title) && String(doc.title).length > 100) add('error', top, `"title" is ${String(doc.title).length} characters; the registry allows 100`);
  if (!filled(doc.version)) add('error', top, 'has no "version"');
  else if (isRange(String(doc.version))) add('error', top, `"version" ${quote(doc.version)} is a range; the registry needs one exact version, like 1.2.0`);
  if (!filled(doc.$schema)) add('warn', top, 'has no "$schema", so tools can\'t tell which server.json format it follows');
  if (!isObject(doc.repository) || !filled(doc.repository.url)) add('info', top, 'has no "repository"; the registry recommends one, so users can read the code they run');
  const packages = Array.isArray(doc.packages) ? doc.packages : [];
  const remotes = Array.isArray(doc.remotes) ? doc.remotes : [];
  if (doc.packages !== undefined && !Array.isArray(doc.packages)) add('error', top, '"packages" must be a list');
  if (doc.remotes !== undefined && !Array.isArray(doc.remotes)) add('error', top, '"remotes" must be a list');
  if (!packages.length && !remotes.length) add('error', top, 'has no "packages" and no "remotes", so a client has nothing to run or connect to');

  packages.forEach((p, i) => checkPackage(p, i, add, runs));
  remotes.forEach((r, i) => checkRemote(r, i, add, runs));
  return { findings, runs };
}

// Required inputs, secrets with values, and placeholders that nothing fills in.
function checkInputs(list, where, label, add) {
  if (list === undefined) return;
  if (!Array.isArray(list)) { add('error', where, `${label} must be a list`); return; }
  for (const v of list) {
    if (!isObject(v)) { add('error', where, `${label} has an entry that isn't an object`); continue; }
    const name = v.name ?? v.valueHint;
    if (!filled(v.name) && label !== 'packageArguments' && label !== 'runtimeArguments') add('error', where, `${label} has an entry with no "name"`);
    const literal = (x) => filled(x) && !/\{[^{}]+\}/.test(String(x));  // a template like "Bearer {token}" isn't a leaked secret
    if (v.isSecret && (literal(v.value) || literal(v.default))) add('warn', where, `${label} ${quote(name)} is a secret but has a ${literal(v.value) ? 'value' : 'default'}, which every user gets; leave it empty so each client asks for its own`);
    for (const field of ['value', 'default']) {
      if (!filled(v[field])) continue;
      const r = resolveVariables(v[field], v.variables);
      for (const m of r.missing ?? []) {
        const defined = isObject(v.variables) && Object.hasOwn(v.variables, m);
        if (!defined) add('warn', where, `${label} ${quote(name)}: {${m}} isn't in its "variables", so it stays in the ${field} as literal text`);
        else if (v.variables[m]?.isRequired) add('info', where, `${label} ${quote(name)}: users must supply {${m}}`);
      }
    }
    if (v.isRequired && !filled(v.value) && !filled(v.default)) add('info', where, `users must supply ${label === 'environmentVariables' ? 'the environment variable' : label === 'headers' ? 'the header' : 'the argument'} ${quote(name)} before it starts`);
  }
}

function checkArguments(list, where, label, add) {
  if (list === undefined) return;
  if (!Array.isArray(list)) { add('error', where, `${label} must be a list`); return; }
  for (const a of list) {
    if (!isObject(a)) continue;
    if (a.type !== 'positional' && a.type !== 'named') add('error', where, `${label} has an argument whose "type" isn't "positional" or "named"`);
    else if (a.type === 'named' && !filled(a.name)) add('error', where, `${label} has a named argument with no "name" (the flag, like --port)`);
    else if (a.type === 'positional' && !filled(a.value) && !filled(a.valueHint)) add('error', where, `${label} has a positional argument with neither "value" nor "valueHint"`);
  }
  checkInputs(list, where, label, add);
}

function checkPackage(p, i, add, runs) {
  const where = `packages[${i}]${isObject(p) && filled(p.identifier) ? ` ${p.identifier}` : ''}`;
  if (!isObject(p)) { add('error', where, 'is not an object'); return; }
  if (!filled(p.registryType)) add('error', where, 'has no "registryType" (npm, pypi, oci, nuget or mcpb)');
  if (!filled(p.identifier)) add('error', where, 'has no "identifier", the package name');
  const transport = p.transport?.type;
  if (!isObject(p.transport)) add('error', where, 'has no "transport"; for a server that talks over stdin and stdout, use { "type": "stdio" }');
  else if (!TRANSPORTS.includes(transport)) add('error', where, `"transport.type" ${quote(transport)} isn't stdio, streamable-http or sse`);
  else if (transport !== 'stdio' && !/^https?:\/\/\S+$/.test(String(p.transport.url ?? ''))) add('error', where, `a ${transport} transport needs a "url" starting with http:// or https://`);
  // An image can carry its version in the identifier: ghcr.io/x/y:2.3.0 or ...@sha256:...
  const versionInIdentifier = p.registryType === 'oci' && /(:[^/:]+|@sha256:[a-f0-9]+)$/.test(String(p.identifier ?? ''));
  if (!filled(p.version)) {
    if (['npm', 'pypi', 'nuget', 'oci'].includes(p.registryType) && !versionInIdentifier) add('warn', where, 'has no "version", so clients run whatever release is newest, which may not be the one this entry describes');
  } else if (isRange(String(p.version))) add('error', where, `"version" ${quote(p.version)} is a range; the registry needs one exact version`);

  const runner = RUNNER[p.registryType];
  const hint = p.runtimeHint;
  if (Array.isArray(p.runtimeArguments) && p.runtimeArguments.length && !filled(hint)) add('warn', where, 'has "runtimeArguments" but no "runtimeHint"; the schema asks for both, so clients know which command the arguments are for');
  const otherRunner = Object.entries(RUNNER).find(([type, cmd]) => cmd === hint && type !== p.registryType);
  if (runner && otherRunner) add('warn', where, `"runtimeHint" is ${quote(hint)}, which runs ${otherRunner[0]} packages; a ${p.registryType} package runs with ${runner}`);

  // runtimeArguments go to npx or uvx, before the package. A bare word there is read as the package to
  // run, so the server never starts. The usual mistake: the server's own subcommand, such as "mcp".
  // When the runtime arguments name the package themselves (npx --package x cmd, uvx --from x cmd),
  // the bare word is the command to run from it, which is fine.
  const runtimeValues = (Array.isArray(p.runtimeArguments) ? p.runtimeArguments : []).filter(isObject).map((a) => String(a.value ?? a.default ?? ''));
  const namesPackage = runtimeValues.some((s) => s === p.identifier || s.startsWith(`${p.identifier}@`) || s.startsWith(`${p.identifier}=`) || s.endsWith(`=${p.identifier}`) || s.includes(`=${p.identifier}@`) || s.includes(`=${p.identifier}=`));
  let wrongPackage;
  if ((hint === 'npx' || hint === 'uvx') && Array.isArray(p.runtimeArguments) && !namesPackage) {
    let afterFlag = false;
    for (const a of p.runtimeArguments) {
      if (!isObject(a)) continue;
      const v = a.value ?? a.default;
      if (a.type === 'named' || !filled(v)) { afterFlag = false; continue; }
      const s = String(v);
      if (s.startsWith('-')) { afterFlag = !s.includes('='); continue; }
      const isPackage = s === p.identifier || s.startsWith(`${p.identifier}@`) || s.startsWith(`${p.identifier}=`);
      if (!afterFlag && !isPackage) {
        wrongPackage ??= s;
        const built = packageCommand(p);
        add('error', where, `"runtimeArguments" go to ${hint}, before the package, so ${quote(s)} is read as the package to run${built.command ? ` (the command is: ${shellLine(built.command)})` : ''}. Arguments for the server itself belong in "packageArguments".`);
      }
      afterFlag = false;
    }
  }
  // A positional argument with only a valueHint isn't on the command line: clients ask the user for
  // it, or leave it out. Fine for a value each user chooses; wrong for a fixed subcommand.
  for (const a of Array.isArray(p.packageArguments) ? p.packageArguments : []) {
    if (!isObject(a) || a.type !== 'positional' || filled(a.value) || filled(a.default) || a.isRequired) continue;
    add('warn', where, `positional argument ${quote(a.valueHint ?? '?')} has no "value", so clients leave it off the command unless a user types one in. If the server needs it to start (a subcommand such as "mcp"), set "value"; if each user must choose it, set "isRequired".`);
  }
  checkArguments(p.runtimeArguments, where, 'runtimeArguments', add);
  checkArguments(p.packageArguments, where, 'packageArguments', add);
  checkInputs(p.environmentVariables, where, 'environmentVariables', add);

  const run = { target: where, kind: 'package', transport: transport ?? null };
  if (!filled(p.identifier) || !filled(p.registryType)) run.problem = 'the entry is incomplete';
  else if (!['npm', 'pypi'].includes(p.registryType)) run.problem = `${p.registryType} packages aren't supported yet, only npm and pypi`;
  else if (transport !== 'stdio') run.problem = `it serves ${transport ?? 'an unknown transport'}, and only stdio packages are supported yet`;
  else Object.assign(run, packageCommand(p));
  // Never start a command that runs some other package: "npx -y mcp firebase-tools" would fetch and run
  // whatever is published as "mcp".
  if (wrongPackage && run.command) run.blocked = `it would run the package "${wrongPackage}", not this one`;
  runs.push(run);
}

function checkRemote(r, i, add, runs) {
  const where = `remotes[${i}]`;
  if (!isObject(r)) { add('error', where, 'is not an object'); return; }
  const run = { target: where, kind: 'remote', transport: r.type ?? null };
  if (!REMOTE_TRANSPORTS.includes(r.type)) add('error', where, `"type" ${quote(r.type ?? '')} isn't streamable-http or sse`);
  if (!filled(r.url) || !/^https?:\/\/\S+$/.test(String(r.url))) {
    add('error', where, 'needs a "url" starting with https://');
    run.problem = 'it has no usable URL';
  } else {
    const resolved = resolveVariables(r.url, r.variables);
    for (const m of resolved.missing ?? []) {
      const defined = isObject(r.variables) && Object.hasOwn(r.variables, m);
      if (!defined) add('error', where, `the URL uses {${m}}, which isn't in "variables"`);
      else add('info', where, `users must supply {${m}} for the URL`);
    }
    if (resolved.missing) run.problem = `needs ${resolved.missing.map((m) => `{${m}}`).join(', ')}`;
    else {
      run.url = resolved.value;
      const host = (() => { try { return new URL(resolved.value).hostname; } catch { return ''; } })();
      if (resolved.value.startsWith('http://') && !['localhost', '127.0.0.1', '[::1]'].includes(host)) add('warn', where, 'the URL is http://, so tokens and tool results travel unencrypted; use https://');
    }
  }
  checkInputs(r.headers, where, 'headers', add);
  run.headers = {};
  run.needs = [];
  for (const h of Array.isArray(r.headers) ? r.headers : []) {
    if (!isObject(h) || !filled(h.name)) continue;
    const v = h.value ?? h.default;
    const res = filled(v) ? resolveVariables(v, h.variables) : null;
    if (res?.value !== undefined && !h.isSecret) run.headers[h.name] = res.value;
    else if (h.isRequired) run.needs.push(String(h.name));
  }
  runs.push(run);
}
