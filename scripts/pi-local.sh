#!/usr/bin/env bash
# Launch the `pi` harness pointed at the LOCAL M365 proxy, using an isolated,
# repo-local pi HOME (./.pi-local) so it never touches your real ~/.pi config,
# sessions, or auth.
#
#   pnpm run pi                    # interactive, default model m365-copilot
#   PORT=24034 pnpm run pi         # point at a proxy on a different port
#   MODEL=quick pnpm run pi        # different default model
#   M365_PI_PROXY_KEY=<key> pnpm run pi # managed gateway caller key (persisted to no Pi config)
#   pnpm run pi -- -p "write hi"   # pass a prompt / extra pi flags through
#
# Start managed workers and gateway first: pnpm profiles start all.
# With no managed routing config, the legacy local proxy defaults to :4141.
set -euo pipefail

PORT="${PORT:-4141}"
MODEL="${MODEL:-}"
BASE="http://localhost:${PORT}/v1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIHOME="${PIHOME:-$ROOT/.pi-local}"

mkdir -p "$PIHOME/.pi/agent"

PROFILE_CONFIG="${M365_PROFILES_FILE:-$ROOT/config/profiles.json}"
if [[ "$PROFILE_CONFIG" != /* ]]; then
  PROFILE_CONFIG="$ROOT/$PROFILE_CONFIG"
fi
M365_PROFILES_FILE="$PROFILE_CONFIG"
export M365_PROFILES_FILE
MANAGED_CONFIG="$(node --input-type=module -e '
import { existsSync, readFileSync } from "node:fs";
const path = process.env.M365_PROFILES_FILE;
if (!existsSync(path)) process.exit(0);
const registry = JSON.parse(readFileSync(path, "utf8"));
if (!registry.routing) process.exit(0);
const profile = registry.defaultProfile && registry.profiles[registry.defaultProfile]
  ? registry.defaultProfile
  : Object.keys(registry.profiles ?? {})[0];
if (!profile || !registry.profiles?.[profile]?.models?.length) {
  throw new Error("managed Pi setup requires a default profile with at least one configured model");
}
process.stdout.write(`${profile}|${registry.routing.port}`);
')"
MANAGED_DEFAULT_PROFILE=""
MANAGED_GATEWAY_PORT=""
if [[ -n "$MANAGED_CONFIG" ]]; then
  IFS='|' read -r MANAGED_DEFAULT_PROFILE MANAGED_GATEWAY_PORT <<< "$MANAGED_CONFIG"
  PORT="$MANAGED_GATEWAY_PORT"
  BASE="http://localhost:${PORT}/v1"
fi

if [[ -n "$MANAGED_DEFAULT_PROFILE" ]]; then
  # Keep the caller credential in process memory only; Pi's models.json stores
  # its environment-variable reference, never the key itself.
  M365_PI_PROXY_KEY="$(ROOT="$ROOT" node --input-type=module -e '
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseEnv } from "node:util";
const root = process.env.ROOT;
const envFile = resolve(root, ".env");
const dotenv = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
const env = { ...dotenv, ...process.env };
const direct = (env.M365_PI_PROXY_KEY || env.M365_PROXY_KEY || "").trim();
if (direct) process.stdout.write(direct);
else {
  const file = (env.M365_PI_PROXY_KEY_FILE || env.M365_PROXY_KEY_FILE || "").trim();
  if (file) process.stdout.write(readFileSync(isAbsolute(file) ? file : resolve(root, file), "utf8").trim());
}
')"
  M365_PROXY_KEY="$M365_PI_PROXY_KEY" M365_PI_AGENT_DIR="$PIHOME/.pi/agent" pnpm --dir "$ROOT" profiles sync --pi-only
  MODEL=${MODEL:-$(DEFAULT_PROFILE="$MANAGED_DEFAULT_PROFILE" PI_AGENT_DIR="$PIHOME/.pi/agent" node --input-type=module -e '
import { readFileSync } from "node:fs";
import { join } from "node:path";
const profile = process.env.DEFAULT_PROFILE;
const agentDir = process.env.PI_AGENT_DIR;
const registry = JSON.parse(readFileSync(process.env.M365_PROFILES_FILE, "utf8"));
const ids = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers?.m365?.models?.map((model) => model.id) ?? [];
const preferred = `${profile}/${registry.profiles?.[profile]?.models?.[0] ?? ""}`;
const selected = ids.includes(preferred) ? preferred : ids.find((id) => id.startsWith(`${profile}/`)) ?? ids[0];
if (!selected) throw new Error("managed gateway discovery returned no Pi models");
process.stdout.write(selected.trim());
')}
  cat > "$PIHOME/.pi/agent/settings.json" <<EOF
{"defaultModel":"$MODEL","defaultProvider":"m365","enableInstallTelemetry":false,"compaction":{"enabled":true}}
EOF
else
  MODEL="${MODEL:-m365-copilot}"
  # Legacy single-proxy setup retains its established static model catalog.
  cat > "$PIHOME/.pi/agent/models.json" <<EOF
{"providers":{"m365":{"api":"openai-completions","apiKey":"not-needed","baseUrl":"$BASE","compat":{"supportsDeveloperRole":false,"supportsReasoningEffort":false,"supportsUsageInStreaming":false},"models":[
  {"id":"m365-copilot","name":"M365 Copilot (default / magic)"},
  {"id":"auto","name":"Auto (magic)"},
  {"id":"quick","name":"Quick"},
  {"id":"think-deeper","name":"Think Deeper (reasoning)"},
  {"id":"gpt-5.4","name":"GPT-5.4 (reasoning)"},
  {"id":"gpt-5.4-think-deeper","name":"GPT-5.4 Think Deeper"},
  {"id":"gpt-5.4-quick","name":"GPT-5.4 Quick"},
  {"id":"gpt-5.3","name":"GPT-5.3 Quick"},
  {"id":"gpt-5.3-quick","name":"GPT-5.3 Quick"},
  {"id":"gpt-5.3-think-deeper","name":"GPT-5.3 Think Deeper"},
  {"id":"gpt-5.2","name":"GPT-5.2 Quick"},
  {"id":"gpt-5.2-quick","name":"GPT-5.2 Quick"},
  {"id":"gpt-5.2-think-deeper","name":"GPT-5.2 Think Deeper"}
]}}}
EOF
  cat > "$PIHOME/.pi/agent/settings.json" <<EOF
{"defaultModel":"$MODEL","defaultProvider":"m365","enableInstallTelemetry":false,"compaction":{"enabled":true}}
EOF
fi

# Warn (don't fail) if the proxy isn't reachable — pi can still start.
if ! curl -s --max-time 3 "http://localhost:${PORT}/health" >/dev/null 2>&1; then
  echo "[pi-local] ⚠ no proxy answering on :${PORT} — start it with 'pnpm run proxy' (or set PORT=...)"
fi

echo "[pi-local] proxy=$BASE  model=$MODEL  home=$PIHOME"
exec env HOME="$PIHOME" PI_OFFLINE=1 pi --provider m365 --model "$MODEL" "$@"
if [[ -n "$MANAGED_DEFAULT_PROFILE" ]]; then
  exec env HOME="$PIHOME" PI_CODING_AGENT_DIR="$PIHOME/.pi/agent" PI_OFFLINE=1 M365_PROXY_KEY="$M365_PI_PROXY_KEY" pi --provider m365 --model "$MODEL" "$@"
fi
exec env HOME="$PIHOME" PI_CODING_AGENT_DIR="$PIHOME/.pi/agent" PI_OFFLINE=1 pi --provider m365 --model "$MODEL" "$@"
