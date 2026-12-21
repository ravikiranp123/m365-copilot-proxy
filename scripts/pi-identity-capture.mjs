// pi session-identity capture: a loopback OpenAI-compatible stub + an isolated pi run.
//
// Starts an HTTP server that answers a fixed completion and records, per request, the
// identity headers pi sends (x-session-affinity, session_id, session-id, x-session-id,
// x-conversation-id, x-client-request-id), the body's prompt_cache_key / user, and the
// first user message. Then drives the real pi harness against it in an isolated HOME,
// with compat.sendSessionAffinityHeaders on, for these scenarios:
//   1. `pi -p "a"` twice            -> two different ids
//   2. `pi -c -p "b"`              -> same id as the continued session
//   3. a fork / new session        -> new id
//   4. a compaction (/compact)     -> whether the id stays
//
// Prints one JSON summary on stdout; records nothing itself in docs (the agent copies
// the findings into docs/hypotheses.md). No M365, no quota.
//
//   node scripts/pi-identity-capture.mjs
//   PI_IDENTITY_PORT=4310 node scripts/pi-identity-capture.mjs

import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PI_IDENTITY_PORT ?? 4310);
const MODEL = "capture-model";
const HEADER_NAMES = ["x-session-affinity", "session_id", "session-id", "x-session-id", "x-conversation-id", "x-client-request-id"];

/** Every request the stub saw, in order. */
const captured = [];

function firstUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const user = messages.find((m) => m?.role === "user");
  if (!user) return null;
  const c = user.content;
  if (typeof c === "string") return c.slice(0, 120);
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join(" ").slice(0, 120);
  return null;
}

function record(req, body) {
  const headers = {};
  for (const name of HEADER_NAMES) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  captured.push({
    headers,
    prompt_cache_key: body?.prompt_cache_key ?? null,
    user: body?.user ?? null,
    firstUser: firstUserText(body),
  });
}

function sseCompletion(res, text) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const base = { id: "cmpl-capture", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: MODEL };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function jsonCompletion(res, text) {
  const body = {
    id: "cmpl-capture", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (req.method === "GET" && url.pathname === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "capture" }] }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      record(req, body);
      // A fixed, benign reply with no tool call so pi ends the turn immediately.
      const text = "Captured.";
      if (body?.stream) sseCompletion(res, text);
      else jsonCompletion(res, text);
    });
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found" } }));
});

const BASE = `http://127.0.0.1:${PORT}/v1`;

function writePiHome(home) {
  const agentDir = join(home, ".pi", "agent");
  // mkdir -p via writeFileSync needs the dir; use fs.mkdirSync.
  return agentDir;
}

/** Run one pi invocation in an isolated HOME; resolve when it exits. */
function runPi(home, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn("pi", args, {
      env: { ...process.env, HOME: home, PI_OFFLINE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
    child.on("error", (err) => { clearTimeout(timer); resolve({ code: -1, out: `${out}\n[spawn error] ${err.message}` }); });
  });
}

/** The session-affinity ids seen in captured requests from `start` to the end, de-duped in order. */
function idsSince(start) {
  const seen = [];
  for (const r of captured.slice(start)) {
    const id = r.headers["x-session-affinity"] ?? r.headers["session_id"] ?? null;
    if (id && !seen.includes(id)) seen.push(id);
  }
  return seen;
}

async function main() {
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  const { mkdirSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "pi-identity-"));
  const agentDir = writePiHome(home);
  mkdirSync(agentDir, { recursive: true });
  const provider = { api: "openai-completions", apiKey: "not-needed", baseUrl: BASE, compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, supportsUsageInStreaming: false, sendSessionAffinityHeaders: true }, models: [{ id: MODEL, name: MODEL }] };
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { m365: provider } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultModel: MODEL, defaultProvider: "m365", enableInstallTelemetry: false }));

  const baseArgs = ["-p", "--provider", "m365", "--model", MODEL, "--no-context-files", "--no-extensions", "--no-skills", "--approve"];
  const results = {};

  // 1. Two separate `pi -p` runs -> two different ids.
  let mark = captured.length;
  await runPi(home, [...baseArgs, "first prompt, run A"]);
  await runPi(home, [...baseArgs, "second prompt, run B"]);
  results.twoSeparateRuns = idsSince(mark);

  // 2. `pi -c -p` continues the last session -> same id as run B.
  mark = captured.length;
  await runPi(home, ["-c", ...baseArgs, "continue the last session"]);
  results.continue = idsSince(mark);

  // 3. A fresh `pi -p` (a new session) -> a new id, distinct from the ones above.
  mark = captured.length;
  await runPi(home, [...baseArgs, "a brand new session"]);
  results.newSession = idsSince(mark);

  // 4. /compact: a TUI command, not reachable through `pi -p`. Attempt via stdin pipe
  //    to an interactive session; if pi exits without honouring it, record not-reached.
  mark = captured.length;
  const compact = await new Promise((resolve) => {
    const child = spawn("pi", ["--provider", "m365", "--model", MODEL, "--no-context-files", "--no-extensions", "--no-skills", "--approve"], {
      env: { ...process.env, HOME: home, PI_OFFLINE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve({ code: -2, out }); }, 20000);
    // one prompt, then /compact, then quit — if the TUI reads stdin lines.
    child.stdin.write("hello before compact\n");
    setTimeout(() => { try { child.stdin.write("/compact\n"); } catch {} }, 3000);
    setTimeout(() => { try { child.stdin.write("after compact\n"); } catch {} }, 5000);
    setTimeout(() => { try { child.stdin.write("/quit\n"); } catch {} }, 7000);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
    child.on("error", (err) => { clearTimeout(timer); resolve({ code: -1, out: `${err.message}` }); });
  });
  results.compact = { reachedRequests: captured.length - mark, ids: idsSince(mark), note: compact.code === -2 ? "interactive pi did not exit; /compact likely not reachable via piped stdin" : "see ids" };

  server.close();
  rmSync(home, { recursive: true, force: true });

  const summary = {
    model: MODEL,
    totalRequests: captured.length,
    scenarios: results,
    allIds: idsSince(0),
    requests: captured,
  };
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => { console.error(err); server.close(); process.exit(1); });
