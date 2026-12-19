# Copilot Harness — build and installation

## Package

We built a Microsoft 365 declarative agent named **Copilot Harness** with a
**Workspace Tools** action. The action uses `RemoteMCPServer`, with dynamic tool
discovery (`functions: []`, `run_for_functions: ["*"]`).

The package contains `manifest.json`, `declarativeAgent.json`, `ai-plugin.json`,
`color.png` and `outline.png`. The source definitions are `scripts/da-app/copilot-harness.manifest.json`,
`copilot-harness.agent.json` and `copilot-harness.plugin.json`. They retain the
native MCP schema versions and permissions; icons come from `pkg-remote-mcp`.
Both environments use agent ID `copilotHarnessAgent`, action `workspaceTools`
and plugin namespace `workspace`, with separate production/development app GUIDs.
The builder injects the environment and shared key into private output only.

Production uses `https://copilot-harness.ravimakes.com/<key>/mcp` on port 4141.
Development uses `https://copilot-harness-dev.ravimakes.com/<key>/mcp` on port 4241.
API and MCP share each listener and the same key. The plugin declares `auth: None`;
the proxy validates the URL key. API requests use `Authorization: Bearer <key>`.
The ZIP therefore contains a credential and stays private and Git-ignored.

## Build

The shared key is read from `M365_PROXY_KEY_FILE`. From the repo root:

```sh
export M365_PROXY_KEY_FILE="$HOME/.config/opencode-m365-gateway/harness.key"

node scripts/da-app/build-remote-mcp-probe.mjs
node scripts/da-app/build-remote-mcp-probe.mjs \
  https://copilot-harness-dev.ravimakes.com
```

These produce:

```text
scripts/da-app/copilot-harness.zip
scripts/da-app/copilot-harness-dev.zip
```

The current default package version is `1.1.2`. The second positional argument
sets the version when building an update:

```sh
node scripts/da-app/build-remote-mcp-probe.mjs \
  https://copilot-harness.ravimakes.com 1.1.2
```

## Installation and permissions

The user deployed the production app to **ato** through the **Microsoft 365 admin
center**, then approved the requested permissions. The deployment path is
**Agents → All agents → Registry**; older layouts may expose it under
**Settings → Integrated apps**.

To install, choose **Add agent → Choose file** and upload the ZIP. For an existing
app, use its update flow. Review permissions, select **Just me / ATO** for both
**Publish** and **Deploy**, and finish deployment. Publish controls who can
install; Deploy preinstalls the app for the selected audience.

The manifest retains the existing `identity` and `messageTeamMembers` permissions.
These are reviewed in the admin deployment wizard. The Workspace Tools connection
requires a separate first-use approval: open the agent in M365 Copilot, request a
workspace-tool action, and click **Allow** when Copilot says it will connect to
Workspace Tools. No OAuth vault configuration is used by this package.

## Installed agent binding

The full agent ID comes from opening the deployed agent in Copilot. We set it as
`profiles.ato.env.M365_NATIVE_MCP_AGENT_ID` in `config/profiles.json`, preserving
the rest of the ato record, then reload normally:

```sh
pnpm profiles stop gateway ato
pnpm profiles start ato gateway
```

Here `gateway` is the M365 proxy on 4141; ato's private worker is on 4142. Normal
startup creates the account's login-browser profile when needed.

The current installed production agent uses:

```text
T_eaf7f8e8-e5a1-d046-5581-b06c4a59ff5e.copilotHarnessAgent
```

The builder emits local ID `copilotHarnessAgent` for both apps. Source changes do
not update the installed app. After installing an update, copy its actual full
agent ID and update the binding; do not infer it from the local ID or app GUID.
