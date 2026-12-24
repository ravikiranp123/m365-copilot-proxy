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

M365 caches a native agent's tool list per account for 3–5 minutes after its
last use. Two harnesses with different tools (omp and Hermes, say) on one
account's agent inside that window see each other's tools: the model calls the
other harness's tool or reports a configuration conflict.

With `M365_PROFILES=1` the proxy hashes a native tool request's tool list into a
*tool profile* (`toolProfileOf`, `tp_<hash>`; `tool-bindings.ts`) and binds each
account profile to one tool profile at a time. A native tool request goes to:

1. the conversation's pinned profile, while it is bound to this tool profile;
2. else the least loaded profile bound to it;
3. else a free profile (the pinned one first), which is then bound to it.

The candidates are the enabled profiles with a native agent id and budget for
the model. With none free, the request runs where it would have without tool
profiles, and the proxy warns that this turn may see another harness's tools. An
explicit `<profile>/<model>` prefix, or a request answering a parked call, keeps
its profile.

Every routed request and every `/mcp` `tools/list` / `tools/call` for the tool
profile keeps its binding alive. A binding idle for `M365_TOOL_PROFILE_IDLE_MS`
(default `300000`, 5 min; `600000`, 10 min, with `M365_TOOL_PROFILE_NONE_FREE=wait`)
with no `tools/call` parked is freed on the next native tool request, by which
time M365 has dropped its cached list. In wait mode a harness still missed its
tools 6.6 min after another harness's last turn on the agent, hence the longer
default (docs/experiments/2026-12-24-none-free-repro.md). Bindings live in
`tool-bindings.json` beside `conversations.json`, so a restart keeps them, and
the dashboard shows each profile's binding. Each decision is a log line:

```
tool-profile tp_<hash> → <profile> (claimed)
tool-profile tp_<hash> → <profile> (bound)
tool-profile tp_<hash> → <profile> (evicted, idle <n> s)
```

(`reused` for another conversation on a bound profile, `none-free` when every
profile serves another tool list.)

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
rows and no group row. The plugin is now named `Workspace Tools`, so the row is
`* (Workspace Tools)` (the earlier Dec-21 capture, before the rename, read
`* (Copilot Harness)`). Setting it to "Always allow" grants every tool; the grant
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

- **20 tool calls per M365 turn.** The 21st call in a turn never reaches the
  proxy (F71, 2026-12-20). The client's own turn structure (one call, result,
  next request) is unaffected; this caps calls the model fires within one open
  M365 turn.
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

Run one thread at a time (AGENTS.md rule 1), on the dev agent, against the dev
origin. Native tool calling works on **Chathub** (the default — leave
`M365_TRANSPORT` unset); StreamHub needs the per-model settings (Known limits
above). The env and commands for the Chathub path:

```sh
HOME=/tmp/m365-ato-home \
M365_PROXY_KEY_FILE=<harness key file> \
M365_NATIVE_MCP_AGENT_ID=<dev agent id> \
PORT=4241 pnpm proxy   # m365-proxy reads PORT (or argv[1]); binds 127.0.0.1 unless HOST is set
```

For StreamHub instead, add `M365_TRANSPORT=streamhub` (global).

Then drive pi against it per plan step 9 (install from a fresh app id, Data
controls before/after, read-only A/B, Opus 4.8 + GPT-6 Sol + Sonnet resumed-turn
runs, a >2 min parked call, a restart mid-call, any Disengaged wording). Record
results as a new `docs/hypotheses.md` entry. Nothing on `:4141`/`:4142` is
touched.
