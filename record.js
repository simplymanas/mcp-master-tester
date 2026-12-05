// mcp-master-tester record: sit between an MCP client (Claude Code, Cursor, Claude Desktop) and a stdio
// server. Every byte passes through unchanged in both directions; each JSON-RPC message is also written
// to a local file, one JSON object per line, for `mcp-master-tester stats` and the web UI's Stats tab.
//
// The file holds whatever the client and server exchanged, real data included, so it is created
// readable by the user only, in a folder of its own, and nothing is ever sent anywhere.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { SECRET_RE } from './public/forms.js';

export const DEFAULT_RECORDINGS_DIR = path.join(homedir(), '.mcp-master-tester', 'recordings');
const MAX_RAW_CHARS = 500;   // a line that isn't JSON is kept this long, to show what broke a session
export const MAX_LINE_CHARS = 64 * 1024 * 1024; // a line longer than this isn't kept whole (it still passes through)

// A file name that sorts by time and says which server it was: 2026-12-05-140212-node-index.jsonl
export function recordingName(command, now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const words = command.flatMap((part) => path.basename(String(part)).split(/[^A-Za-z0-9]+/)).filter((w) => w && !/^(js|mjs|cjs|py|y)$/i.test(w));
  const slug = words.join('-').toLowerCase().slice(0, 40).replace(/-+$/, '') || 'server';
  return `${stamp}-${slug}.jsonl`;
}

// The command as it goes in the file: a value that looks like a secret (--api-key x, --token=x, or an
// argument right after a flag named like one) is masked, as the web UI masks keys.
export function maskCommand(command) {
  return command.map((part, i) => {
    const s = String(part);
    const eq = s.match(/^(--?[\w-]+)=(.*)$/);
    if (eq && SECRET_RE.test(eq[1])) return `${eq[1]}=••••••`;
    const prev = i > 0 ? String(command[i - 1]) : '';
    if (/^--?[\w-]+$/.test(prev) && SECRET_RE.test(prev) && !s.startsWith('-')) return '••••••';
    return s;
  });
}

// Newline-delimited JSON arrives in chunks that can split a line, or hold several. A line that never
// ends is cut at maxChars, so a stream with no newlines can't make the recorder hold it all in memory;
// onLine then gets the start of it, and what follows up to the next newline is dropped.
export function lineSplitter(onLine, maxChars = MAX_LINE_CHARS) {
  let rest = '';
  let skipping = false;
  return (chunk) => {
    rest += chunk.toString('utf8');
    if (skipping) {
      const nl = rest.indexOf('\n');
      if (nl === -1) { rest = ''; return; }
      rest = rest.slice(nl + 1);
      skipping = false;
    }
    if (rest.length > maxChars && rest.indexOf('\n') === -1) {
      onLine(rest.slice(0, maxChars));
      rest = '';
      skipping = true;
      return;
    }
    let nl;
    while ((nl = rest.indexOf('\n')) !== -1) {
      const line = rest.slice(0, nl).replace(/\r$/, '');
      rest = rest.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  };
}

// One line of the stream as an entry for the recording: a JSON-RPC message, or the raw text.
export function entryFor(dir, line, ts = Date.now()) {
  try {
    const msg = JSON.parse(line);
    if (msg && typeof msg === 'object') return { type: 'rpc', dir, ts, msg };
  } catch {}
  return { type: 'raw', dir, ts, text: line.slice(0, MAX_RAW_CHARS) };
}

/**
 * Run the server, pass everything through, and record. Resolves with the server's exit code.
 * @param {object} o
 * @param {string[]} o.command   the server command and its arguments
 * @param {string} [o.file]      where to write; default DEFAULT_RECORDINGS_DIR/<recordingName>
 * @param {string} [o.cwd]
 * @param {string} o.version     this tool's version, for the file's first line
 * @param {NodeJS.ReadableStream} [o.input]   what the client sends (default process.stdin)
 * @param {NodeJS.WritableStream} [o.output]  where the server's answers go (default process.stdout)
 * @param {(text: string) => void} [o.note]   messages for the user, never on stdout
 */
export function record({ command, file, cwd, version, input = process.stdin, output = process.stdout, note = (t) => process.stderr.write(`${t}\n`) }) {
  const target = file ?? path.join(DEFAULT_RECORDINGS_DIR, recordingName(command));
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const out = createWriteStream(target, { flags: 'a', mode: 0o600 });
  const write = (entry) => out.write(`${JSON.stringify(entry)}\n`);
  write({ type: 'meta', tool: 'mcp-master-tester', version, transport: 'stdio', command: maskCommand(command), startedAt: Date.now() });
  note(`mcp-master-tester record: saving this session to ${target}`);

  return new Promise((resolve) => {
    // On Windows, npx and other launchers are .cmd files, which only start through a shell.
    const child = spawn(command[0], command.slice(1), { cwd, stdio: ['pipe', 'pipe', 'inherit'], shell: process.platform === 'win32' });
    let done = false;
    const finish = (code, extra = {}) => {
      if (done) return;
      done = true;
      write({ type: 'end', ts: Date.now(), code, ...extra });
      out.end(() => resolve(code));
    };
    const fromClient = lineSplitter((line) => write(entryFor('out', line)));
    const fromServer = lineSplitter((line) => write(entryFor('in', line)));
    input.on('data', (chunk) => { fromClient(chunk); if (child.stdin.writable) child.stdin.write(chunk); });
    input.on('end', () => child.stdin.end());
    child.stdin.on('error', () => {});  // the server exited while the client was still writing
    child.stdout.on('data', (chunk) => { fromServer(chunk); output.write(chunk); });
    child.on('error', (err) => { note(`mcp-master-tester record: could not start ${command[0]}: ${err.message}`); finish(127, { error: err.message }); });
    child.on('exit', (code, signal) => finish(code ?? 1, signal ? { signal } : {}));
    // The client stops the server by closing stdin or with a signal; pass a signal on.
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  });
}
