# Changelog

All notable changes to MCP Master Tester. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.17.0] - 2026-12-26

The two main changes in this release came from contributors. Thank you.

### Added

- **`eval` checks the arguments of each call against the tool's `inputSchema`** (#120, by @XorDu, closes #100). A missing required parameter, a wrong type or a value outside an `enum` fails the case. A parameter name the schema doesn't list is reported as an invented parameter, in text, GitHub and JSON output, and the summary counts them. When the schema sets `additionalProperties: false`, an invented name fails the case.

### Changed

- **`eval` can now fail cases that passed before.** The `enum` check is exact, so `"pune"` fails against `["Pune", "Oslo"]`, as a server that validates its input would reject it. The case-insensitive match for strings in a case's own `args` is unchanged.

### Fixed

- **`record` passes arguments correctly on Windows** (#113, by @FuzzyLogic112, closes #104). It no longer starts the server through a shell, so paths and arguments with spaces, empty arguments and `.cmd` launchers like `npx` arrive as written. It now uses cross-spawn, the launcher the MCP SDK already uses, so this adds a second runtime dependency but no new packages. CI now runs the `record` tests on Windows.

## [1.16.0] - 2026-12-25

Four of the five changes in this release came from contributors. Thank you.

### Added

- **`diff` shows the token change** (#99, by @Aacosta-d). Below the list of changes, two lines say what the change costs on every request: the tool list's total before and after, and the tools that grew or shrank the most. They are for information and never fail the run. They are counted on the fields the lockfile keeps, so the total can differ slightly from lint's; `--tokenizer o200k` counts them exactly, as in `lint`.
- **`smoke --max-result-tokens <n>`: a budget for each tool result** (#110, by @k48561276-a11y). A result over the budget fails, even when it is an error result, so a tool can't flood the context by failing. Without the flag, the warning above about 10,000 tokens stays as it was. `--tokenizer o200k` counts exactly, as in `lint` and `diff`. In the GitHub Action, the new `max-result-tokens` input does the same, and `tokenizer` now applies to smoke too.
- **`smoke --args` takes several argument sets per tool** (#114, by @XorDu). Give a tool an array of argument objects and it runs once per set, shown as `search #1`, `search #2` in text and GitHub output. JSON output keeps the real tool name in `tool` and adds `label`. `--print-args` still prints one set per tool.
- **A trace id with each tool call in the web UI** (#115, by @blazze-dev). It is sent in `_meta` as `traceparent` (W3C trace context) and shown in the call history with a copy button, so a failed call can be found in the server's own logs. Untick **trace id** next to the timeout for a server that rejects unknown `_meta` keys.

### Changed

- The smoke message for a result over the budget writes the budget with thousands separators, like the token count next to it.
- When the server crashes partway through a tool's argument sets, the list of untested tools names that tool once.
- The README's install-size table is measured again for 1.16.0: 15 packages and 22 MB, up from 14 and 18 MB, because MCP SDK 2.6 depends on the OpenTelemetry API. MCP Master Tester's own code is a 124 kB download.

## [1.15.0] - 2026-12-06

### Added

- **`lint --format prompt`: the findings as a prompt for a coding agent.** It groups the findings by tool, errors first, shows each tool's definition as the server sent it so the agent can find the code that builds it, asks it not to rename tools, and ends with the lint command that checks again, with the same options. Header values and environment variables are left out of that command, because they often hold tokens. Info findings are included with `--show-info`. The definitions are marked as data to fix, not instructions to follow, and every invisible or control character in them is written as a `\u` escape, so a hidden message can't reach the agent unseen. The web UI's Lint tab has the same prompt on a **Copy as fix prompt** button, with all findings, including those from calls made in the page. See "Hand the findings to a coding agent" in the README.
- **Text aimed at the model.** Lint now reads every string in a tool definition (name, title, description, annotation title, and the descriptions, titles, enum values, defaults, examples and property names of the input and output schemas) for what a person reviewing it wouldn't see, or wouldn't expect a tool to say. Invisible Unicode tag characters that spell out a message are an error, and the finding quotes what they say. Bidirectional controls, zero-width characters, runs of variation selectors, control characters such as terminal escape codes, "ignore previous instructions", "don't tell the user", `<IMPORTANT>`-style tags, rules for other tools, HTML comments and mentions of SSH keys or cloud credentials files are warnings, and a long encoded string is info. Tool results get the same checks except control characters and the last four: `smoke` warns about a result that carries such text, and in the web UI the result gets a badge and the lint report a warning. Quoted text leaves invisible characters out. The checks are plain text patterns, kept narrow so false alarms stay rare: none of the 335 tools in the survey's 28 servers trips one. The ordinary uses of these characters (flag and family emoji, joiners in Persian and Hindi, a leading byte order mark) don't count.

- **`record` and `stats`: how a real session used the tools.** `record` sits between a client such as Claude Code, Cursor or Claude Desktop and a stdio server: put `npx -y mcp-master-tester record --` in front of the server's command in the client's config. Every message passes through unchanged, and each is saved to a new file in `~/.mcp-master-tester/recordings/` (or `--out`), readable by you only, with secret-looking argument values masked. With `--out`, sessions are added to one file and `stats` counts them. A recording is read as untrusted input, by `stats` and the web UI alike. `stats <file>` then shows calls, failures, median and 95th-percentile time and result tokens per tool, what the definitions cost on every request, the tools never called, and lines a server printed to stdout that weren't JSON-RPC; `--format json` for scripts. Nothing is sent anywhere. See "Record a real session" in the README.
- **Session stats in the web UI.** A new **Stats** tab shows how the session used the tools, from the traffic the protocol log already sees: calls, failures and request-to-response time per tool (median and 95th percentile), the tokens each tool's results add to the context (on average and at most) next to what the tool definitions cost on every request, the tools never called and what their definitions cost, and every request by method. On 2026-07-28 connections, a round where the server asks for input first is counted apart from the finished call. The tab's count is the number of tool calls, red when one failed. Nothing is stored or sent anywhere; **Reset** starts counting again. **Open a recording** shows a file from `record` the same way, read in the browser only.

### Changed

- **One runtime dependency instead of two.** The web UI's server now uses Node's own `http` module instead of Express, so installing MCP Master Tester adds 14 packages instead of 79 and takes 18 MB instead of 22 MB (1.14.0, measured the same way). Supply-chain scanners such as Socket flagged most of their alerts on Express's dependency tree (small, finished packages with no recent release, a dynamic `new Function` in `depd`, a minified copy in `ipaddr.js`); those packages are gone. The page and the API behave as before: the same Host and Origin checks and Content-Security-Policy, and only the files in `public/` are served, looked up by name in a fixed list, so a crafted path can't reach any other file. A request body that isn't valid JSON, isn't a JSON object, or is over 10 MB now gets a JSON error (400 or 413) instead of an HTML page.
- **The command line drops control characters from what it prints**, except its own colours. Tool names, server messages and a server's stderr were printed as sent, so a server could clear the screen, rewrite a line or set the window title in your terminal or CI log. JSON output was never affected.
- `spec` on a server that only speaks 2025 versions now says it gave no sign of supporting 2026-07-28 when asked with `server/discover`, instead of "answered server/discover with no answer" (over stdio the question goes to a separate copy of the server, so there is no answer to quote).
- `--protocol` with a version the server doesn't support now says so first ("the server doesn't support protocol version 2026-07-28, which --protocol asks for"), followed by the SDK's message.

## [1.14.0] - 2026-12-05

### Added

- **MCP protocol version 2026-07-28.** The stateless revision drops the `initialize` handshake and the session, and servers describe themselves through `server/discover`. Every command and the web UI now ask the server with `server/discover` first, connect without a handshake when it supports 2026-07-28, and fall back to `initialize` for older servers. The version they settled on is shown in the connection panel, at the top of each command's output, and as `server.protocolVersion` in JSON output. On 2026-07-28 connections, a server that asks for input with `input_required` gets the elicitation form as before, the log level travels with each request, list changes arrive on a `subscriptions/listen` stream, and Ping asks `server/discover` instead. See "Protocol versions" in the README.
- **`spec`: check a server against the rules of protocol version 2026-07-28.** `mcp-master-tester spec -- <server>` (or `--url`) checks what a 2026-07-28 server must do: answer `server/discover` with its versions and capabilities, put `resultType` on every result and `ttlMs` and `cacheScope` on the cacheable ones, give the same `tools/list` twice, reject an unsupported version with `-32022` and the supported list, an unknown method with `-32601`, and over HTTP a header that contradicts the body with 400 and `-32020`, with the right HTTP status each time. It also flags log messages nobody asked for, the old `-32002` for a missing resource, an `Mcp-Session-Id` header, and deprecated features. It calls no tools: the requests that are wrong on purpose can't change anything, and on stdio they go to a second copy of the server, so a version probe is the first thing it hears. A server that speaks only 2025 versions gets one error saying so. The official v2 SDK passes it. The GitHub Action runs it when `checks` lists `spec`, with a `spec-fail-on` input and a `spec` output. See "Check the 2026-07-28 rules" in the README.
- **`--protocol <version>`** (and the Action input `protocol`, and a Protocol menu in the connection panel): `auto` by default, or one version the server must support, such as `2026-07-28` or `2025-11-25`. If it doesn't, the command exits with code 2, so CI can check that a server keeps supporting a version.
- **The container image is published to GitHub Container Registry on every release.** `docker run --rm ghcr.io/simplymanas/mcp-master-tester lint --url https://example.com/mcp` now runs without building anything. A new workflow, `image.yml`, starts when a release is published (or by hand), builds the image for `linux/amd64` and `linux/arm64`, lints a fixture server inside it and pushes nothing if that fails. The tags come from the release number: `1.13.2`, `1.13` and `latest`. It signs in with the workflow's own `GITHUB_TOKEN`, only that job can write packages, and every action it uses is pinned to a full commit. The image carries the OCI labels that link the package to this repository and show the MIT licence. The README's "Run in Docker" section now starts with the published image, and building it yourself is the second option. The npm package is unchanged. Contributed by Mohamed Salah (#80).

### Changed

- The MCP client is now the v2 TypeScript SDK (`@modelcontextprotocol/client` 2.4), which replaces `@modelcontextprotocol/sdk` 1.x as the runtime dependency. Installing the package takes about 5 MB less (21.8 MB instead of 27.0 MB of dependencies).
- On stdio, `auto` asks `server/discover` through a short-lived second copy of the server, because some older servers exit when the first message isn't `initialize`. A server that never answers counts as an older one after half the `--timeout`. Pass `--protocol` with a version to skip the question.
- Lists (tools, resources, prompts) are always fetched from the server, never from a cached copy, even when a 2026-07-28 server's `ttlMs` would allow one: a tester shows what the server sends now.
- The roadmap drops sampling, deprecated in 2026-07-28. Roots are marked deprecated, and resource subscriptions now cover `subscriptions/listen`.

## [1.13.2] - 2026-12-05

### Added

- **A Dockerfile for the command-line checks**, for CI systems other than GitHub Actions and machines without Node. Build it from the repository with `docker build -t mcp-master-tester .`; the README's "Run in Docker" section shows linting a remote server and a local one. The web UI stays on `127.0.0.1` and isn't served from the image. CI builds the image and lints a fixture server inside it. The image isn't published to a registry yet. Contributed by Mohamed Salah (#72), the project's first outside contribution.

### Security

- **Lint could hang on a crafted tool description.** The pattern that spots a list of fixed values in a description ("one of "a", "b"") backtracked exponentially on a description like `one of "a" , , , , …`: 22 repetitions took 74 ms, 40 would take hours. A server could stall `lint`, the GitHub Action or the monthly scorecard this way. The pattern now runs in linear time and finds exactly what it found before (checked against 200,000 generated descriptions). Found by CodeQL, now turned on for the repository.
- The Markdown lint report and the Action's job summary escape backslashes in what a server sends, so a name containing `\|` can no longer break the table. The JSON highlighter in the page uses a pattern without overlapping alternatives (it couldn't be made to backtrack on valid JSON, but now can't at all).
- CI declares a read-only token for every job explicitly, instead of relying on the repository default.

## [1.13.1] - 2026-12-03

### Security

- The GitHub Action installs its dependencies from this repository's lockfile, which still pinned cross-spawn 7.0.6 (pulled in by the MCP SDK). That version has a critical advisory, [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (CVE-2026-137199): command injection on Windows when spawning batch files. The lockfile now has 7.1.2. The npm package is unchanged: installs from npm already resolve the fixed version, so only the Action, and only on Windows runners, was exposed. Move to `@v1` (or `@v1.13.1`) to get it.

## [1.13.0] - 2026-12-03

### Added

- **`registry`: check a server.json for the official MCP Registry.** Clients build the command that starts a server from its registry entry, so an entry that passes the registry's validation can still give one that doesn't work. `mcp-master-tester registry [server.json]` checks the fields the registry requires and the mistakes that break installs, and prints the command each package gives clients. The mistakes: server arguments put in `runtimeArguments`, where npx or uvx reads them as the package to run; a positional argument with only a `valueHint`, which clients leave off; a wrong or missing `runtimeHint`; secrets with defaults; unfilled `{placeholders}`; and http remotes. `--name <server>` checks an entry already published. `--start` starts each npm and PyPI package and remote the way the entry says, and lists its tools. It never starts a command that would run a different package. The GitHub Action runs it when `checks` lists `registry`, with new inputs `server-json`, `registry-fail-on` and `registry-start`, and a `registry` output. Found by the monthly scorecard, where entries for Firebase and Scrapling don't start the way the registry describes them.
- Docs: "Shrinking an MCP tool list", a website page on making a tool list smaller: measuring it, a budget in CI, trimming descriptions, indentation, repeated parameter descriptions and output schemas, server options, loading tools on demand, a "list more / run one" pair, per-agent allowlists, what prompt caching does and doesn't fix, and checking tool choice afterwards with eval. From readers' replies to the survey.
- **Lint: time-sensitive tools must say how old their results are.** `lint --time-sensitive <tool>` (repeatable or comma-separated) fails unless the tool's output schema declares a source timestamp (`source_updated_at`, `updated_at`, `last_modified`, `as_of` and similar, at any depth) that is required and can't be null. MCP results carry no HTTP headers, so this is the only place a result's age can be promised. It warns when there's no fetched-at time, and gives an info finding for an unlisted tool that returns prices, statuses or stock levels. Nothing changes unless tools are listed. The GitHub Action has a matching `time-sensitive-tools` input. From a discussion among people testing agents against bad data, two of whom built this check by hand.
- **eval: compare models, including OpenAI's.** `--model` can be given more than once (or comma-separated); each case runs on each model, and the report gives each pass rate and lists the cases where the models differ. A model written as `openai:<model>` is called through OpenAI's Chat Completions API, so `OPENAI_BASE_URL` can point at any compatible API. Both are graded by the same rules. Suggested by Praneeth P K, to see whether a pair like get_user and getUsers trips one model but not another.
- **eval --with: other servers' tools as distractors.** `--with other.lock.json` adds another server's tool list (a lockfile from `snapshot`) and runs every case with and without it, so the report shows whether a larger tool list changes the model's choice. A pick of the other server's look-alike is reported under its own name and fails. Also suggested by Praneeth P K.
- The GitHub Action takes a comma-separated `eval-model`, and new `openai-api-key` and `eval-with` inputs.
- Checked against the real APIs before release: Claude (claude-opus-5-5) through Anthropic's API, and the `openai:` path through Ollama's OpenAI-compatible API (qwen2:7b). OpenAI's own service was not part of that check.

### Changed

- `openai` is a third optional peer dependency, loaded only for `openai:` models; without it, eval says how to add it. The package keeps two runtime dependencies, and installs the same 96 packages (27 MB).
- The scorecard builds commands with the same code, now in `public/registry.js`. It also fills `{placeholders}` from an argument's `variables`, so servers whose entries use them can be measured.
- The package size budget is 92 kB and the installed-size budget 300 kB, for the December release's new commands and checks.

## [1.12.0] - 2026-11-26

### Added

- **Lint: the same long parameter description in many tools.** A description of about 20 tokens or more, pasted word for word into three or more tools, is sent once per tool on every request. Lint now names the parameters and how many tokens the copies add up to, and suggests saying it in full once. It looks at nested parameters too, and ignores whitespace differences. It's info, and a warning once the copies reach about 500 tokens. Short repeats such as "The user ID" are left alone. Of the 28 servers in the survey, only Playwright's tool list has any. Suggested by McFly_1984 on r/mcp.
- Docs: "Review new tools before they reach your agents", a recipe for running `diff --fail-on info` on a schedule against a server you depend on, so a tool added by a server update is noticed before an agent gets it. From a thread with a reader on r/mcp who keeps a tool allowlist per agent.

### Changed

- The npm description and keywords cover everything the tool does now (token budget, lockfile diff, tool-selection evals), not just lint and the smoke test. The website home page mentions the token budget and what the GitHub Action runs.

### Fixed

- `snapshot --out` creates the folders in the path when they don't exist yet, so `--out locks/server.lock.json` works in a fresh repo. When the file can't be written, the error now says so instead of "could not list the server's tools".

## [1.11.0] - 2026-11-26

### Added

- **Real token counts in lint.** `lint --tokenizer o200k` counts the size and the token budgets with OpenAI's o200k tokenizer instead of estimating characters / 4, so a CI budget agrees with the monthly scorecard, which counts the same way. Counts from a tokenizer drop the "~" and name it ("Tool list: 1,708 o200k tokens"). The default stays `estimate`. The GitHub Action has a matching `tokenizer` input. Suggested by Praneeth P K.

### Changed

- `gpt-tokenizer` is a second optional peer dependency, loaded only by `--tokenizer o200k`. npm doesn't install it, so the package keeps two runtime dependencies. Without it, lint says how to add it. The action installs it only when `tokenizer` is `o200k`.

## [1.10.0] - 2026-11-25

Four changes from readers' comments on the server survey.

### Added

- **Token budgets.** `lint --max-tokens <n>` makes a tool list over n tokens an error, so CI fails when the list grows past the budget and each new tool becomes a decision. It replaces the fixed warning at about 10,000 tokens. `--max-tool-tokens <n>` does the same for any one tool. The error names the largest tools. The GitHub Action has matching `max-tokens` and `max-tool-tokens` inputs.
- **Where the size comes from.** Under the findings, lint now shows the tool list's size split into descriptions, input schemas, output schemas and the rest, the five largest tools, and how many parameters have no description. The same lines appear in the app's Lint tab, the Markdown report, `--format github` (and the Action's job summary), and as a `size` object in `--format json`.

### Changed

- A missing parameter description is still an info finding, but the count is now in the summary, so it shows without `--show-info`.

## [1.9.0] - 2026-11-25

### Added

- **Tool-selection evals.** `mcp-master-tester eval` checks that a model picks the right tool. A cases file (`mcp-evals.json` by default) lists requests a user might make and the tool each should lead to: a name, a list of acceptable names, or `null` when no tool fits, plus optional argument values the call must have. Each case is sent to the Anthropic API once, with the server's real tool list and a short neutral system prompt; nothing is called on the server. The report says which cases passed, what the model called instead, which tools it mixed up, and the tokens used. Options: `--model` (default `claude-opus-5-5`, or `"model"` in the cases file), `--effort`, `--pass-rate` (pass when at least this share of cases do, since models vary a little between runs), `--fail-on fail|never`, and `--format text|json|github`. A bad key or model stops the run with one message and exit code 2. Tool names the API doesn't accept (dots, slashes) are renamed for the request and reported under their real names.
- **The GitHub Action runs `eval`** as a fourth check, when it is listed in `checks`, or when `checks` is empty, the cases file exists and `anthropic-api-key` is set. New inputs `anthropic-api-key`, `eval-cases`, `eval-model`, `eval-effort`, `eval-pass-rate` and `eval-fail-on`, and an `eval` output. The key is passed to the eval run only. CI runs it against a fake Anthropic API.

### Changed

- The Anthropic SDK (`@anthropic-ai/sdk`) is an optional peer dependency, loaded only by `eval`. npm doesn't install it, so the web UI, lint, smoke and diff keep two runtime dependencies. Run eval with `npx -p mcp-master-tester -p @anthropic-ai/sdk mcp-master-tester eval`, or add the SDK to your project; without it, eval says how. The action installs it only when eval may run.
- The package size budget is 76 kB and the installed-size budget 240 kB, for `public/evals.js` and the eval command.

## [1.8.0] - 2026-11-23

### Added

- **Catch breaking changes with a tool lockfile.** `mcp-master-tester snapshot` writes `mcp-tools.lock.json`, the server's tools in a stable, sorted form with no dates or server version, so it only changes when the tools do. Commit it. `mcp-master-tester diff` compares the live server with it and grades each change:
  - **breaking:** a tool or parameter removed, a new required parameter, an optional parameter made required, a narrower type, enum or limit on an input, and for outputs a field removed, no longer always present or of a new type, or the outputSchema removed
  - **warn:** a changed description (models act on it, and a changed description is how a tool can be repurposed), annotation or default, or a schema change it can't classify
  - **info:** a new tool, optional parameter or output field, or a wider type
  
  It exits 1 on a breaking change, or at the level set with `--fail-on` (`breaking`, `warn`, `info`, `never`), and supports `--format text|json|github` and `--lock <file>`. Nested objects and array items are compared too, with a path such as `filter.tags[]`.
- **The GitHub Action runs `diff`** as a third check. With `checks` left empty, it runs lint and smoke, plus diff once `mcp-tools.lock.json` is in the repo. New inputs `lockfile` and `diff-fail-on`, and a `diff` output. In the job summary, the Level column says `breaking` and the summary says how to update the lockfile. CI runs the action against a committed fixture lockfile, and against a changed server that must fail.

### Changed

- The website's home page shows four jobs, adding Diff, and its docs page has a Breaking changes section.
- The README's detailed smoke-test reference (how arguments are chosen, how answers are judged, expected skips) now lives only on the website's docs page, with a link.
- The package size budget is 70 kB (1.8.0 is 64 kB) and the installed-size budget 220 kB (1.8.0 is 203 kB). Still two runtime dependencies.

## [1.7.0] - 2026-11-22

### Added

- **Import servers from a client's config.** The Profiles card has an **Import** button: paste the JSON from Claude Desktop (`claude_desktop_config.json`), Cursor, Windsurf, Cline (`mcpServers`) or VS Code (`servers`, in `.vscode/mcp.json` or settings), and each server becomes a profile. Stdio servers keep their command, arguments and environment; remote servers keep their URL, transport and headers. Secret values are never imported: an env var or header whose name looks secret, or whose value is a placeholder such as `${input:token}`, keeps its name and loses its value, and the app asks for it when you connect. The dialog says which servers were imported, which values you'll be asked for, and which entries were skipped and why. Profiles with the same name are replaced.
- **Copy the lint report as Markdown.** A button in the Lint tab puts the report on the clipboard as a table with the server name and counts, ready for an issue or a pull request. Text from the server is cleaned so it can't break the table.
- **A result that breaks its outputSchema is shown, not hidden.** The SDK checks a tool's `structuredContent` against its `outputSchema` and throws when it doesn't fit, so the app only showed the error. It now runs the same check itself and shows the whole result, with each problem listed above it (`celsius: must be number`) and the outputSchema one click away. The result is marked "breaks its outputSchema" in red, and its dot in the tool list and history is red. A tool that declares an outputSchema but returns no `structuredContent` now shows its text too. The smoke test still fails both cases, in the app and from the command line. Suggested in an outside review of the project; it was on the roadmap.

### Changed

- The README opens with what the tool does, `npx mcp-master-tester` and the demo, with the links in one line. The 1.2.1 security notice moved out of the top: versions up to 1.2.0 are deprecated on npm with that notice, and the details stay in this changelog. The GitHub Action section shows a complete workflow file to copy, as does the website's docs page. The npm description uses the same opening line.
- The project layout and REST API reference moved from the README to [CONTRIBUTING.md](CONTRIBUTING.md), where contributors look for them, and now list the action and the new files. The README keeps the diagram and a link, which also makes the package smaller.
- The package size budget in `test/package.test.js` is raised from 60 kB to 64 kB. 1.7.0 is 60 kB, and Linux and macOS compress it a few bytes apart, so it no longer fits under 60 kB reliably. Still no new dependencies.

## [1.6.0] - 2026-11-21

### Added

- **A GitHub Action.** `uses: simplymanas/mcp-master-tester@v1` with `command: node dist/index.js` (or `url` and `headers` for a remote server) runs lint and the smoke test in one step. Findings show as annotations on the workflow run, the job page gets a summary table of the errors and warnings, and the outputs `lint` and `smoke` say whether each passed. Both checks run even if the first fails. The inputs match the command-line options: `checks`, `lint-fail-on`, `smoke-fail-on`, `tools`, `skip`, `all`, `args`, `env`, `cwd`, `timeout`. Inputs reach the script only as environment variables, and a stdio command runs without a shell. The action lives in `action.yml` and `action/run.mjs`, which are not in the npm package. CI runs the action itself against the test servers.

## [1.5.0] - 2026-11-21

### Added

- **Lint: indentation inside a description.** A warning when a tool description carries at least ~50 tokens of indentation that a dedent would remove, and that indentation is at least 15% of the description. It happens when a multi-line string is indented to match the code around it (a Python docstring, or a template literal inside a class), and every one of those spaces is sent with every request. Only the shared margin is counted, the way Python's `inspect.cleandoc` strips it, so nested lists and code samples aren't flagged. On the 28 public MCP servers in the survey, it flags 17 tools, all on one server whose tool list is about a quarter indentation, and nothing on the other 27. Suggested by a reader of the survey write-up.

### Changed

- The npm package page links the new website ([#25](https://github.com/simplymanas/mcp-master-tester/pull/25)).

## [1.4.2] - 2026-11-21

### Fixed

- **Fewer false "look-alike tools" warnings.** Lint treated two tools as easy to confuse when their names shared any word and their descriptions mostly matched. On servers generated from an API spec, every name shares a prefix (`API-`) and every description the same wrapper ("Error Responses: 400"), so almost every pair was flagged: 87 warnings on one server, nearly all wrong. Words in every tool's name, or in at least half the descriptions, no longer count towards a match. Real near-duplicates such as `get_user` and `get_users` are still caught. Found by linting 28 public MCP servers.

### Changed

- The README shows how `--skip` with `--fail-on skip` lists the tools you expect the smoke test to skip ([#22](https://github.com/simplymanas/mcp-master-tester/pull/22)), and links a video setup guide ([#21](https://github.com/simplymanas/mcp-master-tester/pull/21)).

## [1.4.1] - 2026-11-14

### Fixed

- **The read-only check knows more write verbs.** `close`, `place`, `liquidate`, `amend`, `halt` and `retire` were missing, so a tool such as `close_position` or `place_order` marked read-only got no lint warning and was called by the smoke test. `close` and `place` count only at the start of a name, because elsewhere they are nouns: `get_close_price`, `market_close` and `market_place` are not flagged. Found from feedback on Reddit about a trading server. ([#20](https://github.com/simplymanas/mcp-master-tester/pull/20))

## [1.4.0] - 2026-11-13

`readOnlyHint` is the server describing itself, and the smoke test acted on it without question. These changes come from feedback on Reddit about that. ([#19](https://github.com/simplymanas/mcp-master-tester/pull/19))

### Added

- **Lint: a read-only tool that looks like a write.** A warning for a tool marked `readOnlyHint: true` whose name starts or ends with a write verb (`cancel_booking`, `booking_delete`, `set_status`), or that is marked `destructiveHint: true` as well. Clients call read-only tools without asking the user, so a wrong label matters. Names that only mention a write (`get_update_status`, `validate_delete`) and words that are as often nouns (`order_status`) are not flagged.

### Changed

- **The smoke test holds those tools back.** A tool the new lint rule flags is no longer called by default, in the Smoke tab or from the command line. It is listed as skipped with the reason, counts as untested (so `--fail-on skip` fails), and runs when you name it with `--tool` or use `--all`. If you upgrade and a tool that ran on 1.3 is now skipped, this is why. If it was your only read-only tool, the run now fails with "no tools were run".
- The Smoke tab's checkbox and its messages now say "may change data" instead of "not marked read-only", since both kinds of tool are covered.

### Docs

- **The allow-list comes first.** The smoke-test section of the README now opens with how far to trust `readOnlyHint` and which mode to use: `--tool` for a server that holds real data or isn't yours, the default for a local or test instance, `--all` for a throwaway one. It also says plainly what no name check can see: a `get_quote` that fires a webhook.
- SECURITY.md describes the smoke test's trust in `readOnlyHint`.

## [1.3.1] - 2026-11-13

### Added

- **`smoke --fail-on skip`.** A stricter level that also fails the run when a tool went untested and you didn't leave it out yourself. With it, every tool must either be tested (marked read-only, or run with `--all` or `--tool`) or be excluded by name with `--skip`. It includes `warn` and `fail`. This is for servers whose annotations aren't complete: before, if 2 of 20 tools were marked read-only, the 2 ran and the run passed.
- **Untested tools are called out by default.** After a run, `smoke` says how many tools it didn't test because they aren't marked read-only, and names them (the first eight). With `--format github` this is a warning annotation on the workflow run, or an error with `--fail-on skip`; before, skipped tools got no annotation. JSON output has a new `untested` list. In the UI, the Smoke tab shows the same note under the result counts.

### Changed

- **Clearer verdict when nothing ran.** The run already failed when it called no tools, but the line read `✖ failed: 0 failed, 0 warnings, 0 passed, 1 skipped`. It now reads `✖ failed: no tools were run`, followed by the reason.

Both came from feedback on Reddit about servers that don't set tool annotations yet. ([#18](https://github.com/simplymanas/mcp-master-tester/pull/18))

## [1.3.0] - 2026-11-13

### Added

- **Smoke test.** Calls every read-only tool once and tells you which ones don't answer properly. ([#17](https://github.com/simplymanas/mcp-master-tester/pull/17))
  - **In the UI:** a new **Smoke** tab with a Run button, a result for each tool (passed, warning, failed or skipped), the time it took and the arguments that were sent. Click a result to open the tool with those arguments and the full result. The tab shows failures + warnings, then the passes (`0 · 9 ok`).
  - **From the command line, for CI:** `npx mcp-master-tester smoke -- <server command>` (or `--url`). It exits 1 when a tool fails, prints text, JSON or GitHub Actions annotations, and shares its connection options with `lint`.
  - **What fails a tool:** no answer before the timeout, the server closing the connection, a protocol error, a result that breaks the tool's `outputSchema`, or an error result for arguments that came from the schema or from you.
  - **Arguments** are a value for each required parameter: the schema's default, example, const or first enum value, or else a made-up placeholder. An error for a made-up value is a warning, not a failure, because the tool did answer. In the UI, a tool you already ran by hand is called with the arguments you used. On the command line, `--print-args` writes the arguments to a file you can edit and pass back with `--args`.
  - **Safe by default:** only tools marked `readOnlyHint: true` run. `--all` (or the checkbox, which asks first) runs the rest. `--tool` and `--skip` pick tools by name, and a misspelt name is an error, so a renamed tool can't quietly drop out of the test.
  - A run that calls no tool at all fails, because it has proved nothing. If a tool crashes the server, the tools after it are reported as not run.
  - While a smoke test runs in the UI, a server's request for user input (elicitation) is declined automatically, so the run doesn't wait for someone to answer.

### Changed

- `mcp-master-tester lint` with no server now says "No server given" instead of "Nothing to lint". Its options and output are otherwise unchanged.

### Internal

- **A weight budget in the tests.** `test/package.test.js` fails if a runtime dependency is added, the published package passes 60 kB (it is 43 kB), install scripts appear, files other than the app get published, or the page loads anything from another host.
- **Dependencies updated** in the lockfile (MCP SDK 1.32.2, Express 5.3.0 and their trees), which clears the 5 advisories `npm audit` reported for the repo. Installs from npm already resolved the fixed versions.
- **Dependabot** opens one grouped pull request a week for npm packages and one for GitHub Actions.
- **CI also runs on Node 26**, the current LTS line, next to 20, 22 and 24.

### Docs

- The README has a **Lightweight** section with the measured install size next to the official inspector's.

## [1.2.1] - 2026-11-12

### Security

- **A server could run script in the tester's page through a tool schema.** The `minimum` and `maximum` of a number parameter went into the argument form unescaped, so a server could put HTML there and have it run when you opened the tool. The page can ask the backend to start commands, so a hostile server you connected to, including a remote one, could have run commands on your machine. Affects every version up to 1.2.0; please update. Now only real numbers become `min`/`max`, and every other value a server sends was checked and is escaped.
- **Content-Security-Policy.** The page is served with a policy that stops inline script and event handlers from running, and stops the page from loading or sending anything outside the app. This is a second line of defence if an escaping mistake is ever made again.
- **Requests from other websites are rejected.** The backend now refuses any request whose `Origin` isn't the app itself. Before, only the browser's own cross-origin rules stood between another website and the backend.

### Fixed

- **Starting on a busy port now fails with a clear error.** A second instance used to print the "running at" address and exit quietly with code 0, leaving you looking at the instance that was already running, possibly an older version. It now says the port is in use, suggests `PORT=…`, and exits 1.
- A schema with a non-array `default` on a multi-select field, or a non-array `required`, no longer breaks the form.

### Docs

- The README said URL-mode elicitation was supported. It isn't: the tester doesn't advertise it, so servers can't use it. The README now says so, and it's on the roadmap. The dormant code for it now only links `http` and `https` addresses.

These changes are from [#14](https://github.com/simplymanas/mcp-master-tester/pull/14).

## [1.2.0] - 2026-11-07

### Added

- **Lint from the command line, for CI.** `npx mcp-master-tester lint -- <server command>` (or `--url` for Streamable HTTP and SSE) runs the same lint rules as the Lint tab and exits 1 when there are findings at the `--fail-on` level (`error` by default, or `warn`, `info`, `never`). Output can be text, JSON, or GitHub Actions annotations (`--format github`). A server that fails to start exits 2 and has its stderr printed. Running `mcp-master-tester` with no arguments still starts the web UI. ([#12](https://github.com/simplymanas/mcp-master-tester/pull/12))
- **Light/dark theme button** at the top right. The theme still follows your system setting until you pick one; your choice is remembered across reloads and wins over later system changes.
- **About panel** (the ⓘ button next to it): the version, who built it, and links to the source, npm package, release notes, issues and tutorial. It reads the version from the new `GET /api/info` endpoint. ([#11](https://github.com/simplymanas/mcp-master-tester/pull/11))
- **A hint when `structuredContent` only wraps the text output.** When it's a single string field that repeats the text content (for example `{"result": "..."}`, which Python FastMCP produces when a tool returns a `str`), the result shows an *only wraps the text output* badge, because clients get no fields to work with. ([#10](https://github.com/simplymanas/mcp-master-tester/pull/10))

### Fixed

- **Multi-line strings in JSON results are readable.** A string with newlines, such as a text table returned in `structuredContent`, used to wrap into one long line of `\n` escapes. The display now breaks after each `\n` and lines the text up under the opening quote, with the escapes kept and dimmed. Copy JSON still copies the exact JSON. ([#10](https://github.com/simplymanas/mcp-master-tester/pull/10))

### Docs

- Re-recorded the README demo GIF on 1.1.1. It now shows the connection panel and the new Lint count, and is about 650 KB instead of 4.2 MB. The "What's new" line now covers 1.1.1. ([#9](https://github.com/simplymanas/mcp-master-tester/pull/9))

## [1.1.1] - 2026-11-06

### Fixed

- **Phone layout.** On narrow screens the page scrolled sideways and the tool list was squeezed under the detail pane, so tools couldn't be tapped. The layout now stacks and scrolls normally.
- **The Lint tab count no longer reads 0 when there are findings.** It shows errors + warnings, coloured by the worst, then info findings muted (`0 · 30`), with the breakdown in a tooltip.
- **The log-level dropdown explains itself.** When a server doesn't declare the `logging` capability, the dropdown says "no logging support" and its tooltip explains why, instead of being silently disabled.

These fixes are from [#6](https://github.com/simplymanas/mcp-master-tester/pull/6).

### Docs

- The README covers the connection panel, how to read the Lint count, when the log level can be set, phone support, and that closing the tab stops the server. It also adds screenshots and an updated roadmap ([#7](https://github.com/simplymanas/mcp-master-tester/pull/7)).

## [1.1.0] - 2026-11-05

### Added

- **Connection state in the sidebar.** The connection card shows Not connected, Connecting… or Connected. When connected, it shows the server name, version, transport, command or URL, and pid, with **Reconnect** and **Disconnect** buttons. ([#3](https://github.com/simplymanas/mcp-master-tester/pull/3))
- **Lint rules for tools that models struggle with** ([#3](https://github.com/simplymanas/mcp-master-tester/pull/3), [#4](https://github.com/simplymanas/mcp-master-tester/pull/4), from [#2](https://github.com/simplymanas/mcp-master-tester/issues/2)):
  - tools a model could confuse: overlapping names (`get_user` vs `getUsers`) or near-identical descriptions
  - descriptions that never say when *not* to use the tool, or that are so long they eat context; the whole tool list being too big
  - string params that list fixed values and should be an enum
  - strings that should be typed: booleans, numbers, dates, URLs, emails
  - enums and strings with no example
  - no `required` list when a parameter has no default
  - non-snake_case names, and names that break the server's own convention
  - list/search tools with no limit or pagination parameter
- **Checks on real tool calls.** A badge and a lint warning when a result is over ~10k tokens, or when an `isError` result has no message a model could recover from.
- Unit tests for every lint rule (`test/lint.test.js`). The rules now live in `public/lint.js`.

### Fixed

- **Reconnecting could fail, and server processes leaked.** Clicking Connect while a connection was still starting launched a second server and orphaned the first, which kept running after Disconnect. Closing or reloading the tab also left the server running. Servers that hold a port, lock file or browser profile then failed on the next connect.
- When a server exits on its own, the backend session is now cleaned up.
- Tool results and list refreshes from a replaced session no longer show up in the new one.
- The client now reports its real version in `clientInfo` (it was hard-coded to 1.0.0).

### Docs

- Linked the step-by-step tutorial on Medium from the README ([#1](https://github.com/simplymanas/mcp-master-tester/pull/1)).

## [1.0.0] - 2026-11-04

First release: a local web UI to connect to, inspect and test any MCP server over stdio, Streamable HTTP or SSE, with schema-driven tool forms, auth and key prompts, elicitation, lint, and a live JSON-RPC log.

[Unreleased]: https://github.com/simplymanas/mcp-master-tester/compare/v1.17.0...HEAD
[1.17.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.16.0...v1.17.0
[1.16.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.15.0...v1.16.0
[1.15.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.14.0...v1.15.0
[1.14.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.13.2...v1.14.0
[1.13.2]: https://github.com/simplymanas/mcp-master-tester/compare/v1.13.1...v1.13.2
[1.13.1]: https://github.com/simplymanas/mcp-master-tester/compare/v1.13.0...v1.13.1
[1.13.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.12.0...v1.13.0
[1.12.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.4.2...v1.5.0
[1.4.2]: https://github.com/simplymanas/mcp-master-tester/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/simplymanas/mcp-master-tester/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/simplymanas/mcp-master-tester/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/simplymanas/mcp-master-tester/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/simplymanas/mcp-master-tester/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/simplymanas/mcp-master-tester/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/simplymanas/mcp-master-tester/releases/tag/v1.0.0
