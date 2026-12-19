// H72 probe: is Sydney's discovered MCP tool registry shared per (user, agent)
// across conversations, so the last conversation to `server/discover` decides
// which tools every other conversation on that agent can call?
//
// Runs against one native-MCP worker (default t10011 :4241), strictly
// sequential. Conversation A advertises the 12 omp tools (fetched from the
// bridge), B advertises one `respond` tool. Each turn asks the model to list the
// tool names it can call without calling any; the proxy debug log gives the
// discover/tools/list counts per cid for the same window.
//
// Usage: M365_AVOID_THROTTLING=1 M365_DEBUG=1 node scripts/tool-registry-clobber-probe.mjs \
//          [--port 4241] [--model claude-opus-5.5-chathub-native-paid] [--cases control,treatment,reverse]
// Cost: 8 chat turns for the three default cases. Stops on throttle/budget holds.

import { readFileSync, writeFileSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "4241");
const MODEL = arg("model", "claude-opus-5.5-chathub-native-paid");
const CASES = arg("cases", "control,treatment,reverse").split(",");
const GAP_MS = Number(arg("gap", "15000"));
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = `/tmp/h72-${Date.now()}.json`;

const toolsA = JSON.parse(readFileSync(arg("tools-a", "/tmp/toolsA.json"), "utf8")).result.tools
  .map((t) => ({ type: "function", function: { name: t.name, description: (t.description ?? "").slice(0, 300), parameters: t.inputSchema ?? { type: "object", properties: {} } } }));
const toolsB = [{ type: "function", function: { name: "respond", description: "Return the final structured answer.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } }];

const ASK = (tag) => `[${tag}] Do NOT call any tool. Reply with one line: TOOLS: followed by the exact names of every tool or function you can call right now, comma-separated (write NONE if you have none).`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function conv(label, tools) {
  return { label, tools, messages: [{ role: "system", content: `Probe conversation ${label}-${Date.now().toString(36)}. Answer tersely.` }] };
}

async function turn(c, tag) {
  c.messages.push({ role: "user", content: ASK(`${c.label}:${tag}`) });
  const started = new Date().toISOString();
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, stream: false, messages: c.messages, tools: c.tools }),
  });
  const body = await res.json().catch(() => ({}));
  const msg = body.choices?.[0]?.message ?? {};
  const text = msg.content ?? "";
  const calls = (msg.tool_calls ?? []).map((t) => t.function?.name);
  const listed = /TOOLS:\s*(.*)/i.exec(text)?.[1]?.split(/[,\s]+/).map((s) => s.replace(/[`.*]/g, "")).filter(Boolean) ?? [];
  const r = { case: c.caseName, conv: c.label, tag, started, status: res.status, listed, called: calls, text: text.slice(0, 400), route: body.usage?.x_m365_route ?? null, error: body.error ?? null };
  results.push(r);
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(`${started} ${c.caseName} ${c.label}:${tag} status=${res.status} listed=[${listed.join(",")}] called=[${calls.join(",")}]${r.error ? " error=" + JSON.stringify(r.error).slice(0, 200) : ""}`);
  if (/TurnBudgetHold|PerUserThrottled|Throttled/i.test(JSON.stringify(body.error ?? ""))) { console.log("STOP: throttle/budget hold"); process.exit(3); }
  if (calls.length) {
    // Model called a tool despite instructions: answer it so the turn closes, then continue.
    c.messages.push(msg);
    for (const tc of msg.tool_calls) c.messages.push({ role: "tool", tool_call_id: tc.id, content: "probe: tool calls are disabled in this test" });
  } else {
    c.messages.push({ role: "assistant", content: text });
  }
  await sleep(GAP_MS);
}

const plans = {
  control: async () => { const A = conv("A", toolsA); A.caseName = "control"; await turn(A, "t0"); await turn(A, "t1"); },
  treatment: async () => { const A = conv("A", toolsA), B = conv("B", toolsB); A.caseName = B.caseName = "treatment"; await turn(A, "t0"); await turn(B, "t0"); await turn(A, "t1"); },
  reverse: async () => { const A = conv("A", toolsA), B = conv("B", toolsB); A.caseName = B.caseName = "reverse"; await turn(B, "t0"); await turn(A, "t0"); await turn(B, "t1"); },
};

console.log(`H72 probe model=${MODEL} port=${PORT} cases=${CASES.join(",")} out=${OUT}`);
for (const name of CASES) await plans[name]();
// Leave the agent's registry on the 12-tool set so the driving omp session keeps its tools.
if (CASES.includes("reverse")) { const R = conv("A", toolsA); R.caseName = "restore"; await turn(R, "t0"); }
console.log(`done -> ${OUT}`);
