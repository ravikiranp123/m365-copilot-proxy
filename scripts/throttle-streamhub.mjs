// Empirical F58 bucket measurement over StreamHub: fresh conversation per turn, sequential,
// no client-side budget gating, until M365 throttles; then measures recovery.
//
//   M365_SECRETS_FILE=… M365_CACHE_FILE=… node scripts/throttle-streamhub.mjs \
//     [--tone=Claude_Opus] [--scenario=OfficeWebIncludedCopilot] [--license=Starter] \
//     [--gapMs=0] [--max=400] [--stopAfter=3] [--recoverEveryMin=3] [--recoverMaxMin=120] [--log=<debug.log>]
//
// Output: .probe-runtime/throttle-streamhub/<ts>.jsonl (one line per turn) + summary on stdout.
// Each turn is also written as `[session] Chat turn` / `Turn result: Throttled` to --log so
// turn-budget.ts replays see the real events.
import { mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { getToken, decodeJwt } from "../packages/core/dist/index.mjs";
import { oneTurn } from "./_probe-chat.mjs";

const a = Object.fromEntries(process.argv.slice(2).map((s) => s.match(/^--([^=]+)(?:=(.*))?$/)).filter(Boolean).map((m) => [m[1], m[2] ?? "true"]));
const tone = a.tone ?? "Claude_Opus";
const scenario = a.scenario ?? "OfficeWebIncludedCopilot";
const licenseType = a.license ?? "Starter";
const gapMs = Number(a.gapMs ?? 0);
const max = Number(a.max ?? 400);
const stopAfter = Number(a.stopAfter ?? 3);
const recoverEveryMin = Number(a.recoverEveryMin ?? 3);
const recoverMaxMin = Number(a.recoverMaxMin ?? 120);
const logPath = a.log ?? null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = join(process.cwd(), ".probe-runtime", "throttle-streamhub");
mkdirSync(dir, { recursive: true });
const out = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
const logLine = (s) => { if (logPath) try { appendFileSync(logPath, `[${new Date().toISOString()}] [INFO] [throttle-probe] [session] ${s}\n`); } catch {} };

function classify(r, err) {
  const text = String(r?.fullText ?? "");
  if (r?.result?.value === "Throttled" || /PerUserThrottled|volume of requests/i.test(JSON.stringify(r?.result ?? {}) + text + String(err ?? ""))) return "throttled";
  if (r?.disengaged) return "disengaged";
  if (err || r?.error) return "error";
  if (!text.trim()) return "empty";
  return "ok";
}

async function turn(i, phase) {
  const token = await getToken();
  const claims = decodeJwt(token);
  const t0 = Date.now();
  logLine(`Chat turn (throttle-probe ${phase} #${i})`);
  let r = null, err = null;
  try {
    r = await oneTurn({ token, claims, text: "Reply with the single word: pong", agentId: null, transport: "streamhub",
      tone, scenario, licenseType, plugins: [], timeoutMs: 90000, avoidThrottling: false, budgetLogPath: null });
  } catch (e) { err = e?.message ?? String(e); }
  const kind = classify(r, err);
  if (kind === "throttled") logLine("Turn result: Throttled (PerUserThrottled) [throttle-probe]");
  const rec = { i, phase, t: new Date(t0).toISOString(), ms: Date.now() - t0, kind,
    result: r?.result ?? null, text: String(r?.fullText ?? "").slice(0, 80), err: (err ?? r?.error)?.toString().slice(0, 200) ?? null,
    throttle: r?.throttle ?? null, turnCount: r?.turnCount ?? null };
  appendFileSync(out, JSON.stringify(rec) + "\n");
  console.log(`${rec.t} ${phase} #${i} ${kind} ${rec.ms}ms ${rec.text || rec.err || JSON.stringify(rec.result)}`.slice(0, 220));
  return rec;
}

console.log(`[throttle-streamhub] tone=${tone} scenario=${scenario} license=${licenseType} gapMs=${gapMs} max=${max} -> ${out}`);
const start = Date.now();
let streak = 0, firstThrottle = null, okBefore = 0;
for (let i = 1; i <= max; i++) {
  const rec = await turn(i, "drain");
  if (rec.kind === "throttled") { streak++; firstThrottle ??= rec; } else { streak = 0; if (!firstThrottle && rec.kind === "ok") okBefore++; }
  if (i === 1 && rec.kind !== "ok") { console.log("first turn not ok; aborting (tone/scenario refused?)"); process.exit(2); }
  if (streak >= stopAfter) break;
  if (gapMs) await sleep(gapMs);
}
const drainMin = (Date.now() - start) / 60000;
console.log(`\n[summary] first throttle at turn #${firstThrottle?.i ?? "none"} (${firstThrottle?.t ?? "-"}), ok turns before it=${okBefore}, drain ${drainMin.toFixed(1)} min`);
if (!firstThrottle) process.exit(0);
const recStart = Date.now();
for (let k = 1; (Date.now() - recStart) / 60000 < recoverMaxMin; k++) {
  await sleep(recoverEveryMin * 60000);
  const rec = await turn(k, "recover");
  if (rec.kind === "ok") { console.log(`[summary] recovered after ${((Date.now() - Date.parse(firstThrottle.t)) / 60000).toFixed(1)} min from first throttle`); break; }
}
