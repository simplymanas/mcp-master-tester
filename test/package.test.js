// Weight budget: this project's promise is to stay small. These tests fail when the published package
// grows past its budget, gains a dependency, or starts shipping files it shouldn't. If a change really
// needs more room, raise the number here in the same pull request and say why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

// Raised from 60 kB at 1.7.0 (config import, outputSchema results, Markdown copy), at 1.8.0 for the
// lockfile diff (public/diff.js, 10 kB of source), and at 1.9.0 for tool-selection evals (public/evals.js
// and the eval command, 17 kB of source), and at 1.13.0 for the December release: the server.json check
// (public/registry.js, 17 kB of source, shared with the scorecard), the freshness rule, and eval with more
// than one provider and server, and at 1.15.0 for session stats and recording (public/stats.js and the
// record command), the hidden-text scan (public/hidden.js) and the web UI's server on node:http instead of
// Express (which removed 65 installed packages), and for 1.16.0: four contributor changes (the token change in
// diff, a result budget and several argument sets for smoke, and a trace id on each tool call). 1.17.0 adds
// cross-spawn (already in the SDK's tree) and argument checks in eval. Room is left for 1.18.0: lint
// --config for a whole setup of servers and tasks. Measure again when it ships.
// Contributor docs and the detailed smoke-test reference moved out of the README to the website and
// CONTRIBUTING.md to keep the README itself small.
const MAX_TARBALL_BYTES = 132_000;   // the .tgz that npm downloads (55 kB at 1.4.0, 64 kB at 1.8.0, 70 kB at 1.9.0, 101 kB at 1.14.0 with spec, 121.6 kB at 1.15.0, 124.2 kB at 1.16.0, 125.6 kB at 1.17.0)
const MAX_UNPACKED_BYTES = 425_000;  // the files once installed (173 kB at 1.4.0, 203 kB at 1.8.0, 224 kB at 1.9.0, 327 kB at 1.14.0 with spec, 392 kB at 1.15.0, 401 kB at 1.16.0, 405 kB at 1.17.0)

// What `npm publish` would upload, without writing a file.
const [packed] = JSON.parse(execSync('npm pack --dry-run --json', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));

test('runtime dependencies are the MCP client SDK and its cross-platform launcher', () => {
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@modelcontextprotocol/client', 'cross-spawn'],
    'A new runtime dependency needs a strong reason: explain it in the pull request and update this list.');
  assert.equal(pkg.optionalDependencies, undefined);
});

// eval calls the Anthropic API through its SDK. It is an optional peer: npm doesn't install it, so
// everyone who never runs eval never downloads it. cli.js loads it only inside eval.
test('the only peer dependencies are the Anthropic SDK, gpt-tokenizer and openai, all optional', () => {
  assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}), ['@anthropic-ai/sdk', 'gpt-tokenizer', 'openai']);
  const cli = readFileSync(path.join(root, 'cli.js'), 'utf8');
  for (const name of ['@anthropic-ai/sdk', 'gpt-tokenizer', 'openai']) {
    assert.equal(pkg.peerDependenciesMeta?.[name]?.optional, true, `${name}: without optional, npm 7+ installs peers automatically`);
    assert.doesNotMatch(cli, new RegExp(`^import .*${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`, 'm'), `${name}: a static import would break every command for users without it`);
  }
  const lint = readFileSync(path.join(root, 'public', 'lint.js'), 'utf8');
  assert.doesNotMatch(lint, /gpt-tokenizer/, 'lint.js also runs in the browser, so the tokenizer is passed in, not imported');
});

test('installing runs no scripts', () => {
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(pkg.scripts?.[hook], undefined, `"${hook}" would run on every user's machine at install time`);
  }
});

test('the published package stays within its size budget', () => {
  const kb = (n) => `${(n / 1000).toFixed(1)} kB`;
  assert.ok(packed.size <= MAX_TARBALL_BYTES, `tarball is ${kb(packed.size)}, budget is ${kb(MAX_TARBALL_BYTES)}`);
  assert.ok(packed.unpackedSize <= MAX_UNPACKED_BYTES, `unpacked size is ${kb(packed.unpackedSize)}, budget is ${kb(MAX_UNPACKED_BYTES)}`);
});

test('only the app is published: no tests, docs images or local files', () => {
  const allowed = /^(LICENSE|README\.md|package\.json|cli\.js|server\.js|record\.js|public\/[\w.-]+\.(js|css|html))$/;
  const unexpected = packed.files.map((f) => f.path).filter((p) => !allowed.test(p));
  assert.deepEqual(unexpected, []);
});

test('the page loads nothing from other hosts', () => {
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const loaded = [...html.matchAll(/<(?:script|link|img|iframe|audio|video|source)\b[^>]*?\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(loaded.length > 0);
  assert.deepEqual(loaded.filter((url) => /^(?:[a-z]+:)?\/\//i.test(url)), [], 'scripts, styles and images must be local files');
  const css = readFileSync(path.join(root, 'public/style.css'), 'utf8');
  assert.doesNotMatch(css, /@import|url\(\s*['"]?(?:https?:)?\/\//i, 'style.css must not load remote fonts or styles');
});

test('the Docker image copies every file the npm package publishes', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const copied = readFileSync(path.join(root, 'Dockerfile'), 'utf8').split('\n')
    .filter((l) => /^COPY\s/.test(l) && !/package(-lock)?\.json/.test(l))
    .flatMap((l) => l.replace(/^COPY\s+/, '').split(/\s+/).slice(0, -1));
  assert.deepEqual(pkg.files.filter((f) => !copied.includes(f)), [], 'add it to a COPY line in the Dockerfile');
});

test('the website uses no inline style attributes, which its Content-Security-Policy would drop', () => {
  const docs = path.join(root, 'docs');
  const pages = readdirSync(docs).filter((f) => f.endsWith('.html')).map((f) => path.join(docs, f));
  for (const page of [...pages, path.join(root, 'public/index.html')]) {
    const html = readFileSync(page, 'utf8');
    if (!/style-src 'self'/.test(html)) continue;
    assert.deepEqual(html.match(/\sstyle="[^"]*"/g) ?? [], [], `${path.relative(root, page)}: move these into a stylesheet`);
  }
});

// The source talks about invisible characters a lot (public/hidden.js): it must write them as escapes,
// so a reviewer sees every character in a file. Tab, newline and carriage return are the exceptions.
test('no file in the repository holds a raw invisible or control character', () => {
  const files = execSync('git ls-files', { cwd: root, encoding: 'utf8' }).split('\n')
    .filter((f) => f && !/\.(png|gif|jpe?g|ico|webp|mp4)$/i.test(f) && f !== 'package-lock.json');
  const invisible = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\u180E\uFE00-\uFE0F\u{E0000}-\u{E01EF}]/u;
  const found = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    text.split('\n').forEach((line, i) => { if (invisible.test(line)) found.push(`${f}:${i + 1}`); });
  }
  assert.deepEqual(found, [], 'write these characters as escapes, such as \\u200B');
});
