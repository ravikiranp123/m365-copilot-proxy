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

> Scope: one harness per account + agent. Routing between harnesses with
> different tool catalogs is phase-3 (profiles) work.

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
| `M365_NATIVE_MCP_TIMEOUT_MS` | `3600000` (60 min) | How long a parked tool call waits for the client's result. A lower value is raised to 60 min with one warning. |
| `M365_NATIVE_MCP_KEEPALIVE_MS` | `15000` | SSE keepalive interval on `/mcp`. |
| `M365_NATIVE_MCP_READONLY_HINT` | off | Annotate every listed tool with `readOnlyHint: true`. See the read-only decision below. |
| `M365_NATIVE_MODELS_FILE` | `~/.config/opencode-m365/native-models.json` | Path to the per-model native settings override file (see below). |

## Per-model settings (`config/native-models.json`)

The native path reads each model's routing and settings from a config file, not
from code. The shipped defaults are the tracked `config/native-models.json`
(validated by `config/native-models.schema.json`); an optional user file at
`~/.config/opencode-m365/native-models.json` (or the path in
`M365_NATIVE_MODELS_FILE`) is merged over it. Only the native MCP path (the
declarative-agent turn) reads this; agent-less routing is unchanged.

Both files have the same shape: a `defaults` block that every model gets, and
`models` rows that hold only what differs. Each model's settings are merged least
to most specific: shipped `defaults` → user `defaults` → shipped model row → user
model row.

Fields (in `defaults` or a model row):

| Field | Meaning |
|---|---|
| `transport` | `chathub` or `streamhub` — which M365 WebSocket the native turn uses. |
| `scenario` / `licenseType` | The entitlement pair the turn is served under, e.g. `OfficeWebIncludedCopilot` / `Starter` (unmetered) for an included model. `M365_SCENARIO` / `M365_LICENSE_TYPE` still override these. |
| `streamHubVariants` | Extra StreamHub `variants` appended for this model (e.g. `feature.enableFluxV4`). |
| `continuationHint` | Whether a turn ≥1 gets the "tools can be called again directly" sentence. |

Shipped `defaults`: `chathub`, the included pair (`OfficeWebIncludedCopilot` /
`Starter`), no variants, no hint. Model rows add only what differs: FluxV4 for
the GPT-6 Sol family, the paid pair for `gpt-6.2-sol` and `claude-opus-5.5`, the
hint for the Opus models. A model with no row in either file leaves routing to the
normal path and adds no variants or hint; a model needs a row (even `{}`) to be
routed natively.

Example user file, putting every model on StreamHub and adding one model:

```json
{
  "defaults": { "transport": "streamhub" },
  "models": { "my-model": { "continuationHint": true } }
}
```

The files are validated with zod at startup (when native MCP is enabled); an
invalid or unreadable file, or a merged row that is still missing a field, fails
boot with one error naming the file and the offending field. It is never
silently ignored.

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
single wildcard row labelled `* (Copilot Harness)` — named for the plugin, not
`Workspace Tools` — with no per-tool rows and no group row. Setting it to "Always
allow" grants every tool; the grant reads back as `scope: "wildcard"`. The row
label is matched by its `*` prefix, so it works whatever the plugin is called. A
priming turn was **not** needed: the `*` row is present before any chat.

> StreamHub `InputRequired` gate (open item): with a row set to `transport:
> streamhub`, M365 does the `/mcp` discovery (`tools/list`) but returns the tool
> call inline as a native-action `InputRequired`/`isConsequential` frame rather
> than an HTTP `tools/call`, so the turn produces no tool execution. This is not
> yet handled; Chathub is the working native path. See the StreamHub diagnosis
> report for the frames.

## The read-only decision

`readOnlyHint` is an MCP tool annotation meaning "does not modify its
environment". Microsoft documents it as the switch that skips the per-call
confirmation for an MCP tool (after the first-connect prompt). It is false for
`bash`, `write`, `edit`.

The default ships **honest annotations (none)**: tools are listed with the
client's name, description and input schema and no annotations.
`M365_NATIVE_MCP_READONLY_HINT=1` turns the hint on for every tool. Two things
are unmeasured and settled by the live A/B (plan step 9.3):

- whether Sydney shows annotations to the model, and
- whether Data controls offers "Always allow" for a tool without the hint.

If the hint-less path shows a confirmation card on every call, the default is
revisited.

## Known limits

- **20 tool calls per M365 turn.** The 21st call in a turn never reaches the
  proxy (F71, 2026-12-20). The client's own turn structure (one call, result,
  next request) is unaffected; this caps calls the model fires within one open
  M365 turn.
- **One harness per account + agent.** Cross-harness routing is phase-3 work.

## Live verification (dev, `:4241`, sequential)

Run one thread at a time (AGENTS.md rule 1), on the dev agent, against the dev
origin. The exact env and commands:

```sh
HOME=/tmp/m365-ato-home \
M365_PROXY_KEY_FILE=<harness key file> \
M365_NATIVE_MCP_AGENT_ID=<dev agent id> \
M365_TRANSPORT=streamhub \
PORT=4241 pnpm proxy   # m365-proxy reads PORT (or argv[1]); binds 127.0.0.1 unless HOST is set
```

Then drive pi against it per plan step 9 (install from a fresh app id, Data
controls before/after, read-only A/B, Opus 4.8 + GPT-6 Sol + Sonnet resumed-turn
runs, a >2 min parked call, a restart mid-call, any Disengaged wording). Record
results as a new `docs/hypotheses.md` entry. Nothing on `:4141`/`:4142` is
touched.
