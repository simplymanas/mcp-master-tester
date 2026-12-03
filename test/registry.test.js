// Tests for public/registry.js: the server.json checks and the command a registry entry gives clients.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkServerJson, packageCommand, resolveVariables, shellLine } from '../public/registry.js';

const base = (extra = {}) => ({
  $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  name: 'io.github.acme/notes', description: 'Notes for agents', version: '1.2.0',
  repository: { url: 'https://github.com/acme/notes', source: 'github' },
  packages: [{ registryType: 'npm', identifier: '@acme/notes-mcp', version: '1.2.0', transport: { type: 'stdio' } }],
  ...extra,
});
const pkg = (extra) => base({ packages: [{ registryType: 'npm', identifier: '@acme/notes-mcp', version: '1.2.0', transport: { type: 'stdio' }, ...extra }] });
const msgs = (r, sev) => r.findings.filter((f) => !sev || f.sev === sev).map((f) => f.msg);

test('a well-formed entry has no findings, and its command is the pinned package', () => {
  const r = checkServerJson(base());
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.runs, [{ target: 'packages[0] @acme/notes-mcp', kind: 'package', transport: 'stdio', command: ['npx', '-y', '@acme/notes-mcp@1.2.0'], env: {}, needs: [] }]);
});

test('the fields the registry requires, and the limits it sets', () => {
  assert.match(msgs(checkServerJson(base({ name: 'notes' })), 'error').join(), /isn't reverse-DNS with exactly one slash/);
  assert.match(msgs(checkServerJson(base({ name: undefined })), 'error').join(), /has no "name"/);
  assert.match(msgs(checkServerJson(base({ description: 'x'.repeat(101) })), 'error').join(), /101 characters; the registry allows 100/);
  for (const v of ['^1.2.0', '~1.2', '>=1.0.0', '1.x', '1.*', 'latest']) assert.match(msgs(checkServerJson(base({ version: v })), 'error').join(), /is a range/, v);
  assert.deepEqual(msgs(checkServerJson(base({ version: '2.1.0-alpha' }))), [], 'a prerelease is an exact version');
  assert.match(msgs(checkServerJson(base({ packages: [], remotes: undefined })), 'error').join(), /nothing to run or connect to/);
  assert.match(msgs(checkServerJson(base({ $schema: undefined })), 'warn').join(), /no "\$schema"/);
  assert.match(msgs(checkServerJson(base({ repository: undefined })), 'info').join(), /no "repository"/);
  assert.match(msgs(checkServerJson('nope'), 'error').join(), /not a JSON object/);
});

test('runtimeArguments that name another package: the Firebase case, and it is never started', () => {
  const r = checkServerJson(pkg({ identifier: 'firebase-tools', version: '14.27.0', runtimeHint: 'npx', runtimeArguments: [{ type: 'positional', value: 'mcp' }] }));
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].sev, 'error');
  assert.match(r.findings[0].msg, /"mcp" is read as the package to run \(the command is: npx -y mcp firebase-tools@14\.27\.0\)/);
  assert.equal(r.runs[0].blocked, 'it would run the package "mcp", not this one');
  // Fine: a flag, a flag's value, the package itself, or a package named with --from / --package.
  for (const runtimeArguments of [
    [{ type: 'named', name: '--node-options', value: '--max-old-space-size=4096' }],
    [{ type: 'positional', value: '--prefer-offline' }],
    [{ type: 'positional', value: '-p' }, { type: 'positional', value: 'typescript' }],
    [{ type: 'positional', value: '@acme/notes-mcp@1.2.0' }],
  ]) {
    const ok = checkServerJson(pkg({ runtimeHint: 'npx', runtimeArguments }));
    assert.deepEqual(msgs(ok, 'error'), [], JSON.stringify(runtimeArguments));
    assert.equal(ok.runs[0].blocked, undefined);
  }
  const uvx = checkServerJson(base({ packages: [{ registryType: 'pypi', identifier: 'acme-mcp', version: '0.4', runtimeHint: 'uvx', transport: { type: 'stdio' },
    runtimeArguments: [{ type: 'named', name: '--from', value: 'acme-mcp==0.4' }, { type: 'positional', value: 'acme' }] }] }));
  assert.deepEqual(msgs(uvx, 'error'), [], 'uvx --from acme-mcp==0.4 acme runs the "acme" command from the package');
});

test('a positional argument with only a valueHint: the Scrapling case', () => {
  const r = checkServerJson(pkg({ packageArguments: [{ type: 'positional', valueHint: 'mcp' }] }));
  assert.match(msgs(r, 'warn').join(), /positional argument "mcp" has no "value", so clients leave it off the command/);
  assert.deepEqual(r.runs[0].command, ['npx', '-y', '@acme/notes-mcp@1.2.0'], 'and it is left off');
  assert.deepEqual(msgs(checkServerJson(pkg({ packageArguments: [{ type: 'positional', value: 'mcp' }] }))), []);
  const required = checkServerJson(pkg({ packageArguments: [{ type: 'positional', valueHint: 'notes_dir', isRequired: true }] }));
  assert.deepEqual(msgs(required, 'warn'), []);
  assert.match(msgs(required, 'info').join(), /users must supply the argument "notes_dir"/);
  assert.equal(required.runs[0].problem, 'needs notes_dir');
});

test('package details: version, runtime hint, secrets, placeholders, transports', () => {
  assert.match(msgs(checkServerJson(pkg({ version: undefined })), 'warn').join(), /has no "version"/);
  assert.deepEqual(msgs(checkServerJson(base({ packages: [{ registryType: 'oci', identifier: 'ghcr.io/acme/notes:1.2.0', transport: { type: 'stdio' } }] })), 'warn'), [], 'an image tag is a version');
  assert.match(msgs(checkServerJson(pkg({ runtimeHint: 'uvx' })), 'warn').join(), /"runtimeHint" is "uvx", which runs pypi packages/);
  assert.match(msgs(checkServerJson(pkg({ runtimeArguments: [{ type: 'positional', value: '--yes' }] })), 'warn').join(), /"runtimeArguments" but no "runtimeHint"/);
  assert.match(msgs(checkServerJson(pkg({ environmentVariables: [{ name: 'ACME_TOKEN', isSecret: true, default: 'sk-123' }] })), 'warn').join(), /is a secret but has a default/);
  assert.deepEqual(msgs(checkServerJson(pkg({ environmentVariables: [{ name: 'AUTH', isSecret: true, value: 'Bearer {token}', variables: { token: { isRequired: true, isSecret: true } } }] })), 'warn'), [], 'a template is not a leaked secret');
  assert.match(msgs(checkServerJson(pkg({ packageArguments: [{ type: 'named', name: '--root', value: '{root_dir}' }] })), 'warn').join(), /\{root_dir\} isn't in its "variables", so it stays in the value as literal text/);
  assert.match(msgs(checkServerJson(pkg({ transport: { type: 'websocket' } })), 'error').join(), /isn't stdio, streamable-http or sse/);
  assert.match(msgs(checkServerJson(pkg({ transport: undefined })), 'error').join(), /has no "transport"/);
  assert.match(checkServerJson(pkg({ registryType: 'nuget' })).runs[0].problem, /nuget packages aren't supported yet/);
  const env = checkServerJson(pkg({ environmentVariables: [{ name: 'LOG', default: 'info' }, { name: 'KEY', isRequired: true, isSecret: true }] })).runs[0];
  assert.deepEqual([env.env, env.needs], [{ LOG: 'info' }, ['KEY']]);
});

test('remotes: transport, https, URL variables and headers', () => {
  const remote = (r) => checkServerJson(base({ packages: undefined, remotes: [r] }));
  const ok = remote({ type: 'streamable-http', url: 'https://notes.acme.dev/mcp', headers: [{ name: 'Authorization', isRequired: true, isSecret: true }] });
  assert.deepEqual(msgs(ok, 'error').concat(msgs(ok, 'warn')), []);
  assert.deepEqual(ok.runs[0], { target: 'remotes[0]', kind: 'remote', transport: 'streamable-http', url: 'https://notes.acme.dev/mcp', headers: {}, needs: ['Authorization'] });
  assert.match(msgs(remote({ type: 'streamable-http', url: 'http://notes.acme.dev/mcp' }), 'warn').join(), /unencrypted/);
  assert.deepEqual(msgs(remote({ type: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' }), 'warn'), [], 'local http is fine');
  assert.match(msgs(remote({ type: 'stdio', url: 'https://x.dev' }), 'error').join(), /isn't streamable-http or sse/);
  assert.match(msgs(remote({ type: 'sse' }), 'error').join(), /needs a "url"/);
  assert.match(msgs(remote({ type: 'sse', url: 'https://{tenant}.acme.dev/sse' }), 'error').join(), /\{tenant\}, which isn't in "variables"/);
  const tenant = remote({ type: 'sse', url: 'https://{tenant}.acme.dev/sse', variables: { tenant: { default: 'eu' } } });
  assert.equal(tenant.runs[0].url, 'https://eu.acme.dev/sse');
});

test('resolveVariables and shellLine', () => {
  assert.deepEqual(resolveVariables('--root={dir}', { dir: { default: '/data' } }), { value: '--root=/data' });
  assert.deepEqual(resolveVariables('{a}-{b}', { a: { value: 'x' } }), { missing: ['b'] });
  assert.equal(shellLine(['npx', '-y', '@acme/mcp@1.0', 'it has spaces', "it's"]), `npx -y @acme/mcp@1.0 'it has spaces' 'it'\\''s'`);
  assert.deepEqual(packageCommand({ registryType: 'pypi', identifier: 'acme-mcp', version: '0.4', packageArguments: [{ type: 'positional', value: 'serve' }] }).command, ['uvx', 'acme-mcp@0.4', 'serve']);
});
