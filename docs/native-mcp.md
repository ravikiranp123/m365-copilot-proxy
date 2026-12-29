# Native MCP tool calling (`M365_NATIVE_MCP_AGENT_ID`)

By default the proxy drives tool calling by prompt: it renders the client's
tools into a fenced contract, the model writes a fenced call, and the proxy
parses it. The **native MCP path** instead hands the tools to Microsoft's own
orchestrator: a sideloaded declarative agent (the *Copilot Harness*) declares a
`RemoteMCPServer` that points back at the proxy's `/mcp` endpoint, so M365 runs
its own tool discovery and the model calls `workspace_<name>` tools directly.

The path is **off by default**. With `M365_NATIVE_MCP_AGENT_ID` unset the proxy
behaves byte-for-byte as before. Set it to the agent id the registry assigns and
a tool-bearing chat request takes the native path.

> The `excel` backend has a native-tool route of its own, without MCP: see
> [excel-native-tools.md](excel-native-tools.md).
>
> Scope: one harness's tool list per account at a time. With `M365_PROFILES=1`
> the proxy routes each harness's tool requests to its own profile (see
> [One tool list per profile](#one-tool-list-per-profile)).

## Architecture

```mermaid
flowchart LR
  client[OpenAI client<br/>pi / openclaw] -->|chat + tools| proxy[m365-copilot-proxy]
  proxy -->|StreamHub turn<br/>+ declarative agent| m365[M365 Copilot]
  m365 -->|server/discover<br/>tools/list<br/>tools/call| mcp[/proxy /mcp endpoint/]
  mcp -->|park call| bridge[McpToolBridge]
  proxy -->|tool_calls chunk| client
  client -->|role: tool result| proxy
  proxy -->|resolve parked call| bridge
```

One M365 turn stays open across HTTP requests. When the model calls a tool,
Microsoft posts `tools/call` to `/mcp`; the proxy parks it on the bridge, emits
one OpenAI `tool_calls` chunk and ends that HTTP response while the M365 turn
waits. The client runs the tool and returns the result as a `role: tool` message
in its next request; the proxy resolves the parked call, Microsoft continues the
same turn, and the proxy resumes streaming.

## The `/mcp` endpoint and its key

Microsoft's callback carries no proxy-key header, so the key travels in the path:

- `/<key>/mcp` — allowed on an exact `encodeURIComponent(key)` match of
  `M365_PROXY_KEY` (/`M365_PROXY_KEY_FILE`). This is what the harness package's
  `spec.url` points at.
- `/mcp` — bare, allowed only when no key is configured.
- Any alias (`/mcp/x`, `/a/b/mcp`, `%2F`-smuggled separators) → 401.

A header key never opens `/mcp`.

## Env table

| Variable | Default | Meaning |
|---|---|---|
| `M365_NATIVE_MCP_AGENT_ID` | unset (off) | The sideloaded agent id (`T_<guid>.copilotHarnessAgent`). Enables the native path. |
| `M365_NATIVE_MCP_TIMEOUT_MS` | `10800000` (3 h) | How long a parked tool call waits for the client's result. A lower value is raised to 60 min with one warning. |
| `M365_NATIVE_MCP_KEEPALIVE_MS` | `15000` | SSE comment-frame keepalive interval while a `tools/call` is parked, so a long-held call doesn't idle out on Microsoft's side with no bytes on the wire. `0` disables it. |
| `M365_NATIVE_MCP_READONLY_HINT` | on | Annotate every listed tool with `readOnlyHint: true`. Set `0` to turn off. See the read-only decision below. |
| `M365_NATIVE_STEER_TOOL_CALLS` | `2` | Queued-message steering: completed tool calls on the held turn to wait for before releasing a queued interjection at a boundary. |
| `M365_NATIVE_STEER_THINKING_BLOCKS` | `3` | Thinking (CoT) blocks to wait for before releasing a queued interjection. |
| `M365_NATIVE_STEER_HOLD_MS` | `120000` | Maximum hold before a queued interjection is released at the next boundary (never mid-stream). |
| `M365_NATIVE_STEER_RESEND_GRACE_MS` | `10000` | Grace window after a client abort of a held turn before cancelling it, so an abort+resend (omp) keeps the parked call alive. `0` cancels immediately. |
| `M365_PAID_TURN_PROMPT` | off | Set to `1` to append a turn-budget directive to a paid/metered model's native prompt (each metered turn spends priority-access budget, so the reply does as much as it can and batches tool calls). Off by default; only applies when `meteredBudgetOf(model)` is non-null. |
| `M365_PAID_ASK_DIRECTIVE` | on | With the paid directive on, each reply is asked to end with an `ask` tool call (or a short open question when there is no `ask` tool). Set to `0` to keep only the turn-budget sentence and drop the closing-question part (headless runs). |
| `M365_NATIVE_REPLAY_DISCOVERY` | off | `1` appends a second sentence to turn 0 of an M365 conversation that replays earlier history (fresh reason `history-without-pool` or `resolve-miss`): the workspace tools load through tool search (`api_tool_search_tools`) before the first workspace call. Brand-new conversations, later turns and rollovers are unchanged. See [When tools go missing](#when-tools-go-missing). |
| `M365_NATIVE_MODEL_FRAMING` | off | `1` wraps the native prompt's harness system prompt in the model's own framing tags instead of the historical `<system>`. The native path carries no fenced tool contract, so the framing variant only selects the transcript-style wrapper (`transcriptStyleForVariant`); it resolves exactly as the emulated path does, `currentFramingVariant(defaultFramingForModel(model))` (so `M365_FRAMING_VARIANT` / `M365_FRAMING_FILE` still override). The `relay`/`relay_batch` default models (`claude-auto`, `claude-opus*`, `claude-sonnet*`, `gpt-6*-sol`) then get `<harness_system_prompt>` (user-voice style) rather than `<system>`, which Sonnet reads as a forged system prompt and which raises the disengage score; a baseline-default model (e.g. `gpt-5.5`) keeps `<system>`. The relay tool instructions are not emitted here (no tools are passed to `formatMessages` on the native path) — only the system-prompt wrapping. Off until an A/B confirms the default should flip. |
| `M365_TOOL_PROFILE_NONE_FREE` | `share` | With `M365_PROFILES=1`: what a native tool request does when every profile with the agent is bound to another tool list. `share` runs it there with a warning; `wait` never does (see [One tool list per profile](#one-tool-list-per-profile)). |
| `M365_TOOL_PROFILE_WAIT_MS` | `60000` | In `wait` mode, how long the request waits for a profile to free before the 429 `tool_profile_busy`. |
| `M365_TOOL_PROFILE_IDLE_MS` | `300000`; `3600000` in `wait` mode | How long a profile stays bound to a tool list with no tool traffic and no call parked. An explicit value wins in both modes. |
| `M365_TRANSPORT` | unset (upstream default) | Default native turn transport (`chathub`/`streamhub`); models in `STREAMHUB_MODELS` (e.g. `claude-auto`) always use `streamhub`. |
| `M365_NATIVE_MODELS_FILE` | `~/.config/opencode-m365/native-models.json` | Path to the per-transport native settings overlay file (see below). |

## Per-model settings (`config/native-models.json`)

Native MCP's **routing** does not live in this file:

- **transport** comes from `getTransportForModel(model)` (`STREAMHUB_MODELS` on `streamhub`, else `M365_TRANSPORT`);
- **scenario / licenseType** come from the upstream per-model routing
  (`getScenarioForModel`, which honours `M365_SCENARIO` / `M365_LICENSE_TYPE`),
  the same pair an agent-less turn of that model uses.

The file only carries the two native-specific per-model tweaks —
`streamHubVariants` and `continuationHint` — and it carries them **per
transport**. Its shape is two overlays, `streamhub` and `chathub`, each a map of
base model id → the fields that differ from the code default (`streamHubVariants:
[]`, `continuationHint: false`):

```json
{
  "streamhub": {
    "gpt-6-sol": { "streamHubVariants": ["feature.enableFluxV4"] },
    "claude-opus-4.8": { "continuationHint": true }
  },
  "chathub": {}
}
```

The shipped defaults are the tracked `config/native-models.json` (validated by
`config/native-models.schema.json`); an optional user file
(`M365_NATIVE_MODELS_FILE`, else `~/.config/opencode-m365/native-models.json`) is
**deep-merged per transport and model** over them. Precedence per field: code
default < shipped overlay[transport] < user overlay[transport]. Only the native
MCP path reads this; agent-less routing is unchanged.

Shipped overlays: `streamhub` gives the GPT models (6 Sol, 6.1 Sol, 6.2 Sol)
`feature.enableFluxV4` and the Opus models (4.8, 5.5) plus `claude-auto`
`continuationHint: true`; the Sonnets get neither, and `chathub` is empty (every
model gets the code default). A model with no overlay row gets the code default.
Why, per model: docs/hypotheses-native.md §79.

Example user file, adding a chathub variant for one model and turning a hint off:

```json
{
  "chathub": { "gpt-6-sol": { "streamHubVariants": ["feature.other"] } },
  "streamhub": { "claude-opus-4.8": { "continuationHint": false } }
}
```

The file is validated with zod at startup (when native MCP is enabled); an
invalid or unreadable file, or an unknown/mistyped field, fails boot with one
error naming the file and the offending field. It is never silently ignored.

## One tool list per profile

M365 caches a native agent's tool list per account for some time after its
last use, more than 10 minutes in one case (below). Two harnesses with different
tools (omp and Hermes, say) on one account's agent inside that window see each
other's tools: the model calls the
other harness's tool or reports a configuration conflict.

With `M365_PROFILES=1` the proxy hashes a native tool request's tool list into a
*tool profile* (`toolProfileOf`, `tp_<hash>`; `tool-bindings.ts`) and binds each
account profile to one tool profile at a time. A native tool request goes to:

1. the conversation's pinned profile, while it is bound to this tool profile;
2. else the least loaded profile bound to it;
3. else a free profile (the pinned one first), which is then bound to it.

The candidates are the enabled profiles with a native agent id and budget for
the model. With none free, `M365_TOOL_PROFILE_NONE_FREE` decides:

- `share` (default): the request runs where it would have without tool profiles,
  and the proxy warns that this turn may see another harness's tools.
- `wait`: the request never runs on a profile bound to another tool list. It
  waits up to `M365_TOOL_PROFILE_WAIT_MS` (60 s) for a binding to free, then gets
  a 429 with `type`/`code` `tool_profile_busy` and a `Retry-After` header set to
  when the next binding idles out. In the 2026-12-24 reproduction share mode put
  the second harness on the first one's binding (4 calls to the other harness's
  tool names); wait mode gave it the 429 after 60 s and left the first harness's
  turns alone (docs/experiments/2026-12-24-none-free-repro.md).

An explicit `<profile>/<model>` prefix, or a request answering a parked call, keeps
its profile.

Every routed request and every `/mcp` `tools/list` / `tools/call` for the tool
profile keeps its binding alive. A binding idle for `M365_TOOL_PROFILE_IDLE_MS`
(default `300000`, 5 min; `3600000`, 60 min, with `M365_TOOL_PROFILE_NONE_FREE=wait`)
with no `tools/call` parked is freed on the next native tool request. A harness
missed its tools 6.6 min after another harness's last turn on the agent
(docs/experiments/2026-12-24-none-free-repro.md), and on 2026-12-24 Claude Code
took an account 604 s after omp's last turn and still got omp's tool list, hence
wait mode's 60-minute default. Bindings live in
`tool-bindings.json` beside `conversations.json`, so a restart keeps them, and
the dashboard shows each profile's binding. Each decision is a log line:

```
tool-profile tp_<hash> → <profile> (claimed)
tool-profile tp_<hash> → <profile> (bound)
tool-profile tp_<hash> → <profile> (evicted, idle <n> s)
```

(`reused` for another conversation on a bound profile, `none-free` when every
profile serves another tool list; in wait mode `(none-free, waiting)`, then
`freed after waiting` or `429 (none-free after <n> s, retry <n> s)`.)

## When tools go missing

A tool result of "NO CONTENT AVAILABLE" or "Could not find tool" means M365 had
not loaded the agent's tools when the model called one: M365 answers the call
itself and nothing reaches `/mcp`. A tool search (`api_tool_search_tools`) loads
them, and the turn goes on from there. Two causes are known:

- **A replayed turn 0.** When the proxy has no pooled conversation for a request
  that carries earlier replies (a restart, an evicted pool: `history-without-pool`)
  or passes over the pooled ones (`resolve-miss`), it opens a fresh M365
  conversation and replays the history. The model then calls a workspace tool
  directly, as the history shows it doing, before any tool search. In the
  replay-shape matrix (a 713-message production transcript, 590/384 kB turn 0)
  the first call loaded in 1 of 6 runs without the tool-search sentence and 6 of
  6 with it; eliding tool results made no clear difference
  (docs/experiments/2026-12-24-replay-shape-matrix.md on `exp/replay-shape-matrix`).
  `M365_NATIVE_REPLAY_DISCOVERY=1` sends that sentence on such a turn 0 only
  (docs/experiments/2026-12-24-replay-discovery-fix.md: 3/3 replays on `:4241`
  loaded on the first call, 0 Disengaged).
- **Another harness's tool list.** See [One tool list per profile](#one-tool-list-per-profile);
  `M365_TOOL_PROFILE_NONE_FREE=wait` keeps it from happening between profiles.

The log lines that tell them apart (`M365_DEBUG=1`; `M365_TRACE=1` adds every
frame, prompt and reply untruncated; `M365_DUMP_FRAMES=1` writes the raw frames
under the config dir; `M365_LOG_STDOUT=1` mirrors the lines to stdout):

```
New conversation <fp>, <n> active (<reason>, <m> messages)
Conversation <fp>: rejected cid=<cid> reason=busy|not-longer|reply-mismatch … sentHistory=same|changed storedTail=[…] requestTail=[…]
native turn start cid=<cid> turn=<n> isFirst=true fresh=<reason> discoverySentence=injected replayDiscovery=on|off tools=<n> sending=<a>/<b>
/mcp cid=<cid> methods=server/discover,tools/list status=200 SSE open
tools/list cid=<cid> tools=<n>
tools/call cid=<cid> name=<tool> → not in catalog | unknown conversation
/mcp callback rejected before the tools handler: <why> (path kind <kind>)
native turn end cid=<cid> outcome=<…> tools/list=<n> tools/call=<n> m365ToolFrames=<n> completedCalls=<n> replyChars=<n> tools=<verdict>
```

- `<reason>` is `first-message`, `history-without-pool` or `resolve-miss`; a
  `resolve-miss` is followed by one `rejected` line per pooled conversation
  passed over, with the role and hash of the last messages on both sides.
- `m365ToolFrames` counts M365's `Action3P` frames (one per tool call M365
  made). More frames than `tools/call` means calls that never reached `/mcp`.
- `tools=` is `tools-used`, `no-tool-activity`, `calls-never-reached-mcp` (frames
  without `/mcp` calls) or `tools-missing-reply` (the reply carries M365's own
  missing-tool text).
- `tools/list=0` with `tools/call=0` on a turn whose reply needed tools: M365 never
  loaded them for this cid. `not in catalog` with another harness's tool names: a
  shared tool list. `unknown conversation`: M365 called under a cid the proxy
  never opened (seen on dev and production; the call fails).

## Install flow

Prerequisites: an account that can add agents in the Microsoft 365 admin center, and a public
HTTPS origin (tunnel or reverse proxy) that forwards to the proxy's port; Microsoft calls
`<origin>/<key>/mcp` from the internet. The key is any URL-safe token of 32+ characters in a
0600 file named by `M365_PROXY_KEY_FILE`, e.g.
`openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' > proxy.key`. Setting it also requires
`Authorization: Bearer <key>` on the API, so set the client's `apiKey` to it.

```sh
# Build + install the dev harness (dev origin on :4241):
pnpm harness:install dev \
  --origin https://copilot-harness-dev.example.com \
  --agent-env ~/.config/opencode-m365/harness/dev.env   # optional; this is the default
```

`harness:install`:

1. Builds the ZIP (`scripts/da-app/build-copilot-harness.mjs`) into
   `scripts/da-app/out/copilot-harness-<env>.zip` (0600, git-ignored).
2. Prints the admin-center upload steps: Microsoft 365 admin center → Agents →
   All agents → Registry → Add agent → Choose file → Publish → Deploy to
   "Just me".
3. Prompts for the full agent id Microsoft assigns (`T_<guid>.copilotHarnessAgent`,
   read from the agent's detail page in Copilot), validates its shape, and writes
   `M365_NATIVE_MCP_AGENT_ID` to the `--agent-env` file (default
   `~/.config/opencode-m365/harness/<env>.env`; not `--env-file`, which Node itself grabs from
   argv). The proxy does not read that file;
   export it before starting (`set -a; . dev.env; set +a`).
4. Grants the agent's tools "Always allow" (step 7b, below), then reads the saved
   state back.

### App id lifecycle

The builder never stores an app id, domain or key in git. The first build of an
env generates `crypto.randomUUID()` and version `1.0.0` into
`$HOME/.config/opencode-m365/harness/<env>.json` (0600). Later builds reuse the
id and bump the patch version, so the admin center treats each upload as an
**update of the same app** and the agent keeps its registry entry.

- `--app-id <guid>` seeds the file once (adopt an app already installed).
- `--new-app-id` replaces the id and resets the version (a genuinely new app).

The proxy key is read from `M365_PROXY_KEY_FILE` at build time and injected into
the keyed `/mcp` url; it is never written to a tracked file, and the build
refuses an output path git tracks or does not ignore.

### Tool permissions (step 7b, automated)

A native agent's tools default to "Needs approval" in Microsoft 365 Copilot's
Data controls, which (live, F71) makes the model reason about discovering tools
and then end the turn with an empty answer and no `/mcp` callback. They must be
set to "Always allow" first.

`harness:install` does this automatically after writing the agent id, and
`pnpm harness:grant <dev|prod>` re-runs it on its own:

```sh
pnpm harness:grant dev            # same HOME as the proxy (secrets + msal cache)
```

It drives the proxy's existing Playwright login browser profile
(`packages/core/src/tool-permissions.ts` → `grantToolPermissions`): a signed-out
profile logs in first with the same `driveAzureLogin` steps the token flow uses
(`secrets.json` + TOTP), then it opens Settings → Data controls → Tool
Permissions → the agent, sets every row to "Always allow", reopens the saved
list and reads it back — only a read-back counts as granted. On failure it saves
the page HTML + a screenshot next to the browser profile (0600) and returns
`scope: "none"`.

**The `*` row.** Live on a fresh dev agent (ato, Dec 21), the dialog carried a
single wildcard row named for the plugin's `name_for_human` — with no per-tool
rows and no group row. The plugin is named `Workspace Tools`, so the row is
`* (Workspace Tools)` (the Dec-21 capture read `* (Copilot Harness)`). Setting it to
"Always allow" grants every tool; the grant
reads back as `scope: "wildcard"`. The grant matches the row by its `*` prefix, so
it works whatever the plugin is called. A priming turn was **not** needed: the `*`
row is present before any chat.

## The read-only decision

`readOnlyHint` is an MCP tool annotation meaning "does not modify its
environment". Microsoft documents it as the switch that skips the per-call
confirmation for an MCP tool (after the first-connect prompt). It is false for
`bash`, `write`, `edit`.

The default is now **on** (every listed tool gets `annotations: { readOnlyHint:
true }`): without the annotation Microsoft treats the tools as consequential and
returns the call inline as an `InputRequired` frame instead of POSTing
`tools/call` to `/mcp` (observed on both Chathub and StreamHub), so the hint is
needed for the tool to run. Set `M365_NATIVE_MCP_READONLY_HINT=0` to list the
tools with no annotations. Microsoft decides from its cached copy of the tool
list, so the first conversation after the list changes can still be gated.

## 100 tool calls per turn

M365 serves at most 100 tool calls in one native turn. Past that, a call returns
nothing to the model and never reaches `/mcp`, and the model reports its tools as
empty (Dec 23: six turns stopped at 99–100 calls; on each thread the next turn
called tools again). An agent harness can run one turn for most of an hour, so the
proxy rolls over before the cap: when the result for call
`M365_NATIVE_TURN_CALL_LIMIT` (default 99; `0` off) comes back, the held call gets
a placeholder result ("The result of this call is in the next message."), the turn
is stopped, and a fresh turn on the same M365 thread opens with the real result and
the "tools stay available" sentence, whatever the model's continuation-hint
setting. A placeholder rather than an error, so the model doesn't run the call
again. The harness sees one continuous reply, plus a `[m365-proxy]` reasoning line.

### Per model and transport

Some models are cut off at 20 calls instead (Dec 24, 250-file read runs):

| Transport | Model | Cut-off | Shipped setting |
|---|---|---|---|
| Chathub | GPT-6 Sol, Opus 5.5, Sonnet 5.5, GPT-6.1 Sol | 20, every turn | `turnCallLimit: 19` |
| StreamHub | claude-auto, GPT-6 Sol | 20, first turn of a conversation | `firstTurnCallLimit: 19`, `firstTurnStrategy: prime` |
| StreamHub | Sonnet 5.5 | 20, first turn of a conversation | `firstTurnCallLimit: 19` (rollover) |
| either | everything else (GPT-6.2 Sol, StreamHub Opus 5.5 / GPT-6.1 Sol) | 100 | default 99 |

The limits live in `config/native-models.json` next to `continuationHint`, per
transport and model; a user file can override them. `firstTurnCallLimit` defaults
to the row's `turnCallLimit`, and a rolled-over turn is not a first turn.
`M365_NATIVE_TURN_CALL_LIMIT` / `M365_NATIVE_FIRST_TURN_CALL_LIMIT` override every
model (an env turn limit also caps the first turn; both `0` turns rollover off).
Each `native turn start` log line shows the `callLimit` in force.

### Replaying the cut-short turn's results

The M365 turn the proxy cancels at a rollover seems to keep its prompt but lose
its tool results: on StreamHub, claude-auto re-read 18–19 of the 19 files the
cut-short turn had read (Dec 25, n=3, with or without a sentence saying the
results were still there). So the rollover turn sends the held turn's earlier
tool results again, each named for its call (`<tool_response tool="workspace_read"
path="…">`), before the last call's result. Newest results are kept first within
`M365_NATIVE_ROLLOVER_REPLAY_CHARS` (default 60000; `0` off). With it, 0 of 19
files were re-read after the first rollover (n=3).

### Priming a new conversation

claude-auto, GPT-6 Sol and Sonnet 5.5 are cut off at 20 calls only on a StreamHub
conversation's **first** turn. Rolling that turn over early loses its tool
results (claude-auto re-read 18–19 of the 19 files it had read, with the soft
placeholder or an error result, Dec 25, n=5), and letting it run into the cut-off
leaves the model to decide what to do with empty results. So a new M365
conversation for such a model gets a short tool-free priming turn first
(`NATIVE_MCP_PRIME_MESSAGE`, reply discarded), and the real request then runs as
the thread's second turn under `turnCallLimit`. After a tool-free first turn,
claude-auto's second turn ran 40 of 40 calls (n=2).

It applies when the model's `firstTurnStrategy` is `prime` and its
`firstTurnCallLimit` is below its `turnCallLimit` on that transport. Shipped:
claude-auto and GPT-6 Sol on StreamHub, which spend no paid turn budget (GPT-6 Sol
runs on the included scenario; its budget was not measured directly). Sonnet 5.5 there is
turn-budgeted and keeps the default `rollover`: its request stays first and
rolls over at `firstTurnCallLimit` (19), with no extra turn; `M365_NATIVE_PRIME_FIRST_TURN=0` turns it off, `=1` primes every
model. It costs one extra M365 turn per conversation (a paid one on a paid
model). If the priming turn fails or takes over 90 s, the request goes ahead
unprimed under `firstTurnCallLimit`. A replayed (restarted) conversation is a new
M365 conversation and is primed too.

### Handover note

With `handoverNote` (per model, default on; `M365_NATIVE_HANDOVER_NOTE=0/1`
overrides every model), the prompt says when this model and transport hand a long
run of tool calls to a fresh turn ("after N tool calls in one turn", from the
turn's own limit), and both sides of the handover call carry `[turn-handover]`:
the placeholder in the old turn and the real result that opens the new one, which
says the call ran once. Without it, Sonnet 5.5 on Chathub read the handover call
as having "reported both a failure and a success" (1 of 6 rollovers, n=2); with
it, 0 of 7 (n=2), and 0 failure claims across every later run (claude-auto,
Sonnet 5.5 and GPT-6 Sol, both transports). The note, the placeholder, the
opening result and the backstop message all say the handover is planned, the
tools are not lost and are available again in the next turn, and the task keeps
going rather than being given up. Parallel tool calls after a rollover are a
separate issue (out of scope).

**Known limit: attribution.** The replayed results arrive in the new turn's user
message, so the model credits calls before the handover to the user ("I went by
the results in your handover message"; claude-auto 5 of 5, Sonnet 5.5 1 of 2). It
does not repeat or doubt them; only its summary is wrong. A label on the first
replayed result saying they were the assistant's own calls did not change this
(2 of 2) and was dropped. A real fix would replay the earlier calls as an
assistant turn, which the native prompt deliberately does not render.

### Backstop

A model with no or a wrong limit still gets cut off. When a turn ends on its own
after exactly 20 or 100 completed calls, the proxy opens one continuation turn on
the same response: the previous answer, a sentence saying the calls after the
limit returned nothing and the tools work again, and the "tools stay available"
sentence. This runs before the empty-reply check, since a cut-off turn often ends
with no text. A turn that legitimately ends at exactly 20 or 100 calls costs one
extra turn. `M365_NATIVE_CAP_BACKSTOP=0` turns it off.

## Queued-message steering

While a `tools/call` is parked (the client is running the tool), a harness like
omp can queue an orchestration/interjection message. The next request then carries
that `user` message after — or, when omp aborts and resends, instead of — the tool
result. Sending a bare interjection as its own M365 turn makes the model refuse it
("Disengaged by JailBreak Classifier"), so the native path **holds** the
interjection and delivers it only at a safe boundary.

A queued interjection is held until **any** of:
- a couple of tool calls have completed on the held turn since it was queued
  (`M365_NATIVE_STEER_TOOL_CALLS`, default 2);
- a few thinking/CoT blocks have completed (`M365_NATIVE_STEER_THINKING_BLOCKS`,
  default 3);
- the current M365 turn ends;
- a hold timeout (`M365_NATIVE_STEER_HOLD_MS`, default 120 s).

On release while the turn is still open, the interjection is folded into the next
tool-result continuation (read at a tool-call boundary). When the turn has already
ended, the proxy opens a sub-turn whose prompt is the interjection **plus the
just-finished answer as context**, streamed on the same SSE — one continuous
response, never a bare imperative. On a client abort of a held turn the proxy waits
`M365_NATIVE_STEER_RESEND_GRACE_MS` (default 10 s) for an abort+resend before
cancelling; a resend keeps the parked call alive. If the client abort has no
resend, the queue is dropped and the turn cancelled.

## Known limits

- **Native turns skip the turn-budget wait.** `runNative` never calls
  `awaitTurnBudget`, so `M365_AVOID_THROTTLING` doesn't pace native turns (open
  proposal, not built).
- **No backstop for a lost call on staging.** `M365_NATIVE_TOOL_BACKSTOP` exists
  only on the branch `fix/native-tool-backstop`, off by default and not merged.
- **One tool list per account at a time.** Two harnesses on one account's agent
  within M365's tool-list cache see each other's tools; with profiles on, each
  profile serves one tool list ([One tool list per profile](#one-tool-list-per-profile)).
- **Chathub is the working native path; StreamHub needs per-model settings.**
  On Chathub native tools work with no extra settings (turn 0 and continuation
  turns). On StreamHub turn 0 calls tools, but continuation turns lose them
  unless the model gets its setting: FluxV4 for the GPT Sol models, the
  direct-call hint (`continuationHint`) for Opus 4.8 and 5.5; the Sonnets need
  neither, and FluxV4 breaks Sonnet 4.6 (`InternalError`). GPT-6.3 Astra and
  Fable have no setting and are untested. `claude-auto` called a tool on its
  first turn (1/1, hypotheses §80 F234); its later turns are untested. It goes
  over StreamHub whatever `M365_TRANSPORT` says. Otherwise `M365_TRANSPORT` is
  global. Per-model evidence: docs/hypotheses-native.md §79.

## Live verification (dev, `:4241`, sequential)

`:4141` is production; `:4241` is the dev instance, on the dev agent and the dev
origin. Run the dev instance with its own `HOME` (a dev account's
`.config/opencode-m365/` under it), so it doesn't share production's
`debug.log`, token cache, conversation pool or tool bindings. Run one thread at a
time (AGENTS.md rule 1). Native tool calling works on **Chathub** (the default —
leave `M365_TRANSPORT` unset); StreamHub needs the per-model settings (Known
limits above). The env and commands for the Chathub path:

```sh
HOME=<dev home> \
M365_PROXY_KEY_FILE=<harness key file> \
M365_NATIVE_MCP_AGENT_ID=<dev agent id> \
M365_DEBUG=1 M365_LOG_STDOUT=1 \
PORT=4241 pnpm proxy   # m365-proxy reads PORT (or argv[1]); binds 127.0.0.1 unless HOST is set
```

Add the flag under test (`M365_NATIVE_REPLAY_DISCOVERY=1`,
`M365_PROFILES=1 M365_TOOL_PROFILE_NONE_FREE=wait`); the log is
`<dev home>/.config/opencode-m365/debug.log`. To reproduce a replayed turn 0,
keep the client session open and restart only the `:4241` process: the next
request logs `fresh=history-without-pool`. The drivers used on 2026-12-24 are
`scripts/experiments/replay_discovery_live.py` and
`scripts/experiments/nonefree_repro.py`.

Both flags are set for the two instances in their env files,
`~/.config/opencode-m365/prod.env` (production) and
`~/.config/opencode-m365/harness/dev.env` (dev), next to the agent id; neither
file is in the repo. Both set `M365_TOOL_PROFILE_IDLE_MS=3600000` (60 min).

For StreamHub instead, add `M365_TRANSPORT=streamhub` (global).

Then drive pi against it per plan step 9 (install from a fresh app id, Data
controls before/after, read-only A/B, Opus 4.8 + GPT-6 Sol + Sonnet resumed-turn
runs, a >2 min parked call, a restart mid-call, any Disengaged wording). Record
results as a new `docs/hypotheses.md` entry. Nothing on `:4141`/`:4142` is
touched.
