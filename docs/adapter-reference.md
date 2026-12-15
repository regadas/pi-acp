# Adapter reference

Detailed protocol behavior, configuration, and compatibility limits for `pi-acp`.
For installation and a quick overview, start with the [README](../README.md).

## Status

`pi-acp` targets the stable ACP v1 core using the current `@agentclientprotocol/sdk` builder API. It implements the baseline prompt lifecycle plus stable session list, load, resume, close, and delete methods, and bridges client-provided `stdio`, streamable `http`, and MCP-over-ACP (`acp`) MCP servers into Pi via `pi.registerMcpServer` (legacy `sse` transport is rejected explicitly); see [Features](#features) and [Limitations](#limitations).

On top of v1, the adapter serves an experimental subset of the draft ACP v2 protocol, selected per connection by the first `initialize` request; see [Experimental ACP v2 support](#experimental-acp-v2-support). v1 wire behavior is unchanged.

The design targets ACP clients generically. Optional extensions are enabled only by negotiated capabilities, never by client identity; standard ACP content remains the fallback. [Zed](https://zed.dev) is a compatibility benchmark, not the design target. Client support may vary; expect some minor breaking changes.

## Features

- Streams assistant text as ACP `agent_message_chunk` and extended thinking as `agent_thought_chunk`
- Maps pi tool execution to ACP `tool_call` / `tool_call_update`
  - First reports include the canonical backend tool name when known, separately from the display title (a stable v1 SHOULD, supported but still annotated experimental in SDK 1.4.0)
  - Subsequent `tool_call_update` notifications send changed fields only (omitting unchanged `status`, `kind`, `title`, `locations`, `rawInput`/`rawOutput`, except re-emitting `locations` on completion when a file mutation created a previously missing file), emit terminal transitions at most once, clear obsolete locations (`locations: []`) only when previously set, and retain a prior diff preview if final diff generation fails
  - Bash output uses the negotiated `_meta.terminal_output` display extension when the client advertises it (`clientCapabilities._meta.terminal_output: true`); other clients receive the output as standard text content, so nothing is lost. Embedded and trailing CRLF (`\r\n`) bytes are preserved across bash output/deltas/fences, tool text/details fallbacks, and file-snapshot diffs
  - Tool-result image content is preserved as ACP image content
  - Tool call locations are surfaced when available for ACP clients that support opening the referenced file/context; malformed, NUL/control-char, non-file, broken-symlink, or invalid line-number hints are dropped cleanly without failing the tool call or turn
  - Relative, `~`-prefixed, and `file://` file paths from pi are normalized and resolved against the session cwd before being emitted as ACP tool locations, which enables client follow-along features
  - For `read`, `pi-acp` forwards a valid 1-based uint32 `offset` as the emitted tool location `line`; for `edit`, it attempts to infer a 1-based line number from a unique `oldText` match in the pre-edit file snapshot and includes it in the emitted tool location when possible
  - For `edit`, `pi-acp` snapshots the file before the tool runs and emits an ACP **structured diff** (`oldText`/`newText`) on completion when possible
- Negotiated v1 compaction and notices (with plain-text fallback)
  - When the client advertises `clientCapabilities.session.compaction` (any non-null object, including `{}`), compaction lifecycle events and manual `/compact` share one presentation path: `compaction_update` (`in_progress` → terminal `completed` / `failed` / `cancelled`, with sanitized error text on failure) and a single `compaction_summary_chunk` immediately before terminal completion when a non-empty summary exists. Unnegotiated clients receive plain `agent_message_chunk` text without double-rendering manual `/compact`
  - When the client advertises `clientCapabilities.session.notices` (any non-null object, including `{}`), live operational notices (automatic and summarization retries, prompt queue/clear events, and pi extension `notify` requests without sending a reply) emit as structured `notice` updates with sanitized titles/descriptions. Notices are live-only and never replayed; unnegotiated clients receive plain `agent_message_chunk` text
- Execution plans (`acp_plan` adapter tool → `plan_update` / `plan_removed` / legacy `plan`)
  - The bundled Pi extension registers an `acp_plan` tool supporting structured checklists (`type: "items"`), Markdown plans (`type: "markdown"`, with optional relative or absolute `path` resolved against the session `cwd`), and removal (`type: "remove"`), keyed by `planId` (default `"plan"`). `acp_plan` invocations are surfaced as ACP plan updates rather than standalone tool cards, and persisted results replay on `session/load` and v2 `session/resume`
  - Clients negotiating `clientCapabilities.plan` on v1, and all v2 clients (baseline), receive `plan_update` (`items` / `markdown`) and `plan_removed` (including when `entries` is empty). Legacy v1 clients without `clientCapabilities.plan` receive checklist `plan` updates (never `plan_update`/`plan_removed`), with Markdown plans falling back to `agent_message_chunk` text
- Stable ACP v1 session lifecycle (plus negotiated draft metadata methods)
  - Session titles follow the Claude and Codex ACP agents: one generation per session from a dedicated cheap model (the cheapest authenticated chat model, or `PI_ACP_TITLE_MODEL`), from the first prompt or, for an opener too short to title from, from the end of the first turn that collects enough text. Titles are published as `session_info_update` (up to 256 characters) and written to pi's session name, which `session/list`, load and resume read; a list entry shortens the name. A shortened title taken from the first message is published first as a provisional title, and a failed generation leaves it in place for a later prompt to retry. An explicit `session/set_title`, `/name`, or an existing pi session name is never replaced, and a session restored with history is not titled
  - `session/set_title` (SDK unstable draft method, advertised via `sessionCapabilities.title: {}`) validates and normalizes explicit titles, persists an atomic ACP-authoritative `explicitTitle` overlay in `SessionStore` first, updates live sessions via `session_info_update` (without bumping `updatedAt`), and mirrors best-effort to the single owned pi process via `set_session_name` fenced against auto-titling and stale echoes. Renaming a closed session never appends Pi JSONL directly and never spawns a second pi writer; the overlay applies immediately to `session/list` and is fenced and mirrored onto pi on later attach (a standalone pi CLI picker may show the older native name until attach). Unknown sessions return `-32002` with `data.sessionId`
  - `session/status` (SDK unstable draft method, advertised via `sessionCapabilities.status: {}`) returns `{ status: 'open' }` for an actively open session on this connection or `{ status: 'saved' }` for a verified on-disk session, and `-32002` with `data.sessionId` when unknown. It is strictly read-only: no store repairs/upserts/tombstones, no session retirement, no pi spawns, and no pi RPCs; genuine store or mapped-file I/O corruption propagates as an error rather than returning `saved`
  - `session/list` discovers all known pi sessions or filters them by cwd
  - `session/load` restores a session and replays the complete active-branch history (via pi's `get_entries`) before responding: user text and images, assistant text, thinking, and tool calls, tool results, visible custom messages, and `!command` shell executions, including pre-compaction history
  - `session/resume` restores a session without replaying history
  - `session/fork` (advertised via `sessionCapabilities.fork: {}` on v1 and `capabilities.session.fork: {}` on v2) creates a new whole-session fork by reading the source Pi JSONL file read-only (leaving any live source session untouched and safely dropping an incomplete mid-append trailing line), writing a new Pi session file with a fresh session id, timestamp, requested `cwd` (which may differ from the source `cwd`, e.g. a worktree), and `parentSession` pointing at the source file, spawning an independent Pi subprocess on the forked file, and preserving any explicit ACP title overlay. Non-null `cursorId` requests are rejected with `-32602` (`invalid params`) without falling back to a whole-session fork
  - Client `systemPrompt` is advertised on v1 (`sessionCapabilities.systemPrompt: { mode: { override: {} } }`) and v2 (`capabilities.session.systemPrompt: { mode: { override: {} } }`) and accepted on `session/new`, `session/load` (v1), `session/resume`, and `session/fork` in both `append` (injected into the dedicated `acp_client_system_prompt` system-prompt section, keeping pi's native prompt and prompt caching intact, with a `before_agent_start` `systemPrompt` fallback when section maps are absent) and `override` (replaces pi's full assembled system prompt — including `SYSTEM.md`/`APPEND_SYSTEM.md`, primary-`cwd` context files, and skill listings — while keeping executable tools, any configured `additionalDirectories` `acp_workspace_instructions`, and any non-empty `mcp_servers` section). Only non-empty arrays of `text` blocks, supported modes (`append`, `override`), and payloads within the 64 KiB encoded env-handoff cap are accepted; invalid payloads fail synchronously with `-32602` before any filesystem lookup or live-session teardown. `pi-acp` keeps `systemPrompt` in memory per open session on the current connection and never stores it in its adapter session map (note that in `append` mode pi itself records `sections.acp_client_system_prompt` in its session `.jsonl` system-message entries once a turn runs). A quarantined/crashed child lazily restored by `session/prompt` or `session/set_config_option` preserves the open session's `systemPrompt` until `session/close`; resuming an already-live session reuses the live child when `systemPrompt` is equal and replaces it through the fenced child-replacement path when it changes
  - Client `mcpServers` bridging is advertised on v1 (`agentCapabilities.mcpCapabilities: { http: true, sse: false, acp: true }`, with `stdio` baseline) and v2 (`capabilities.session.mcp: { stdio: {}, http: {}, acp: {} }`) and supported on `session/new`, `session/load` (v1), `session/resume`, and `session/fork`. Valid `stdio` (`command` must be an absolute path), streamable `http` (no embedded URL credentials, no transport-owned `mcp-session-id` header), and MCP-over-ACP (`acp`) servers are validated synchronously up front (max 64 servers, 256 KiB serialized cap, strict server name `/^[A-Za-z0-9_-]+$/` with duplicate normalized `-`/`_` collision rejection, HTTP header/URL validation, and explicit rejection of `!command`, `${VAR}`, `$VAR`, `$$`, and `$!` in header/env values to prevent Pi shell/env expansion; `sse` and unknown transports fail with `-32602` before any lookup or live-session teardown). MCP-over-ACP (`type: "acp"`) entries are bridged over the active ACP connection via `McpOverAcpCaller` + `McpOverAcpHttpBridge` onto a connection-scoped loopback MCP `2026-07-28` HTTP endpoint authenticated with a per-server bearer token and closed on disconnect. Resolved configs are handed to Pi's adapter extension through a private mode-`0700` temp directory / mode-`0600` one-shot JSON file (`PI_ACP_MCP_SERVERS_FILE`) that is unlinked immediately upon load (cached in-process for `/reload`, never passed in `argv`/`env` values, and never persisted in `SessionStore`), and registered via `pi.registerMcpServer` alongside Pi's own `mcp.json`/extensions (Pi `mcp.json` entries with the same normalized name take precedence). Like `systemPrompt`, `mcpServers` are kept in memory per open session for lazy crash/quarantine restores, reused on live `session/resume` when equal (with order/case-insensitive HTTP header comparison), replaced via fenced child replacement when changed, and cleared on close/delete/dispose
  - Model and thinking-level selection go through standard ACP session config options (`session/set_config_option`); available thinking levels come from pi's RPC API, with a model-metadata fallback only for pi 0.80.x. When the client negotiates `clientCapabilities.session.configOptions.boolean` (any non-null object on v1; baseline on v2) and pi reports a boolean `autoCompactionEnabled` state, `autocompact` is also exposed as a boolean config option (kept in sync with `/autocompact`; note that pi's `set_auto_compaction` RPC persists to global `settings.json`, not only the current session). Legacy ACP session modes are not used
  - `session/close` cancels current owned foreground work and releases the session subprocess while preserving history; previously detached children are not stopped and may outlive close or disconnect
  - `session/delete` idempotently closes and removes a persisted pi session
- Session persistence
  - pi stores its own sessions under its agent directory (normally `~/.pi/agent/sessions/...`)
  - `pi-acp` stores atomic per-session records under `~/.pi/pi-acp/session-map.json.d/` so concurrent adapter processes do not lose each other's mappings. An existing legacy `session-map.json` remains a read-only migration fallback; deletion tombstones prevent legacy entries from reappearing
- Slash commands are advertised from pi's authoritative `get_commands` result, plus a small set of adapter built-ins
- Pi owns project trust, prompt/template expansion, skills, extensions, and resource loading; the adapter does not scan project resources before pi applies trust policy
- Text embedded resources and valid image resources are preserved. Malformed images, audio, and unsupported binary MIME types are rejected before any prompt is sent
- Pi extension select/confirm UI maps to ACP permissions with sanitized non-blank titles (preferring extension `title`, then compact `message`, then neutral `Pi confirmation` / `Pi choice` without option or prefill payloads). Input/editor UI maps to stable v1 form elicitation only when the client negotiates it; otherwise pi receives cancellation
  - Native dialog timeouts cancel the ACP request and complete permission cards; late answers are ignored without replying to an expired pi dialog. Explicit answers and cancellation still send the appropriate native response
- Stable context-window/cost `usage_update` snapshots are published (and deduplicated) whenever pi reports finite context values, even if full token totals are absent; unstable SDK prompt-response usage returns authoritative stats on healthy boundaries or the last valid owned-turn usage sample on cancellation/interruption without querying a dead transport, blocking cancellation indefinitely, or substituting prior-turn/background usage

## Experimental ACP v2 support

The adapter routes each connection to a v1 or v2 handler chain from the first `initialize` request's `protocolVersion`, using the SDK's protocol router:

- version 1 selects the v1 chain, unchanged — a v2-capable client asking for version 1 gets v1 and never sees v2 methods
- version 2 or higher selects the v2 chain; a version above every supported one is answered with the highest supported one (2)
- a version below every supported one is rejected with `-32022` listing the supported versions `[1, 2]`
- the first wire message must be an `initialize` request (single-entry batches allowed); anything else is rejected as invalid request

The v2 chain is a translation layer over the same pi-backed engine, advertising only what pi RPC can honestly provide:

- `initialize`, `session/new`, `session/list`, `session/resume`, `session/fork` (advertised via `capabilities.session.fork: {}`), `session/close`, `session/delete`, `session/prompt`, `session/cancel`, `session/set_config_option` (select values for `model`/`thought_level` and boolean `autocompact`), `session/set_title` (advertised via `capabilities.session.title: {}`), and strictly read-only `session/status` (advertised via `capabilities.session.status: {}`, reporting `{ status: 'open', state: { state: 'running' | 'idle' } }` for open sessions and `{ status: 'saved' }` for on-disk sessions)
- `session/new`, `session/resume`, and `session/fork` return initial `availableCommands` directly in their responses (tagged `type: "command"`, with inputs tagged `type: "text"`) and suppress the duplicate immediate `available_commands_update` notification on setup (v1 retains post-response `available_commands_update`, and `toV2SessionUpdate` still translates any `available_commands_update` emitted by the engine)
- `session/resume` maps onto the v1 restore paths: `replayFrom: {"type": "start"}` replays the complete active-branch history through the same machinery as v1 `session/load`, holds live updates for that session during replay so none can leak ahead of the boundary, emits `replay_complete` exactly once after all replayed updates flush (including for an empty history) and immediately before the current `state_update` snapshot and response, and then flushes any live updates buffered during replay (discarding stale engine updates on supersede or failure while preserving connection-level app updates, and never emitting `replay_complete` when `replayFrom` is omitted/`null` or when replay fails/is superseded); without a cursor it restores without replay like v1 `session/resume`; any other cursor is rejected as invalid params
- Prompts answer only when the underlying turn settles (the pi engine exposes no clean prompt-acceptance signal): the response carries the v2 `messageId` of the echoed `user_message`, and the turn itself is reported as aggregate `state_update` snapshots (`running`, then `idle` with the v1 stop reason, or `idle` with `error` and the JSON-RPC error payload on failure). A prompt that fails after admission never rejects over the wire; the failure is reported through that terminal `state_update`. A live session is admitted in the request's own tick; a stored-but-not-live session is admitted after a validation await that snapshots the close generation on both sides, so a `session/close`/`delete` completing during that window fails the prompt closed (request-cancelled, no echo, no respawn) instead of restoring behind the acknowledged close. A bare close followed by a prompt with no resume is admitted — the engine lazily restores the stored session and runs a full turn, exactly as v1 does. A `session/cancel` arriving during that same validation window is snapshotted alongside the close generation and applied to the admitted turn: the client sees a short cancelled turn (echo, running snapshot, terminal `idle`/`cancelled`), and nothing is restored or dispatched behind the cancellation
- Engine updates are translated to their v2 shapes: live chunks carry synthesized `messageId`s (consecutive chunks of one kind share one id, fresh per connection), while history replayed during `session/resume` is delivered as v2 message upserts — one message per retained entry (a text-and-image user entry is one message with both blocks, adjacent entries never merge), carrying the deterministic id `replay:<entryId>`; an entry interrupted by other updates (text, tool call, text) is re-emitted with its full cumulative content. v2 message upserts replace a message's content as a whole, so replaying the same history again re-sends it under the same ids without duplicating what the client already holds. Because pi's live emissions carry no persisted-entry identity, a live message's id and the replay id of the same entry do not match; v1 `tool_call` first reports become `tool_call_update`, structured diffs translate to v2 `changes` (`fileType: "text"` when `newText` is valid text, omitted for non-text outputs) plus bounded minimal 3-context-line `git_patch` hunks using native unprefixed absolute paths (falling back to a single replacement hunk past the Myers edit-distance budget, using Git C-style path quoting including spaces so `diff --git <path> <path>` stays unambiguous without trailing-TAB hacks, and omitting `patch` on non-UTF-8/NUL/ill-formed inputs, unchanged diffs, or rendered patches exceeding the 128 KiB UTF-8 byte cap), config option ids are renamed `id` → `configId`, and available commands are tagged `type: "command"` (with inputs tagged `type: "text"`)
- Bash tool execution on v2 uses native display-only terminal updates (`terminal_update` and `terminal_output_chunk`, transparent to streamed message grouping) rather than the v1 `_meta.terminal_output` extension: an initial `terminal_update` (`terminalId: toolCallId`, `command`, absolute `cwd`) precedes the `tool_call_update` carrying `{ type: "terminal", terminalId }`, clean incremental deltas stream as independently base64-encoded UTF-8 `terminal_output_chunk` updates (preserving CRLF bytes verbatim), truncation gaps/discontinuities and history replay emit authoritative `terminal_update.output` base64 replacement snapshots, completion sets `exitStatus` (omitting `capabilities.cancel`, and `terminal/cancel` is not registered), and tool-result image blocks are preserved alongside the terminal reference without duplicating text
- pi-subagents activity is announced as subagent sessions (`subagent_update` child announcements — including optional validated absolute `cwd` when present in the snapshot, never fabricated — plus one parent-to-child `session_message` per child per turn) exactly as on negotiated v1 connections; when a `subagent` tool call completes successfully (`!isError`) during an owned turn on a subagents-enabled v1 or v2 connection, its result details carry a non-empty trimmed `asyncId` (or `runId`), and that exact child session ID was previously announced via `subagent_update` on the session, `{ type: "session", sessionId }` (`ToolCallContent::Session`) is included alongside the tool call's content blocks (unannounced blocking `runId`s, errored calls, `asyncWidget: false`, and autonomous runs never emit dangling session references). ACP v2 makes subagent sessions baseline, so v2 connections receive them with no client capability to negotiate. Subagent updates are transparent to a streamed message: they do not end it, and its chunks keep one `messageId`. Only async subagent runs are announced: a top-level subagent call that blocks its parent turn is never announced, while blocking descendants of a running async run can still appear in its status snapshot; the announcements are built from the extension's `subagent-async` status widget, so `asyncWidget: false` in the pi-subagents config disables them
- `session/close` and `session/delete` acknowledge only after every in-flight prompt of the session has fully finalized — its turn settled and its final updates flushed — so the last idle state precedes the acknowledgement
- Client `mcpServers` (`stdio`, `http`, and MCP-over-ACP `acp`) are bridged on v2 (`capabilities.session.mcp: { stdio: {}, http: {}, acp: {} }`) using the same validation, one-shot `0600` file handoff, and connection-scoped `McpOverAcpHttpBridge` as v1; `sse` and invalid entries are rejected with `-32602`

Not advertised on v2: `session/load` (v2 folds it into `session/resume`), `session/options`, `terminal/cancel`, providers, steering, and the `auth/status`/`auth/login`/`auth/logout` methods. Because a non-empty v2 `authMethods` list would require the auth methods, the v2 chain advertises no authentication methods at all: v2 clients must configure pi credentials out of band (for example by logging in with the v1 surface or the pi CLI first).

The v2 surface is built on `@agentclientprotocol/sdk/experimental/v2/unstable`: ACP v2 is still a draft, and both its wire protocol and that SDK entrypoint can change incompatibly in any release. Treat v2 routing as experimental; the v1 chain remains the supported path.

## Prerequisites

Make sure pi is installed

```bash
npm install -g @earendil-works/pi-coding-agent
```

- Node.js >= 24.0.0
- Optional: `bun` on your `PATH`. When it is available, the adapter replaces its Node process in place with `execve` (the client keeps the PID, stdio and signal handling it launched), and default direct-JavaScript `pi` installs (npm symlinks to a Node- or Bun-shebang `.js` entry) also run under Bun. It stays on Node when `bun` is missing or `process.execve` is unavailable; an `execve` failure itself (e.g. an unusable `bun` binary) aborts the launch instead of falling back to Node, and a `bun` that starts but crashes is not retried on Node. Explicit `PI_ACP_PI_COMMAND` overrides, shell launchers (including the managed `~/.pi/agent/bin/pi`), standalone binaries, interpreter-flag or unrecognized shebang entries, and Windows always launch unchanged
- pi >= 1.2.0 installed and available on your `PATH` (the adapter runs the `pi` executable; 1.2.0 is the first version that delivers prompt sections on extension-triggered runs). The async-subagent completion integration is tested against the `nicobailon/pi-subagents` git-main checkout at `29284cd943c0c7ee852593c6e02d2a60febf6ba4` (entry `./index.ts`); its pi 1.1.0-era receipt predates the 1.2.0 floor, and the real-pi ACP eval bridge passes on Pi 1.2.0 and 1.3.0. Other pi-subagents versions are not claimed compatible. Completion notices without structured run IDs are rejected with an explicit error
- Configure `pi` separately for your model providers/API keys

## Environment variables

- `PI_ACP_DIR=/path/to/state` overrides the adapter-owned state directory (default: `~/.pi/pi-acp`).
- `PI_CODING_AGENT_DIR=/path/to/agent` overrides pi's global agent directory for settings, sessions, prompts, extensions, and skills (default: `~/.pi/agent`).
- `PI_CODING_AGENT_SESSION_DIR` selects pi's custom session directory. Otherwise merged global/project `sessionDir` settings apply, then pi's cwd-encoded default. `~` expands and relative custom paths resolve from the session cwd.
- `PI_ACP_TITLE_MODEL=provider/model` pins the model used for the generated session title to a catalogue entry. Unset means the cheapest chat model with configured credentials.

## Slash commands

`pi-acp` supports slash commands:

Pi discovers and expands file prompts, skills, and extension commands after applying its own project trust policy. `pi-acp` advertises the resulting command list without reading prompt files itself.

#### Built-in commands

- `/compact [instructions...]` – run pi compaction (optionally with custom instructions)
- `/autocompact on|off|toggle` – toggle automatic compaction
- `/export` – export the current session to HTML in the session `cwd`
- `/session` – show session stats (tokens/messages/cost/session file)
- `/name <name>` – set session display name
- `/steering` - maps to `pi` Steering Mode, get/set
- `/follow-up` - maps to `pi` Follow-up Mode, get/set

Other built-in commands:

- `/model` - maps to the standard ACP `model` session config option
- `/thinking` - maps to the standard ACP `thought_level` session config option
- `/clear` - not implemented (use ACP client 'new' command)

Pi-provided skill and extension commands appear when pi includes them in `get_commands`.

## Authentication (ACP client support)

This agent supports **Terminal Auth** when the client advertises `clientCapabilities.auth.terminal: true`. The optional `_meta["terminal-auth"]` launch specification is included only when the client also negotiates that extension. Rendering and launch UI are client-owned.
Launch pi in a terminal for interactive login/setup:

```bash
pi-acp --terminal-login
```

Your ACP client can also invoke this automatically based on the agent's advertised `authMethods`.

Credential failures — missing or expired keys, expired sessions — are mapped to ACP `authRequired` errors (including the triggering provider message) instead of internal errors. pi resolves provider credentials at request time, so after a successful login, retrying the same session picks up the new credentials without a restart (verified against pi's model-registry source; not yet exercised by the real-pi eval bridge).

## Limitations

- Experimental ACP v2: the draft protocol and the `@agentclientprotocol/sdk/experimental/v2/unstable` entrypoint can change incompatibly in any SDK release; the v2 chain is a best-effort subset reusing the v1 engine, advertises no authentication methods (v2 clients configure pi credentials out of band), and does not implement `terminal/cancel`, `session/options`, providers, or steering. A v2 prompt's stop reason and usage are reported as aggregate `state_update`/`usage_update` session updates rather than a v1-style prompt response payload. Bash tool execution uses native display-only terminal updates (`terminal_update`/`terminal_output_chunk`), and pi-subagents children are announced as subagent sessions (baseline v2 behavior; async subagent runs only, with preconditions; see [Experimental ACP v2 support](#experimental-acp-v2-support)).
- No ACP filesystem delegation (`fs/*`) and no ACP client-side terminal delegation (`terminal/*`). pi reads/writes and executes locally. On v1, bash tool calls use the `_meta.terminal_output` display extension only when the client negotiates it (otherwise plain tool content); on v2, bash tool calls use display-only `terminal_update` / `terminal_output_chunk` notifications without `terminal/cancel`.
- Terminal login uses stable v1 `clientCapabilities.auth.terminal`; the `_meta["terminal-auth"]` launch specification is a separately negotiated extension.
- Dialog timeout mirroring starts when the adapter receives the pi event, after native transport, so it cannot exactly reproduce the native deadline. Zero and NaN disable native timeouts; finite negative, sub-millisecond, and overflowing Node delays expire at 1 ms, and other finite delays are truncated to integer milliseconds. JSON serializes nonfinite numbers as null: the adapter cannot distinguish a native Infinity timeout (which Node expires) from a disabled/absent timeout. No blanket turn-end UI cancellation is applied; nontimed session-scoped dialogs remain until answered or explicitly cancelled.
- ACP permits session updates outside prompt turns. Autonomous assistant/tool progress is published as session-scoped updates, never as the result or permission request of an unrelated foreground prompt. Idle custom messages without an observed run remain buffered until a prompt or autonomous run starts.
- Client-provided `mcpServers` (`stdio` and streamable `http`) work across all supported `pi >= 1.2.0` builds via `pi.registerMcpServer`; `type: "acp"` (MCP-over-ACP) requires `pi >= 1.8.0` (stateless MCP `2026-07-28`) and fails closed before spawn on older `pi` versions. `stdio` `command` must be an absolute path, Pi `mcp.json` entries with the same normalized name take precedence over bridged client servers, and `type: "acp"` requests omit `sessionId`/`toolCallId` attribution so session-gated providers (`requireSession()`) are unsupported. Legacy `sse` MCP transport is not supported and is rejected with `-32602`. Embedded HTTP URL credentials, transport-owned `mcp-session-id` / `mcp-protocol-version` headers, and header/environment variable values starting with `!` or containing `${...}`, `$VAR`, `$$`, or `$!` are rejected with `-32602`. Client `mcpServers` are never persisted to `SessionStore` on disk.
- Cursor-based fork (`cursorId` on `session/fork`), steering/follow-up methods, subagent lineage, goals/AIR, interactive terminal stdin, and sandbox/approval modes are not advertised because current pi RPC cannot safely provide those semantics. Adapter `/steering` and `/follow-up` commands only configure pi queue delivery modes.
- On Windows, native executables launch directly. `.cmd`/`.bat` launchers necessarily pass through `cmd.exe`; pi-acp builds an escaped argument boundary and never enables Node's `shell` mode.
- Additional workspace directories are supported for context only: `sessionCapabilities.additionalDirectories` is advertised, and `session/new`, `session/load`, `session/resume`, and `session/fork` accept `additionalDirectories` as a full replacement list of absolute existing directories (omitted or empty means none; normalized against `cwd` and each other). Each additional root contributes only its own instruction file (`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD` — first existing file, pi's native precedence, no ancestor walk) through one root-scoped system-prompt section; additional roots never load their own pi settings or extensions, never change the primary `cwd` or its native resource discovery, and are not a filesystem access boundary. Changing the active roots restarts the session's pi subprocess, cancelling any active turn and discarding queued work behind it.
- Pi session files do not coordinate concurrent writers: each pi process keeps its own in-memory view while appending to the shared history. `pi-acp` inherits this constraint, so simultaneously operating on the same persisted session from multiple `pi-acp` or pi processes is unsupported. Atomic adapter mapping records prevent cross-process map updates from being lost, but they are not a session-ownership lease; keep one active writer per persisted session to prevent divergent or damaged history.
- Assistant text streams as `agent_message_chunk`; extended thinking streams separately as `agent_thought_chunk`.
- Foreground prompts share a local FIFO and one Pi subprocess. Without a client `systemPrompt`, the adapter leaves native system-prompt content untouched — it does not append to or replace it, and user/project resources such as `APPEND_SYSTEM.md` reach the model unchanged; sessions with additional workspace roots add one root-scoped `acp_workspace_instructions` section for those roots' instruction files, and sessions with client `systemPrompt` inject `acp_client_system_prompt` (`append`) or replace pi's full assembled system prompt while retaining executable tools and `acp_workspace_instructions` (`override`). Async subagent runs launched or revived for the current request are required by default, which costs interactivity: the request, and the FIFO behind it, stays busy until that work and its delivery finish. Whether a model keeps work asynchronous or asks to detach it is up to the model; only the `acp_detach` tool description and the waiting drafts describe the behavior, and model intent and answer quality are not measured. There is no notification service for detached jobs; a detached job's result appears only if the stock runner delivers it later. The adapter holds the foreground request open across a pre-settlement barrier until every required run is proven terminal in a bounded status snapshot, its structured completion notice is consumed, and a later provider cycle completes. While a terminal run's delivery is pending the model receives runnable waiting drafts at a bounded cadence (at most one per second, up to thirty), which may add provider calls and latency to the request. A proven-terminal run whose notice is not consumed within thirty seconds of ACP waiting fails the request with an explicit error instead of returning success. ACP waiting is only the time the adapter's pre-settlement barrier spends holding the request. Provider requests (including time to first token), tool execution, probe continuations and other extensions' awaited hooks do not count, because Pi cannot consume a queued notice during them. A slow model or tool is therefore neither a delivery failure nor an overall request time limit. Live runs reported by a captured run's completion notice are required too and owe their own notice; a whitespace-padded `resume` and a validated recovered-steering receipt's fresh `replacementRunId` are captured like launches. When a required run that is still working asks its parent through the native pi-subagents supervisor channel, the barrier grants bounded continuations for that exact request (sharing the one-per-second cadence, at most thirty within thirty seconds of ACP waiting after the request); consuming the request closes that window while the child keeps running, and an unconsumed request fails the request visibly. Foreign or detached work never opens such a window. A git-main async workflow can finish dispatch while a child launched with explicit `async: true` keeps running. The child is mapped by its exact run ID and workflow key from the dispatch notice, its terminal state is proven from its own row or from the uniquely keyed step it folds into, and only the child's own native completion notice counts as delivery, followed by a later provider cycle. Status queries, `bg_wait` results and control replies never count as delivery and never create ownership. Delivery proof means the notice reached the model before its final response; it says nothing about whether the answer is correct. Explicitly background work is opt-in through the `acp_detach` tool with the exact run IDs: detached runs keep running and this request neither waits for nor cancels them. Ordinary input while the model is idle can run without adopting or stopping existing/restored children. While a model run is active, the client sees a locally queued notice plus autonomous progress; native acknowledgement can still be pending behind awaited settlement hooks or earlier deferred synthesis. Existing admission controls are serialized and exact withdrawal invalidates locally without waiting for those hooks. Only native acknowledgement plus observed model settlement/readiness permits raw input delivery. Admission-control response budgets exclude observed unsettled native work and resume after settlement; ordinary RPC, manual work, raw preflight and owned cancellation retain bounded fail-closed deadlines. A healthy run is not killed for exceeding the former ten-minute prompt-admission wait. This does not promise an immediate model answer during a running tool call.
- Staged input is withdrawable by exact token: cancel/close cannot later dispatch it or abort unrelated work. Raw prompts retain native input interception and template expansion but omit the unsafe `streamingBehavior: 'followUp'` fallback: if Pi becomes busy between readiness and dispatch, its preacceptance busy rejection re-stages input without inserting unremovable text into the native queue. Retrying a busy rejection replays native input hooks; a hook that starts work on every attempt can repeatedly prevent delivery. Foreground acceptance/user-message correlation, foreign result/permission isolation, nested-lifecycle quarantine and genuine RPC deadlines remain in force. Cancellation after raw preflight begins still quarantines when no owned run can safely be aborted. Cancellation of an executing foreground stops only its exact required roots and proven descendants, but native global `clear_queue` can discard already queued completion deliveries from detached or restored children as well. Detached or foreign work never acquires new stop authority: later prompts, session close, and ACP disconnect do not adopt or stop those children, which may outlive the adapter. Unstructured completion notices, omitted or ambiguous status snapshots, and reused run IDs without consumed delivery attribution fail the owning request visibly instead of counting as quiescence. Such scoped completion failures reject only the owning request and keep the Pi channel: requests already queued behind the failed turn are rejected by the existing FIFO failure policy, while newly submitted requests run on the same channel. Control and cancellation failures (unconfirmed termination, rejected stop/interrupt controls) quarantine the channel and restore it on the next request.
- Adapter-handled built-ins (`/compact`, `/name`, ...) still require exclusive model access and share the FIFO, including their bounded admission wait. Pi's `abort` cannot cancel an in-flight manual RPC (compaction, export, ...), so cancelling such work quarantines its channel and restores on the next request. A command with no Pi work in flight is cancelled locally without touching the subprocess.

## Auxiliary manual probes

`npm run smoke` remains an isolated, non-provider initialize/new/builtin/cancel/shutdown check.
`npm test` and `npm run smoke` run under disposable `HOME`, `PI_ACP_DIR`, `PI_CODING_AGENT_DIR` and
workspace directories (pi's default session directory follows the disposable agent dir), scrub inherited
`PI_ACP_PI_COMMAND`, `PI_ACP_REEXEC`, `PI_ACP_WORKSPACE_ROOTS`, `PI_ACP_SYSTEM_PROMPT`, `PI_ACP_MCP_SERVERS_FILE` and `PI_CODING_AGENT_SESSION_DIR` overrides, and clean up their
temporary roots; `npm run smoke` passes placeholder provider keys only, so no real credentials or provider
traffic are involved.
`npm run eval:acp` runs in CI after the built-in-only smoke: the built adapter drives real Pi with a
deterministic local provider extension, disposable roots and no provider network; Pi >= 1.2.0 must be on
`PATH`. It asserts the persisted session lifecycle end to end on a separate session: `session/list`
(id, cwd), close, `session/load` replaying the persisted user/assistant turns through Pi's `get_entries`,
`session/set_config_option` switching `thought_level` to a level other than the current one (verified
applied, and preserved across close and `session/resume` without replay), and `session/delete` removing
the session file and its listing. A bounded default-launch variant then runs the adapter without
`PI_ACP_PI_COMMAND`: its default `pi` discovery reroutes direct-JS installs to Bun, the runtime is
proven by an extension receipt from inside Pi (never inferred from `PATH`), one ordinary provider
prompt settles end to end in that same Bun-hosted process, and a second receipt proves the identical
pid and Bun runtime. An explicit `PI_ACP_EVAL_PI` direct-JS entry is pinned as `pi` on a disposable
bin prepended to `PATH` so default discovery really resolves the accepted entry. The
variant skips when no direct-JS Pi/Bun combination is resolvable, unless `PI_ACP_EVAL_REQUIRE_DIRECT=1`
makes the skip a failure. CI covers it in a dedicated Bun job (Bun setup, build, tests, smoke and the
required default-launch eval) alongside the Node-only validate job, plus a Windows job running the real
cmd.exe wrapper process-tree termination and hanging `--version` probe tree-kill tests; Windows has no
shell-wrapper eval.
`npm run eval:tck` runs the pinned upstream [acp-tck](https://github.com/agentclientprotocol/acp-tck) v1
compatibility suite against the built adapter and the installed pi (>= 1.2.0 on `PATH`): disposable
user/workspace state, a deterministic local provider extension (two models for `model` selection,
reasoning levels, image input) and no provider network. The child environment keeps only operational
variables: inherited provider credentials (AWS/Google/Anthropic/OpenAI and generic key/token/secret
shapes), ambient pytest/Python/node runtime injection and every ambient `PI_*` override are dropped,
so the run cannot be customized or redirected from the caller's shell. `PI_ACP_TCK_DIR` must point at a
clean checkout of
`agentclientprotocol/acp-tck` at revision `3d46e2168aa3c23fe3853d539141a65a54d6a880`; `uv` on `PATH` provisions the
TCK's Python (>= 3.14) and dependencies in per-run private temporary state without writing to the
checkout (bytecode writes are disabled). The JSON
report (per-requirement status, verdict, failure transcripts) is written under `PI_ACP_TCK_REPORT_DIR`
(default: `<tmpdir>/pi-acp-tck-reports`), survives the disposable run state, and contains full wire
transcripts including prompt/session content — do not commit it. Exit codes: only exit `0` with a
conformant report or exit `1` with a non-conformant report is a verdict — after minimal report-shape
validation (protocol v1, per-requirement id/tier/status/tests evidence, and all four tier count tables
— `MANDATORY`, `CAPABILITY`, `ADVISORY` and `INFORMATIONAL`, each with `PASS`/`FAIL`/`SKIPPED`/`NOT_TESTED`
as nonnegative integers); every
other exit/verdict combination, a missing/invalid report, and all setup/runner/timeout failures exit
`3` with a best-effort runner-error JSON alongside the report. `PI_ACP_TCK_TIMEOUT_MS` (default 20
minutes) is validated up front and is one wall-clock deadline covering the bounded setup probes
(each a synchronous, non-detached child hard-killed at the shorter of its own limit or the remaining
budget, so a hung or signal-trapping probe cannot stall the runner; a signal delivered to the process
group — e.g. Ctrl-C — reaches probe children, a pid-directed signal terminates the runner by default
handling without a runner-error JSON, and leaked probe children are not force-killed by the runner), provisioning
and the suite; process teardown may extend past it by a bounded cleanup grace only. The runner
launches every TCK agent through an owned bootstrap that registers the agent root before the adapter
starts, so separately-sessioned agents (and their pi children, via the agent's own session) are torn
down on normal, early, watchdog and external-signal exits; each registered identity (pid plus an OS
start fingerprint) is revalidated before signaling, so exited, reused or unverifiable pids are never
signaled. Before the final teardown scan the runner seals the registry: a bootstrap that starts during
or after shutdown — or registers concurrently with it — refuses to run the adapter or recreate the run
state instead of racing cleanup. The bootstrap imports the built adapter in-process over stdio, so the
suite exercises the Node-hosted adapter; the entry module's Bun re-exec is not exercised and no Bun
runtime is claimed. Only the diagnostic
selectors `-k`/`-v` and the timeout overrides `--timeout`/`--startup-timeout`/`--test-timeout` may be
passed through (e.g. `npm run eval:tck -- -k diagnostics`); every other extra argument, including
protocol, report, agent, checkout and logout options and the `--` separator, is rejected as a setup
error. The run summary surfaces untested mandatory requirements, unexercised cancellation and
auth/version blocking instead of implying coverage. Supported client-provided MCP server transports
(`stdio`, `http`, and `acp`) are bridged across session lifecycle methods (while legacy `sse` is
rejected with `-32602`); the suite runs against the v1-unstable schema superset, conformance verdicts
(exit 0/1) are recorded as diagnostics (not gating), and the synthetic provider exercises real Pi
transport, model selection, session persistence and cancellable turns, not real tools, provider
intelligence or Zed UI behavior. CI runs it in an isolated diagnostics job (pinned TCK checkout, uv,
installed pinned pi) that builds the adapter in a separate step and then tolerates only the
exit-0/exit-1 conformance verdicts in the TCK step — re-raising harness/setup/timeout failures
(exit 3) and any build/launcher failure — and uploads the report with
`always()`; it never gates a required job.
`npm run eval:subagents:completion`, `npm run eval:subagents:cancel` and `npm run eval:subagents:telemetry`
are explicit manual probes, not CI coverage: they additionally require `PI_ACP_EVAL_SUBAGENTS` pointing at a clean
`nicobailon/pi-subagents` git-main checkout (declared entry `./index.ts`). The completion and cancel probes pin
revision `29284cd943c0c7ee852593c6e02d2a60febf6ba4`; the telemetry probe pins
`de6957becc859561f74195c8c0a0a717831e6b95`, the newer git-main revision whose `subagent-async` widget snapshot
surface it exercises. The scripts verify that exact revision and a clean checkout, and never install or mutate
the checkout, so an unpinned or dirty one is rejected. `PI_ACP_EVAL_PI` overrides the pi executable,
`PI_ACP_EVAL_LOG_DIR` collects traces, and `PI_ACP_EVAL_KEEP` (completion probe) retains the disposable root.
They drive the stock subagents runner with deterministic local providers — no provider network.
The telemetry probe runs three phases per run: a `subagents`-negotiated v1 connection, a plain-capabilities
v1 negative control, and a v2 connection (subagents are baseline there, so its client capabilities are
empty), each asserting the child announcements, the running → idle/end_turn state mapping and one
`session_message` per announced child — except the negative control, which asserts their absence.
After `npm run build`, the other `scripts/smoke-*.mjs` entrypoints are manual probes, not CI coverage.
Use disposable `PI_CODING_AGENT_DIR`, `PI_ACP_DIR`, and `PI_CODING_AGENT_SESSION_DIR` directories.
`smoke-compact.mjs`, `smoke-export.mjs`, and `smoke-acp-load.mjs` can generate provider traffic and require
`PI_ACP_MANUAL_PROVIDER=1` plus configured credentials. All probes assert responses and have finite deadlines.
