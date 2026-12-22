# In-process multi-profile (`M365_PROFILES`)

By default the proxy serves one M365 account, from
`~/.config/opencode-m365/` (`secrets.json`, `msal-cache.json`, `browser-profile/`,
`agent-id.json`). The **profiles** layer lets one proxy — one process, one port,
no gateway and no per-profile workers — serve several accounts, routing each
conversation to a profile and keeping that assignment sticky.

The layer is **off by default**. With `M365_PROFILES` unset the proxy is the
single-account proxy it has always been: no registry, no prefixes, today's paths
and behaviour exactly. Set `M365_PROFILES=1` to turn it on.

## Model

A **profile** is a set of files, nothing running:

| Per profile | File |
|---|---|
| credentials | `profiles/<name>/secrets.json` |
| token cache | `profiles/<name>/msal-cache.json` |
| login browser | `profiles/<name>/browser-profile/` |
| tool agent id | `profiles/<name>/agent-id.json` |
| native agent id | `profiles.json` entry (`nativeMcpAgentId`) |
| priority-access walls | in memory, keyed by profile |

On (`M365_PROFILES=1`) each account nests under
`~/.config/opencode-m365/profiles/<name>/` — the same layout the integration
branch uses, so existing `profiles/<name>` dirs work unchanged.

Two JSON files in the config dir drive routing:

- **`profiles.json`** — `{ "default": "<name>", "profiles": { "<name>": { "enabled": true, "nativeMcpAgentId"?: "T_…" } } }`.
  Reloaded when it changes on disk, so `pnpm profiles …` edits take effect without
  a restart.
- **`conversations.json`** — `{ "<conversationKey>": { "profile": "<profile>", "at": "<ISO time>" } }`.
  Written on every assignment and move, read at startup, so a conversation keeps
  its profile across restarts. `at` is the conversation's last request, written at
  most once a minute. A pin idle longer than `M365_CONVERSATION_TTL_HOURS` (24 by
  default, the same idle time after which the proxy forgets the M365 conversation)
  is dropped, so the file doesn't grow without bound. The older
  `{ "<conversationKey>": "<profile>" }` form still reads.

## Routing

For each request the proxy resolves a profile from the conversation key
(the Phase-1 client-session identity):

1. an explicit `<profile>/<model>` prefix wins, is stripped before routing, and
   pins the conversation to that profile;
2. otherwise the pinned profile for the conversation;
3. otherwise the default profile (or the first enabled one with budget), recorded.

The handler then runs inside that profile's account scope
(`runInAccount`), so auth, the token cache, the tool agent and the
priority-access walls all resolve to that account. Nothing else in the handler
changes.

Prefixed IDs are accepted but **not** listed in `/v1/models`; they are for
sending by hand (testing, or pinning a credit model to a specific account):

```sh
curl …/v1/chat/completions -d '{"model":"ato/claude-opus-4.8", …}'
```

### Move on exhausted budget

When the profile a turn would use has run out of priority-access budget for the
model (the account daily limit, a metered budget like Opus 5.5, or a remembered
`OutOfCredits` wall), the proxy moves the conversation to another **enabled**
profile that still has budget, replays the full transcript there (the existing
new-conversation replay path), and re-pins the registry. This happens only at
turn start, never with a parked native tool call. If no enabled profile has
budget, the request gets today's 429.

## CLI

`pnpm profiles <command>`:

| Command | Effect |
|---|---|
| `list` (`ls`) | profiles with their flags (enabled/default/harness) and conversation counts |
| `add <name> [--email E --password P --mfa SEED] [--secrets FILE] [--native-agent T_...] [--no-signin]` | write `secrets.json` (or copy `--secrets`), then sign in **headlessly** so a bad credential fails now; the first profile becomes the default. `--native-agent` records the profile's own harness agent id (else the global `M365_NATIVE_MCP_AGENT_ID` applies). `--mfa-secret` is accepted for `--mfa`; the worker-era `--port`, `--agent` and `--data-dir` are refused, as is any unknown flag |
| `rm <name> [--purge]` | remove the profile and its conversation pins; `--purge` also deletes its directory |
| `enable <name>` / `disable <name>` | a disabled profile gets no new conversations |
| `default <name>` | set the default profile |
| `usage [all\|<name>...]` | each named profile's last priority-access budgets (read from its recorded `metering.json`; run a paid-scenario turn first) |
| `sync` | read the running proxy's `/v1/models` (with `M365_PROXY_KEY`/`_FILE` when set) and write them as pi's `m365` provider in `~/.pi/agent/models.json` (`M365_PI_AGENT_DIR` / `PI_CODING_AGENT_DIR` override), replacing that provider's model list and leaving every other provider untouched |
| `start` / `stop` / `restart [all\|<name>...]`, `status` | proxy lifecycle for proxyctl's `external` mode; names enable (start) or disable (stop) those profiles |

The running proxy reloads `profiles.json` on change, so these take effect without
a restart.

To see every profile's budget, conversations and the aux pool at once, open the
proxy's `/dashboard` (README, *Dashboard*). With profiles on, each enabled profile
gets one free `Magic` turn at startup to read its allowances
(`M365_METERING_WARMUP`).

## Native MCP per profile

Each account installs its own Copilot Harness (`pnpm harness:install` per
profile) and records its agent id in that profile's `profiles.json` entry. The
native-MCP bridge is keyed by the upstream M365 conversation id, so no change is
needed beyond sending the turn with the profile's agent id. See
[docs/native-mcp.md](native-mcp.md).

## Not doing

Advertising prefixed IDs in `/v1/models`, least-active placement, health scoring,
cost-tier model policy, per-profile `/v1/models`, gateway discovery, per-profile
ports or worker processes.

## Env

| Variable | Default |
|---|---|
| `M365_PROFILES` | off. `1` turns on the profiles layer |
| `M365_PROFILES_FILE` | `<config>/profiles.json`. Overrides where the registry reads/writes profiles.json |
| `M365_CONFIG_DIR` | `~/.config/opencode-m365`. The base config dir: the single-account files, the default `profiles.json`, and the `profiles/<name>/` tree all live under it (used with profiles off too) |
