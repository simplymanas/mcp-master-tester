# MCP Master Tester

[![npm version](https://img.shields.io/npm/v/mcp-master-tester.svg)](https://www.npmjs.com/package/mcp-master-tester)
[![npm downloads](https://img.shields.io/npm/dm/mcp-master-tester.svg)](https://www.npmjs.com/package/mcp-master-tester)
[![CI](https://github.com/simplymanas/mcp-master-tester/actions/workflows/ci.yml/badge.svg)](https://github.com/simplymanas/mcp-master-tester/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![GitHub stars](https://img.shields.io/github/stars/simplymanas/mcp-master-tester?style=social)](https://github.com/simplymanas/mcp-master-tester/stargazers)

**Debug any [MCP](https://modelcontextprotocol.io) server in a local web UI, then guard it in CI with lint, a smoke test, a breaking-change diff, tool-selection evals and a registry entry check.**

```bash
npx mcp-master-tester
```

![MCP Master Tester demo: connecting to the reference server, the sidebar switching to Connected, running the echo and get-sum tools, the protocol log, a resource, the lint report and the server info](docs/demo.gif)

Point it at a server, either a local command over stdio or a remote URL over Streamable HTTP or SSE. It lists the server's tools, resources and prompts and gives each one a form, so you can call it and see exactly what comes back, down to every JSON-RPC message. The same lint and smoke test run from the command line and as a [GitHub Action](#github-action).

**[Website and docs](https://simplymanas.github.io/mcp-master-tester/)** · **[Tutorial](https://medium.com/simplymanas/testing-any-mcp-server-step-by-step-with-mcp-master-tester-5b5cf4c0cc35)** · **[Video](https://www.youtube.com/watch?v=XXQ25jPZsh0)** · **[Monthly scorecard: what popular MCP servers send on every request](https://simplymanas.github.io/mcp-master-tester/scorecard.html)** · **[How it works](https://simplymanas.github.io/mcp-master-tester/how-it-works.html)**

**New in 1.15:** lint flags [text aimed at the model](#features) that a person reviewing a tool wouldn't see, such as a message in invisible characters or "don't tell the user"; `lint --format prompt` hands the findings to [a coding agent](#hand-the-findings-to-a-coding-agent) to fix; `record` and the Stats tab show [how a real session used the tools](#record-a-real-session); and the install is down to one dependency and 14 packages. 1.14 added MCP 2026-07-28 and the [`spec` check](#check-the-2026-07-28-rules), 1.13 the [registry entry check](#check-your-registry-entry), 1.11 and 1.10 added the [token budget](#token-budget), counted with OpenAI's tokenizer if you like, 1.9 [tool-selection evals](#tool-selection-evals), 1.8 [catching breaking changes](#breaking-changes) with a lockfile, and 1.6 the [GitHub Action](#github-action). Earlier changes are in the [CHANGELOG](CHANGELOG.md).

Open source and looking for collaborators: see [Contributing](#contributing), first-timers welcome. If it's useful to you, a [star on GitHub](https://github.com/simplymanas/mcp-master-tester) helps other people find it.

---

## Features

- **Every transport:** stdio, Streamable HTTP and SSE. The Node backend proxies all traffic, so remote servers don't hit browser CORS limits.
- **Record a real session:** `record` sits between a client such as Claude Code and a stdio server, and `stats` shows how the session used the tools: calls, failures, timings, the tokens each tool's results add, and the tools never called. See [Record a real session](#record-a-real-session).
- **Spec check for 2026-07-28:** `spec` checks that a server follows the new version's rules (`server/discover`, `resultType`, cache hints, how it rejects a wrong version, method or header), with no tool called. See [Check the 2026-07-28 rules](#check-the-2026-07-28-rules).
- **Every protocol version, including 2026-07-28:** it asks the server with `server/discover` first and connects without the old `initialize` handshake when the server supports 2026-07-28, and the 2025 way when it doesn't. Pick one version instead to check that your server supports it. See [Protocol versions](#protocol-versions).
- **Connection panel:** shows whether you're connected:
  - Not connected, Connecting… or Connected
  - when connected: the server's name and version, the transport, the command or URL, the pid and the protocol version
  - edit any field and click **Reconnect** to apply it
  - one connection attempt runs at a time
  - closing or reloading the tab ends the session and stops the server process
- **Keys and auth:**
  - Environment variables for stdio servers. Headers or a Bearer token for remote ones.
  - Keys named like `*KEY*`, `*TOKEN*`, `*SECRET*` or `*PASSWORD*` are hidden automatically.
  - If a remote server answers **401**, the app prompts for a token and retries. Optionally enable **Diagnose OAuth discovery on 401** to check protected-resource and authorization-server metadata and see issuer matches or mismatches in the token dialog. This fetches advertised metadata without forwarding credentials, never signs in, and does not change token entry.
  - If a stdio server crashes and its error output mentions a missing key, the app offers to add it as an env var and reconnect.
- **Tool forms from the schema:** each tool's `inputSchema` becomes a form, with fields for each type:
  - strings, numbers and integers
  - booleans
  - enums, including `oneOf` / `const` with titles
  - multi-select arrays
  - JSON editors for objects
  - required-field checks before anything is sent, plus an *Edit as JSON* mode
- **Running tools:** set a timeout per call. Progress shows live from `notifications/progress`. Tools marked destructive ask for confirmation, and each tool keeps a call history. Each call sends a new trace id in `_meta` (`traceparent`, W3C trace context), shown in the history with a copy button, so you can find the call in the server's own logs; untick **trace id** next to the timeout if a server rejects unknown `_meta` keys.
- **Result viewer:** shows the result in readable form:
  - text (JSON is pretty-printed), images, audio, resource links and embedded resources
  - `structuredContent`, with multi-line strings broken at each `\n` so text blocks stay readable, and a hint when it only wraps the text output in one string (as Python FastMCP does when a tool returns a `str`)
  - an `isError` tool result shown separately from a protocol error
  - a result whose `structuredContent` breaks the tool's `outputSchema`, shown in full with each problem listed above it (`celsius: must be number`)
  - how long the call took
- **Resources:** static resources and URI templates (fill in the variables, then read). Both text and blob contents display.
- **Prompts:** fill in the arguments and see the messages the prompt returns.
- **Elicitation:** if a server sends `elicitation/create` to ask the user for input, a form built from its `requestedSchema` appears. (URL-mode requests aren't supported yet; see [Limitations](#limitations).)
- **Lint:** checks each tool definition against the spec and against what models handle well:
  - **Spec:** `inputSchema` and `outputSchema` must be of type object, required fields must be defined, names must be valid and unique
  - **Confusable tools:** names that overlap so much a model may pick the wrong one (`get_user` vs `getUsers`), and near-identical descriptions
  - **Descriptions:** missing, very short, never saying when *not* to use the tool, so long they eat context (it's sent with every request), or padded with indentation from the source code; also flags a whole tool list that is too big
  - **Parameters:**
    - missing types or descriptions
    - no `required` list when a parameter has no default
    - free-form strings that list fixed values (should be an enum)
    - strings that should be typed (booleans, numbers, dates, URLs, emails)
    - enums and strings that give no example
    - the same long description pasted into many tools (it's sent once per tool, on every request)
  - **Naming:** non-snake_case names, and names that break the server's own convention
  - **Annotations:** missing readOnly/destructive hints, and tools marked read-only whose name says they change something (`cancel_booking`) or that are marked destructive too
  - **Output size:** list/search tools with no limit or pagination parameter
  - **Text aimed at the model:** what a person reviewing the tool wouldn't see or wouldn't expect a tool to say, in names, titles, descriptions and every string in the input and output schemas:
    - invisible Unicode tag characters that spell out a message are an error, and the finding shows what they say
    - bidirectional controls, zero-width characters, hidden variation selectors and control characters such as terminal escape codes are warnings
    - so are "ignore previous instructions", "don't tell the user", `<IMPORTANT>`-style tags, rules for other tools, HTML comments, and mentions of SSH keys or cloud credentials files
    - the patterns are narrow, to keep false alarms rare (none in the 335 tools of the [survey](https://simplymanas.github.io/mcp-master-tester/survey.html)), so a clean result is not proof that a server is safe
  - **From real calls:**
    - a badge and a warning when a result is over ~10k tokens
    - a badge and a warning when an `isError` result has no useful message for the model to recover from
    - a badge and a warning when a result carries text aimed at the model
  - **The tab count** shows errors + warnings, coloured by the worst one, followed by the info findings in muted text. For example, `2 · 14` means 2 errors or warnings and 14 info suggestions.
  - **Copy as Markdown** puts the report on the clipboard as a table, for an issue or a pull request.
  - **Copy as fix prompt** puts the findings on the clipboard as instructions for a coding agent such as Claude Code, Cursor or Copilot: each finding, the tool's definition as the server sent it, and the command that checks again. See [Hand the findings to a coding agent](#hand-the-findings-to-a-coding-agent).
- **Smoke test:** the **Smoke** tab calls every read-only tool once and shows which ones pass:
  - it fails a tool that doesn't answer in time, crashes the server, throws a protocol error, or returns a result that breaks its `outputSchema`
  - it warns about a result that carries text aimed at the model, such as "ignore all previous instructions" or invisible characters
  - arguments come from your last run of the tool in this session, else from the schema's defaults, examples and enums, else they are made up (and an error for a made-up value is a warning, not a failure)
  - tools that may change data are left out unless you tick the box, and it asks before running them. That means tools not marked read-only, and tools marked read-only but named like a write (`cancel_booking`)
  - click a result to open the tool with the arguments sent and the full result
  - the same test runs from the command line: see [Smoke test in CI](#smoke-test-in-ci)
- **Protocol log:** shows traffic and server output, newest at the bottom:
  - every JSON-RPC frame in both directions, with request → response time
  - the server's stderr
  - `notifications/message` log entries
  - a `logging/setLevel` control, available when the server declares the `logging` capability (otherwise it reads "no logging support")
- **Session stats:** the **Stats** tab shows how the session used the tools, from the same traffic as the protocol log:
  - tool calls, failures and request → response time per tool (median and 95th percentile)
  - the tokens each tool's results add to the context, on average and at most, next to what the tool definitions cost on every request (as a share of a 200k window)
  - the tools never called, and what their definitions cost
  - every request by method, with a **Reset** to count from now. Nothing is stored or sent anywhere.
  - **Open a recording** shows a session saved by [`record`](#record-a-real-session) the same way, read in the browser only
- **Breaking changes:** a [lockfile](#breaking-changes) of your tools, and `diff` in CI to flag what would break callers.
- **Profiles:** saved in your browser. Secrets are never stored, so the app asks for them when you connect. **Import** turns the `mcpServers` JSON from Claude Desktop, Cursor or VS Code into profiles, leaving out secret values.
- **No build step:** Node's own `http` module on the backend and plain JavaScript in the browser. Light and dark themes follow your system setting, or pick one with the button at the top right; the choice is remembered. The ⓘ button next to it shows the version and project links, and the layout works on phone-sized screens.

## Lightweight

Staying small is a goal of this project, and the test suite enforces it.

| | MCP Master Tester 1.17.0 | MCP Inspector 2.15.0 |
|---|---|---|
| Runtime dependencies | 2 | 22 |
| Packages installed | 15 | 121 |
| Size on disk after install | 22 MB | 100 MB |
| The package itself, unpacked | 405 kB | 6.6 MB |

Measured with `npm install <package>` in an empty folder on macOS: MCP Master Tester on 2026-12-26 (from the 1.17.0 package before release), MCP Inspector on 2026-11-12. The two tools differ in scope, so this compares install weight only.

- **Two dependencies:** the official MCP SDK, and cross-spawn, which starts servers the same way on Windows (the SDK already uses it, so it adds no packages). The web UI's server uses Node's own `http` module. (`eval` also needs the Anthropic or OpenAI SDK, and `--tokenizer o200k` needs gpt-tokenizer, each installed only when you use it.) Nearly all of the 22 MB is the SDK and the libraries it uses (the schema library, and since SDK 2.6 the OpenTelemetry API); this project's code is a 126 kB download.
- **No build step, no frontend framework, no install scripts.**
- **Nothing loads from the internet:** no CDN, fonts or analytics. The page's Content-Security-Policy blocks it.
- **A weight budget in the tests** (`test/package.test.js`): a pull request that adds a dependency or pushes the package past its size limit fails CI.

## Screenshots

**Running a tool:** the form built from the tool's schema, the result, call history and the live protocol log.

![Running the echo tool of the reference server: the connection panel shows Connected, the result shows the echoed text, and the protocol log lists every JSON-RPC frame](docs/screenshot-tool.png)

**Lint report:** each finding links to its tool.

![The lint report for the reference server: 0 errors, 0 warnings and 30 info findings, such as string parameters with no example and kebab-case tool names](docs/screenshot-lint.png)

**Smoke test:** every read-only tool called once, with the arguments that were sent.

![The smoke test for the reference server: 9 read-only tools passed, 5 tools not marked read-only were skipped, and each row shows the time taken and the arguments sent](docs/screenshot-smoke.png)

## Quick start

```bash
npx mcp-master-tester
```

Or run from source:

```bash
git clone https://github.com/simplymanas/mcp-master-tester.git
cd mcp-master-tester
npm install
npm start
```

Open **http://127.0.0.1:6280** and click **Connect**. The default fields launch the reference server (`npx -y @modelcontextprotocol/server-everything`), which uses every feature above.

Requires **Node.js 20+**. To use a different port, set `PORT`, for example `PORT=7000 npx mcp-master-tester`. If the port is already taken, it says so and exits instead of starting.

### Run in Docker

The image is published to GitHub Container Registry with every release, so you can run the CLI checks without installing Node, for example in a CI system other than GitHub Actions. Lint a remote server:

```bash
docker run --rm ghcr.io/simplymanas/mcp-master-tester lint --url https://example.com/mcp --header "Authorization: Bearer $TOKEN"
```

Lint a local stdio server by mounting its folder into the container, and running there with `-w`:

```bash
docker run --rm -v "$PWD:/server:ro" -w /server ghcr.io/simplymanas/mcp-master-tester lint -- node dist/index.js
```

`latest` is the newest release. To stay on one version, add a tag: `ghcr.io/simplymanas/mcp-master-tester:1.15` follows the 1.15 releases, and `:1.15.0` never changes. The image is built for `linux/amd64` and `linux/arm64`, so it also runs on Apple Silicon.

The container runs the server with Node 22 on Alpine Linux and the `node_modules` in that folder, so run `npm install` there first. If the server has native add-ons and you installed on macOS or Windows, those won't load in the container: install inside it instead, or lint the server over HTTP. The image has Node only, so servers started with `uvx` or `python` need their own image.

`smoke` and `diff` work the same way, and with `-w` they find `mcp-tools.lock.json` and the other files in your folder. `snapshot` writes the lockfile, so leave `:ro` off for it.

Not in the image: `eval`, which needs the Anthropic or OpenAI SDK, and `--tokenizer o200k`, which needs gpt-tokenizer. Run those with `npx`.

The web UI listens on `127.0.0.1` only, on purpose: it can start commands on the machine it runs on. Inside a container that address is the container's own loopback, so a published port cannot reach it, and the image is not meant to serve the UI. Run the UI on your own machine with `npx mcp-master-tester`, and keep the default host.

#### Build it yourself

The repository has a `Dockerfile`. Build the image once from a checkout:

```bash
docker build -t mcp-master-tester .
```

Then use `mcp-master-tester` in place of `ghcr.io/simplymanas/mcp-master-tester` in the commands above.

## GitHub Action

Runs lint and the smoke test in one step. Each finding shows as an annotation on the workflow run, and the job page gets a summary table. Save this as `.github/workflows/mcp.yml`:

```yaml
name: MCP server checks
on: [push, pull_request]

jobs:
  mcp:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npm ci && npm run build
      - uses: simplymanas/mcp-master-tester@v1
        with:
          command: node dist/index.js
```

For a server in another language, swap the setup and build steps for your own (for Python, `actions/setup-python` and `pip install .`) and set `command`, for example `python -m my_server`. The action itself needs Node.js 20 or newer, which GitHub-hosted runners already have.

A remote server, with only lint, failing on warnings:

```yaml
- uses: simplymanas/mcp-master-tester@v1
  with:
    url: https://staging.example.com/mcp
    headers: |
      Authorization: Bearer ${{ secrets.MCP_TOKEN }}
    checks: lint
    lint-fail-on: warn
```

| Input | What it does |
|---|---|
| `command` | Command that starts a stdio server, e.g. `node dist/index.js`. Split on spaces and run without a shell; use a script if an argument has a space in it. |
| `url`, `sse`, `headers` | A remote server instead: its URL, `sse: true` for the legacy transport, and one `Name: value` header per line |
| `env`, `cwd` | One `KEY=VALUE` per line for a stdio server, and its working directory. The server doesn't see the step's `env:`, apart from `PATH`, `HOME` and a few others, so put what it needs here. |
| `checks` | Any of `lint`, `smoke`, `diff`, `eval`, `registry`, `spec`. Left empty: `lint` and `smoke`, plus `diff` when the lockfile exists, plus `eval` when the cases file exists and `anthropic-api-key` is set. `registry` and [`spec`](#check-the-2026-07-28-rules) run only when listed. |
| `spec-fail-on` | For `spec`: `error` (default, a MUST the server breaks), `warn` (a SHOULD), `info` or `never` |
| `lockfile`, `diff-fail-on` | For `diff`: the lockfile (default `mcp-tools.lock.json`), and `breaking` (default), `warn`, `info` or `never` |
| `lint-fail-on` | `error` (default), `warn`, `info` or `never` |
| `max-tokens`, `max-tool-tokens` | A [token budget](#token-budget) for the whole tool list, and for any one tool. lint fails when either is exceeded. |
| `max-result-tokens` | Fail smoke when any one tool result exceeds this token budget. |
| `tokenizer` | How lint, smoke and diff count tokens: `estimate` (default, characters / 4) or `o200k` (OpenAI's tokenizer, exact). |
| `smoke-fail-on` | `fail` (default), `warn`, `skip` or `never` |
| `tools` | Smoke-test only these tools, comma- or newline-separated, read-only or not. The safest way to choose what runs. |
| `skip`, `all`, `args` | Leave tools out; also run tools that aren't clearly read-only; a JSON file of arguments. As in the [smoke test](#smoke-test-in-ci). |
| `anthropic-api-key`, `eval-cases` | For `eval`: a key from your secrets, and the cases file (default `mcp-evals.json`). Also `eval-model`, `eval-effort`, `eval-pass-rate` and `eval-fail-on`, as in [evals](#tool-selection-evals). |
| `timeout` | Milliseconds for connecting, listing tools, or one tool call (default 30000) |
| `protocol` | `auto` (default) or one [protocol version](#protocol-versions) the server must support, such as `2026-07-28` |

The outputs `lint`, `smoke`, `diff`, `eval`, `registry` and `spec` are `passed`, `failed`, `error` (it couldn't run) or `skipped`. Every check runs even when an earlier one fails, and the step fails if any does.

By default the smoke test only calls tools marked read-only, with made-up arguments. If the server in CI holds anything you care about, list the tools to run in `tools`.

`@v1` follows the latest 1.x release. To stay on one version, use `@v1.15.0` or a commit SHA.

## Lint in CI

The same lint rules run from the command line, so you can check your server's tool definitions on every commit. The command connects to the server, lists its tools, prints the findings and exits non-zero when there are any at your chosen level.

```bash
# stdio: put the server command after --
npx mcp-master-tester lint -- node dist/index.js

# Streamable HTTP (add --sse for the legacy SSE transport)
npx mcp-master-tester lint --url https://example.com/mcp --header "Authorization: Bearer $TOKEN"
```

```text
mcp-master-tester lint · my-server v1.4.0 · 12 tools · stdio

  error  send_mail    required "subject" is not defined in properties
  warn   get_user     name is very close to "getUsers" — models may confuse them; …
  warn   send_mail    missing description — models cannot tell when to use it

Tool list: ~3,150 tokens (descriptions ~1,020, input schemas ~1,690, other ~440)
Largest: send_mail ~610, search_mail ~480, get_user ~350, list_folders ~300, get_thread ~290
Parameters: 6 of 31 have no description

✖ failed: 1 error, 2 warnings, 9 info (add --show-info to list the info findings). Failing on: error.
```

| Option | What it does |
|---|---|
| `--fail-on <level>` | Exit 1 at `error` (default), `warn` or `info` findings, or `never` |
| `--format <format>` | `text` (default), `json`, `github` for GitHub Actions annotations, or `prompt` for a [coding agent](#hand-the-findings-to-a-coding-agent) |
| `--show-info` | List info findings too (they're always counted) |
| `--max-tokens <n>`, `--max-tool-tokens <n>` | A [token budget](#token-budget) for the whole tool list, and for any one tool. Over it is an error. |
| `--tokenizer <name>` | `estimate` (default) or `o200k`: how to count tokens for the size and the budgets. See [Token budget](#token-budget). |
| `--env KEY=VALUE`, `--cwd <dir>` | Environment and working directory for a stdio server |
| `--url <url>`, `--sse`, `--header "Name: value"` | Connect to a remote server |
| `--protocol <version>` | `auto` (default) or one [protocol version](#protocol-versions) the server must support, such as `2026-07-28` |
| `--timeout <ms>` | Give up after this long (default 30000) |

Exit codes: `0` passed, `1` findings at or above `--fail-on`, `2` the server couldn't be started or reached, or the options were wrong. If a stdio server crashes on start, its stderr is printed.

**GitHub Actions:**

```yaml
- run: npm ci && npm run build
- run: npx -y mcp-master-tester lint --format github --fail-on warn -- node dist/index.js
```

With `--format github`, each finding shows up as an annotation on the workflow run.

### Hand the findings to a coding agent

`--format prompt` prints the findings as a prompt for a coding agent such as Claude Code, Cursor or Copilot. Run it in your server's repository and paste the output in, or save it to a file:

```bash
npx mcp-master-tester lint --format prompt -- node dist/index.js > lint-fixes.md
```

The prompt groups the findings by tool, errors first, and shows each tool's definition as the server sent it, so the agent can find the code that builds it. It tells the agent not to rename tools (a rename breaks clients) and ends with the lint command that checks again, with the same options. Header values and environment variables are left out of that command, because they often hold tokens. Info findings are left out unless you add `--show-info`. The exit code is the same as with any other format. The web UI's Lint tab has the same prompt on a **Copy as fix prompt** button.

The definitions come from the server, so the prompt marks them as data to fix, not instructions to follow, and writes every invisible or control character as a `\u` escape. A hidden message can't reach the agent unseen, and you can see it too. Read the prompt before you hand it over, as you would anything you paste into an agent.

### Token budget

A client sends your whole tool list to the model with every request, so it's worth knowing when it grows. Lint warns at about 10,000 tokens. With a budget of your own, going over it is an error, so CI fails and each new tool becomes a decision rather than something that just happens:

```bash
npx mcp-master-tester lint --max-tokens 6000 --max-tool-tokens 800 -- node dist/index.js
```

```text
  error  search_mail  all 14 tool definitions add up to ~6,420 tokens, over the budget of 6,000; largest: search_mail ~910, …
```

The summary under the findings says where the size comes from (descriptions, input schemas, output schemas) and names the largest tools, so you know what to trim first. In the GitHub Action, set `max-tokens` and `max-tool-tokens`. Ways to get under a budget, and what each costs, are in [Shrinking an MCP tool list](https://simplymanas.github.io/mcp-master-tester/shrink-tool-list.html).

By default tokens are estimated as the characters of each tool definition, as compact JSON, divided by four. Real tokenizers usually count somewhat fewer: about 13% fewer across the servers in the [survey](https://simplymanas.github.io/mcp-master-tester/survey.html). For exact counts, use `--tokenizer o200k` (OpenAI's tokenizer, the one the monthly [scorecard](https://simplymanas.github.io/mcp-master-tester/scorecard.html) counts with, so the two agree). It needs the `gpt-tokenizer` package, which isn't installed with MCP Master Tester:

```bash
npx -p mcp-master-tester -p gpt-tokenizer mcp-master-tester lint --tokenizer o200k --max-tokens 6000 -- node dist/index.js
```

Or add it to your project with `npm install --save-dev gpt-tokenizer`. In the GitHub Action, set `tokenizer: o200k` and the action installs it. Anthropic doesn't publish a tokenizer for current Claude models, so Claude's count will differ a little from either.

### Time-sensitive tools

A price, a stock level or an order status goes stale, and an agent can't tell a result from an hour ago from one fetched now unless the result says so. MCP results carry no HTTP headers, so the time has to be in the result, and only the output schema can promise it's there. List your time-sensitive tools, and lint fails unless each one's output schema has a source timestamp that's required and can't be null:

```bash
npx mcp-master-tester lint --time-sensitive get_price,get_stock -- node dist/index.js
```

```text
  error  get_price  output field "as_of" can be null, so a result without its source time still passes — make it required and non-null, and have the tool fail rather than leave it out
  warn   get_price  outputSchema has no fetched-at time (such as "fetched_at"), so a cached copy can't be told from a fresh read
  info   get_quote  returns "price", which usually goes stale, but isn't listed as time-sensitive; ...
```

A source timestamp is a field such as `source_updated_at`, `updated_at`, `last_modified` or `as_of`, at any depth. A tool you didn't list but that returns prices, statuses or stock levels gets an info finding, since an unlisted tool is treated as timeless. In the GitHub Action, set `time-sensitive-tools`.

## Smoke test in CI

A smoke test answers a different question from lint: not "are the tool definitions good?" but "do the tools actually work?". The command calls each read-only tool once and fails if one doesn't answer properly.

```bash
npx mcp-master-tester smoke -- node dist/index.js
```

```text
mcp-master-tester smoke · my-server v1.4.0 · 6 tools · stdio

  pass  ping_db           2 ms
  pass  get_weather      48 ms
  warn  find_user         3 ms  returned an error for the made-up "id": No user with id "test". Ids look like "u_1".
  fail  get_report       12 ms  result breaks its outputSchema: … data/celsius must be number
  fail  slow_query    30001 ms  no answer: timed out after 30001 ms
  skip  delete_user             not marked read-only

✖ failed: 2 failed, 1 warning, 2 passed, 1 skipped. Failing on: fail.
```

**What runs, and how far to trust it.** `readOnlyHint` is the server describing itself. If a tool is mislabelled, the smoke test calls a tool that writes. So choose by what is at stake:

| The server | Use | What runs |
|---|---|---|
| Holds real data, or isn't yours | `--tool a --tool b` | Exactly the tools you name. An allow-list is the only mode that doesn't rely on the server's own labels. |
| A local or test instance | no flag | Tools marked `annotations.readOnlyHint: true`, except those whose name or other annotations contradict it: named like a write (`cancel_booking`, `booking_delete`), or marked destructive as well. |
| A throwaway instance | `--all` | Every tool. |

The name check only catches careless labels. A `get_quote` that also fires a webhook looks read-only to any tool, which is why the allow-list comes first. If no tool runs at all, the command fails, because a run that called nothing has proved nothing.

How the arguments are chosen, how each answer is judged, and how to list the skips you expect (`--skip` with `--fail-on skip`) are in the [docs](https://simplymanas.github.io/mcp-master-tester/guide.html#smoke-args).

**Give real arguments** to turn warnings into real checks. Print what would be sent, replace the made-up values, and pass the file back:

```bash
npx mcp-master-tester smoke --print-args -- node dist/index.js > smoke.json
# edit smoke.json, for example:
#   { "find_user": { "id": "u_1" }, "search": [{ "q": "" }, { "q": "mcp", "page": 2 }] }
npx mcp-master-tester smoke --args smoke.json -- node dist/index.js
```

An entry in `--args` can be a single object or a non-empty array of objects to run the tool once per set (labelled `search #1`, `search #2`, and so on). `--print-args` prints one set per tool.

| Option | What it does |
|---|---|
| `--all` | Also run tools that aren't clearly read-only. They may change data. |
| `--tool <name>` | Run only this tool (repeatable), read-only or not. The safest way to choose what runs. |
| `--skip <name>` | Leave this tool out (repeatable). With `--fail-on skip`, this is how you list the skips you expect. |
| `--args <file>` | JSON file of arguments: `{ "tool_name": { "param": "value" } }` or an array of argument objects per tool |
| `--max-result-tokens <n>` | Fail when a result exceeds this many tokens. Without a limit, smoke warns above about 10,000 tokens. Use `--tokenizer o200k` for exact counts instead of the default characters / 4 estimate. |
| `--print-args` | Print the arguments that would be sent, and run nothing |
| `--fail-on <level>` | Exit 1 on `fail` (default), also on `warn`, also on `skip` (a tool went untested and you didn't leave it out yourself), or `never` |
| `--timeout <ms>` | How long each tool may take (default 30000) |

`--format`, `--env`, `--cwd`, `--url`, `--sse`, `--header` and `--protocol` work as they do for `lint` (except `--format prompt`, which only `lint` has), and so do the exit codes. A misspelt tool name in `--tool`, `--skip` or the `--args` file is an error (exit 2), so a renamed tool can't quietly drop out of the test.

In GitHub Actions, the [action](#github-action) runs it for you.

## Breaking changes

A lockfile records your server's tools. In CI, `diff` compares the live server with it, so a pull request that renames a parameter or drops a tool fails before your users' agents do.

```bash
npx mcp-master-tester snapshot -- node dist/index.js   # writes mcp-tools.lock.json; commit it
npx mcp-master-tester diff -- node dist/index.js       # in CI: exit 1 on a breaking change
```

```text
  breaking  get_user     parameter "org": new required parameter, so existing calls without it fail
  breaking  get_weather  output field "celsius": no longer always present
  warn      search       description changed (412 → 980 characters): models read it on every request, so check the new text
  info      export_csv   new tool

Tool list: ~2,300 → ~2,712 tokens (+412, +18%)
Per tool: search +142, export_csv +131 (new), get_user +96, get_weather +43
```

The last two lines show what the change costs on every request, in total and per tool. They are for information and never fail the run. They are counted on the fields the lockfile keeps, so the total can differ slightly from lint's. `--tokenizer o200k` counts them exactly, as in `lint`.

| Level | What counts |
|---|---|
| `breaking` | A tool or parameter removed; a new required parameter; a narrower type, enum or limit on an input; an output field removed, no longer always present, or of a new type; the outputSchema removed |
| `warn` | A changed description (models act on it, and a changed description is how a tool can be repurposed), annotation or default, or a schema change it can't classify |
| `info` | A new tool, optional parameter or output field; a wider type |

`--fail-on breaking` is the default; `warn`, `info` and `never` are the others. `--lock <file>` reads another lockfile, and `snapshot --out <file>` writes one. When a change is intended, run `snapshot` again and commit the new lockfile in the same pull request. The [GitHub Action](#github-action) runs `diff` by itself once `mcp-tools.lock.json` is in the repo.

The lockfile has no dates or server version, so it only changes when the tools do.

It works on servers you depend on but don't own, too: a scheduled `diff --fail-on info` names any tool a server update adds before it reaches your agents ([recipe](https://simplymanas.github.io/mcp-master-tester/guide.html#diff-upstream)).

## Tool-selection evals

Lint checks how your tools are written; `eval` checks whether a model actually picks the right one. List requests a user might make and the tool each should lead to, in `mcp-evals.json`:

```json
[
  { "prompt": "What's the weather in Paris tomorrow?", "expect": "get_forecast", "args": { "city": "Paris" } },
  { "prompt": "Find the user with email ana@example.com", "expect": ["find_user", "search_users"] },
  { "prompt": "Thanks, that's all", "expect": null }
]
```

```bash
export ANTHROPIC_API_KEY=...
npx -p mcp-master-tester -p @anthropic-ai/sdk mcp-master-tester eval -- node dist/index.js
```

```text
  pass   get_forecast              What's the weather in Paris tomorrow?
  fail   find_user / search_users  Find the user with email ana@example.com
                                   → called "get_user", expected "find_user" or "search_users"
  pass   (no tool)                 Thanks, that's all

✖ failed: 2 of 3 passed (66%), 1 failed, 0 errors; needs 100%. Failing on: fail.
Mixed up: find_user/search_users → get_user. Clearer descriptions usually fix this.
Tokens: 14,670 in, 930 out.
```

Each case is one request to the Anthropic API, with your server's real tool list and a short neutral system prompt. Nothing is called on the server. `expect` is a tool, a list of acceptable tools, or `null` when no tool fits; `args` lists values the call must have (strings ignore case; other arguments are ignored).

The call's arguments are also checked against the tool's `inputSchema`: a missing required parameter, a wrong type or a value outside an `enum` (matched exactly) fails the case. A parameter name the schema doesn't list is reported as an invented parameter, and fails the case when the schema sets `additionalProperties: false`.

- `--model` picks the model (default `claude-opus-5-5`, or `"model"` in the cases file); `--effort` sets its effort.
- Models vary a little between runs, so `--pass-rate 90` passes when 90% of cases do. `--fail-on never` only reports.
- The Anthropic SDK is installed only for `eval`, so no other command needs it: use `npx -p` as above, or `npm install --save-dev @anthropic-ai/sdk`. The [GitHub Action](#github-action) installs it for you.

### Compare models, and add other servers' tools

A confusable pair can trip one model and not another. Give `--model` more than once, and each case runs on each model; prefix OpenAI models with `openai:`. The report gives each model's pass rate and lists the cases where they differ:

```bash
npx -p mcp-master-tester -p @anthropic-ai/sdk -p openai mcp-master-tester eval \
  --model claude-opus-5-5 --model openai:<model> -- node dist/index.js
```

```text
Compared:
  claude-opus-5-5   12 of 12 passed (100%)
  openai:<model>    10 of 12 passed (83%)

Different results on 2 cases:
  find_user  Find the user with email ana@example.com
               claude-opus-5-5: pass
               openai:<model>: called "get_user"
```

In a real agent, your tools sit next to other servers' tools. `--with other.lock.json` adds another server's tool list, saved with `snapshot --out other.lock.json`, and runs every case with and without it, so you can see whether a larger list changes the model's choice. A pick of the other server's look-alike is reported under its own name (`other.lock.json/search`) and fails the case.

Each extra model or `--with` multiplies the requests, and each request is billed. OpenAI models need `OPENAI_API_KEY` and the `openai` package (`npx -p openai`, or `npm install --save-dev openai`). `OPENAI_BASE_URL` points it at any API compatible with OpenAI's Chat Completions, such as a local model server. `--effort` applies to Claude models only. In the GitHub Action, set `eval-model` to a comma-separated list, `openai-api-key`, and `eval-with`.

## Check your registry entry

Publishing to the [official MCP Registry](https://registry.modelcontextprotocol.io) means writing a `server.json`, and clients build the command that starts your server from it. An entry can pass the registry's validation and still give a command that doesn't start the server. `registry` checks the file the way the registry's schema defines it, and shows the command clients will run:

```bash
npx mcp-master-tester registry server.json --start
npx mcp-master-tester registry --name io.github.you/your-server   # an entry already published
```

```text
  error  packages[0] firebase-tools  "runtimeArguments" go to npx, before the package, so "mcp" is read as the
                                     package to run (the command is: npx -y mcp firebase-tools@14.27.0).
                                     Arguments for the server itself belong in "packageArguments".

How a client runs it:
  packages[0] firebase-tools  npx -y mcp firebase-tools@14.27.0
```

It checks the fields the registry requires (a reverse-DNS `name`, a `description` of 100 characters or fewer, an exact `version`, not a range) and the mistakes that break installs:
- arguments for the server put in `runtimeArguments`, which go to `npx` or `uvx` instead
- a positional argument with only a `valueHint`, which clients leave off the command
- a missing `runtimeHint`, or one for the wrong kind of package
- a secret with a default every user gets
- `{placeholders}` with nothing to fill them
- remote URLs that aren't https

`--start` runs each npm and PyPI package, and connects to each remote, exactly as the entry says, and lists the tools. It runs the package, so use it on your own servers or ones you trust. It never starts a command that would run a different package from the one named. Pass any keys a server needs with `--env` or `--header`. In the [GitHub Action](#github-action), add `registry` to `checks`; it needs no `command` or `url`.

## Check the 2026-07-28 rules

Protocol version 2026-07-28 adds rules a server has to follow: answer `server/discover`, put `resultType` on every result and cache hints on the list results, reject a version or method it doesn't support with the right error, and, over HTTP, reject a request whose headers contradict its body. Servers built on an SDK that supports 2026-07-28 mostly get these right; a server written by hand, or one behind a gateway, may not. `spec` checks them:

```bash
npx mcp-master-tester spec -- node dist/index.js
npx mcp-master-tester spec --url http://localhost:3000/mcp
```

```text
mcp-master-tester spec · my-server v1.2.0 · Streamable HTTP · protocol 2026-07-28

  error  tools/list  result has no ttlMs and no cacheScope. Add ttlMs (how many milliseconds a client
                     may reuse it; 0 for never) and cacheScope ("private" if it differs per user).
  error  headers     accepted a request whose Mcp-Method header ("tools/list") contradicts its body
                     ("server/discover"). Check the Mcp-Method, Mcp-Name and MCP-Protocol-Version
                     headers against the body, and reject a mismatch.

Checked against 2026-07-28 with 10 requests; no tool was called.
✖ failed: 2 errors, 0 warnings, 0 info. Failing on: error.
```

It calls no tools. It asks what any client would (`server/discover`, and each list the server declares, `tools/list` twice), then sends a few requests that are wrong on purpose, to see that the server rejects them. None of them can change anything:
- a request for protocol version `1999-01-01`
- a method that doesn't exist
- a resource that doesn't exist
- over HTTP, a request whose `Mcp-Method` header says `tools/list` while its body says `server/discover`

On stdio these go to a second copy of the server, so the version probe is the first thing it hears, as it would be from a client with a version the server lacks.

| Rule | Level | From the spec |
|---|---|---|
| The server supports 2026-07-28 | error | Versioning |
| `server/discover` answers with `supportedVersions` and `capabilities` | error | Discovery (MUST) |
| `server/discover` names the server in `_meta` `io.modelcontextprotocol/serverInfo` | warn | Discovery (SHOULD) |
| Every result has `resultType` | error | Results (MUST) |
| `server/discover`, the list results and `resources/read` carry `ttlMs` (0 or more) and `cacheScope` (`public` or `private`) | error | Caching (MUST) |
| `tools/list` comes back the same, in the same order, when asked twice | warn | Tools (SHOULD) |
| An unsupported version gets `-32022` with `data.supported`, and HTTP 400 | error | Versioning, Streamable HTTP (MUST) |
| An unknown method gets `-32601`, and HTTP 404 | error | Streamable HTTP (MUST) |
| A header that contradicts the body gets HTTP 400 and `-32020` (HeaderMismatch) | error | Streamable HTTP (MUST) |
| A missing resource gets `-32602`, not the older `-32002` | warn | Resources |
| No `notifications/message` unless the request asked for a log level | error | Logging (MUST NOT) |
| No `Mcp-Session-Id` header | warn | Streamable HTTP |
| Deprecated features in use: the `logging` capability, the HTTP+SSE transport | info | Deprecated |

A server that speaks only 2025 versions gets a single error saying so; `--fail-on never` reports without failing. `--fail-on warn` also fails on the SHOULD rules. In the [GitHub Action](#github-action), add `spec` to `checks`.

`spec` covers what a server author most often gets wrong, with a fix for each, on stdio as well as HTTP. For a full conformance run over HTTP, the MCP project's own [conformance suite](https://github.com/modelcontextprotocol/conformance) tests many more scenarios.

## Record a real session

Lint sees the tool definitions; a real session shows what a model does with them. `record` sits between a client (Claude Code, Cursor, Claude Desktop) and a stdio server: it passes every message through unchanged and saves each one to a file. Put it in front of the server's command in the client's config:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "mcp-master-tester", "record", "--", "node", "/path/to/dist/index.js"]
    }
  }
}
```

Use the client as usual. Each session goes to a new file in `~/.mcp-master-tester/recordings/`, and the path is printed on stderr. With `--out <file>`, every session is added to that one file, and `stats` adds them up and says how many there were. Then:

```bash
npx mcp-master-tester stats ~/.mcp-master-tester/recordings/2026-12-05-140212-node-index.jsonl
```

```text
mcp-master-tester stats · 2026-12-05-140212-node-index.jsonl
my-server 1.4.0 · protocol 2025-11-25 · 38 min · 214 requests

Tool calls:       212, 9 failed
Tool definitions: ~41,200 tokens (21% of a 200k window), on every model request
Tool results:     ~186,000 tokens (93% of a 200k window), added once each

Tool            Calls  Failed  p50 / p95 ms  Avg tokens  Largest
search_issues      64       0     220 / 900     ~4,100   ~9,800
get_issue          58       2      90 / 310     ~1,200   ~3,400

Not called (27 of 41), ~12,300 tokens of definitions on every request:
  archive_issue, admin_set_role, ...
```

- **Tool results fill the context too.** Lint never sees them; here each tool's average and largest result shows which tools need a smaller answer, a limit or a fields parameter.
- **Tools never called** still cost their definitions on every request. They are the first to leave out of a client's allowlist.
- **Lines that aren't JSON-RPC** are counted: a server that prints anything else to stdout can break its client.
- **A recording is treated as untrusted** when read, by `stats` and the web UI alike, so a file someone sends you can't break either. Values of the wrong type are left out.
- `--format json` gives the same numbers for a script. In the web UI, the **Stats** tab opens the same file with **Open a recording**, and shows the live session's numbers the same way.

The file holds what the client and server exchanged, real data included. It is created readable by you only, values of arguments named like keys or tokens are masked in its first line, and nothing is ever sent anywhere: delete the file when you're done. `record` works with stdio servers; for a remote server, connect the web UI to it and use the Stats tab.

## Alternatives

Two other tools cover parts of the same ground, and they work well alongside this one. As of 3 December 2026, going by each project's own documentation:

| | [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) (official) | [QAmcp](https://qamcp.dev) | MCP Master Tester |
|---|---|---|---|
| Call tools by hand | Web UI and a terminal UI | No; it points to the Inspector for this | Web UI |
| Command line for CI | Yes, with JSON output and a strict schema check | Yes, plus a pre-commit hook | Yes, with text, JSON or GitHub annotations |
| GitHub Action | — | Yes, fails under a score | Yes, runs every check below |
| Sign in with OAuth | Yes | Checks the login flow | No: pass a token as a header |
| A score out of 100 | — | Yes, from fixed weighted checks | No: findings with a severity |
| Security checks on what tools say and return | — | Yes: hidden instructions, leaked secrets | Yes: hidden characters and instructions aimed at the model, in definitions and results; no secret scanning |
| Calls tools automatically | Only the ones you name | Read-only ones | Read-only ones, holding back any whose name says they write |
| Size of the tool list in tokens | — | A tip, not scored | Measured, with a budget that fails CI |
| Tool definitions linted | Schema portability (`--strict`) | Descriptions and safety labels | Spec, descriptions, look-alike tools, labels, parameters, size, hidden instructions |
| Changes between versions | — | Reports tool changes since the last run, can fail CI | Lockfile diff that grades each change as breaking, warning or additive |
| Does a model pick the right tool | — | — | `eval`, with Claude, OpenAI or a compatible local model |
| Registry entry (server.json) | — | — | `registry`, and the command clients would run |
| Hosted test and uptime monitoring | — | Yes, with paid plans | No: everything runs on your machine or in your CI |

— means the project's documentation doesn't mention it. If anything here is wrong or out of date, please [open an issue](https://github.com/simplymanas/mcp-master-tester/issues) and I'll fix it.

In short: the Inspector is the reference client, with OAuth and the newest protocol features. QAmcp gives a quick score with security checks, and monitors a deployed server. MCP Master Tester is for the server you're building: the questions a model's point of view raises (how big, how clear, will it pick the right tool) and the changes a pull request makes.

## Connecting to servers

| Server type | Settings |
|---|---|
| Local npm package | stdio → Command `npx`, Arguments `-y @modelcontextprotocol/server-filesystem /path/to/dir` |
| Local script | stdio → Command `python`, Arguments `my_server.py`, Working dir as needed |
| Needs an API key | stdio → **+ var** → `GITHUB_PERSONAL_ACCESS_TOKEN` = `…` (hidden automatically) |
| Remote (current spec) | Streamable HTTP → URL `https://host/mcp`, plus a Bearer token if required |
| Remote (legacy) | SSE → URL `https://host/sse` |

Shortcut: <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>Enter</kbd> runs the selected tool, prompt or resource.

### Protocol versions

MCP [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) is stateless: there is no `initialize` handshake and no session, each request carries the protocol version itself, and servers describe themselves through `server/discover`. Servers built on older SDKs still expect `initialize`, so both kinds will be around for a while.

By default (`auto`), MCP Master Tester asks the server with `server/discover` first, and connects without a handshake if it supports 2026-07-28. Otherwise it connects with `initialize`, using the newest version both sides know. Either way, the version it settled on is shown in the connection panel and the server info, at the top of each command's output, and as `protocolVersion` in JSON output.

To check that your server supports a version, pick it in the **Protocol** menu, or pass `--protocol 2026-07-28` (or `2025-11-25`, `2025-06-18`, …). If the server doesn't support it, the connection fails and the command exits with code `2`.

On 2026-07-28 connections:
- A server that asks for input returns `input_required`, and the elicitation form appears as before. Your answer is sent with the retried call.
- The log level you choose is sent with each request, since `logging/setLevel` is gone.
- List changes arrive on a `subscriptions/listen` stream, opened for you when the server says its lists can change.
- **Ping** asks `server/discover`, because `ping` is gone too.
- Lists are always fetched from the server, even when its `ttlMs` would allow a cached copy.

On stdio, the `server/discover` question goes to a short-lived second copy of the server, because some older servers exit when the first message isn't `initialize`. A server that never answers is taken to be an older one after half the `--timeout`. To skip the question, name the version with `--protocol`.

## How it works

```
Browser UI ──REST──▶ Node backend ──MCP──▶ your server (stdio | Streamable HTTP | SSE)
           ◀──SSE───  (one MCP Client per session; streams RPC frames, stderr, logs, elicitations)
```

The full walk-through, from the messages on the wire to the backend, lint, the smoke test, the lockfile diff, evals and the registry check, is on the website: [How MCP Master Tester works](https://simplymanas.github.io/mcp-master-tester/how-it-works.html). The project layout, the REST API and how to run the tests are in [CONTRIBUTING.md](CONTRIBUTING.md#set-up).

## Security

- The backend listens on **`127.0.0.1` only**, because it can run any command you enter in the stdio form. Don't expose it on a network.
- Requests with a `Host` header other than `127.0.0.1` or `localhost` are rejected, which blocks DNS-rebinding attacks from malicious websites.
- Requests with an `Origin` other than the app itself are rejected, so another website open in your browser can't call the backend.
- Everything a server sends (names, descriptions, schemas, results, logs) is treated as untrusted and escaped before display. Lint and smoke also flag text in it that is aimed at the model (see [Lint](#features)), and the command line drops control characters (terminal escape codes) from everything it prints except its own colours. A Content-Security-Policy backs that up: injected script and event handlers don't run, and the page can't load or send anything outside the app.
- Secrets stay in memory in the browser tab and backend process. Profiles save names only, never values.
- Closing or reloading the tab ends the session, so stdio server processes don't keep running in the background.
- Tools are only run when you click Run. Tools marked destructive ask for confirmation first.
- The smoke test calls tools without a click for each one, so it only runs tools the server marks read-only, and holds back any whose name or annotations contradict that. The label is still the server's own claim: point the smoke test at a test instance, or name the tools yourself with `--tool`.

## Limitations

- No browser login (OAuth) flow for remote servers. Use a Bearer token or custom headers instead.
- Sampling (`sampling/createMessage`) and roots are not advertised to servers. Both are deprecated as of protocol version 2026-07-28.
- URL-mode elicitation is not advertised to servers, so they can only ask for input with a form.

## Contributing

This project is better with more people testing more MCP servers. All contributions are welcome, from typo fixes to new features.

### Ways to help

- **Try it on your MCP server** and [open an issue](https://github.com/simplymanas/mcp-master-tester/issues) for anything that breaks or looks wrong. Real-world servers are the best test suite.
- **Pick up a roadmap item** below. Comment on its issue first (or open one) so we don't duplicate work.
- **Improve the lint rules:** suggest checks that catch tool definitions models struggle with. The rules live in [`public/lint.js`](public/lint.js), each with a case it must flag and a near-miss it must not flag in [`test/lint.test.js`](test/lint.test.js). Open an issue with the idea, or a PR with the rule and its tests.
- **Improve the docs:** add examples of configs for popular servers, write guides, or add screenshots.
- **Share it** with people building on MCP. ⭐ Stars help others find the project.

### Roadmap: help wanted

| Item | Difficulty |
|---|---|
| OAuth 2.1 sign-in for remote servers | Hard |
| Roots support, for servers that still use them (deprecated in 2026-07-28) | Easy |
| URL-mode elicitation: advertise it and show the link (http and https only) | Easy |
| Smoke test: resources and prompts too, and several argument sets per tool | Medium |
| Export and import a session (calls and results) as JSON | Easy |
| Resource subscriptions with live updates: `subscriptions/listen` on 2026-07-28, `resources/subscribe` before it | Medium |

### How to contribute

Read **[CONTRIBUTING.md](CONTRIBUTING.md)** for setup, the project layout, running tests and the guidelines. In short: fork the repo, create a branch, make your change, run `npm test`, and open a pull request.

Not sure where to start? Open an issue with your idea or question. Happy to help you get your first pull request merged.

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security issue, see [SECURITY.md](SECURITY.md).

## Changelog

Release notes for every version are in [CHANGELOG.md](CHANGELOG.md).

## License

MIT

---

Author: **@simplymanas**
