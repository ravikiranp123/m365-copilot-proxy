// Does a StreamHub `Claude_Auto` turn spend Opus's priority-access budget? (E-METER, hypotheses §62)
//
// StreamHub turns carry no `metering` map, so the allowances are read with a Chathub paid-scenario
// `Magic` turn (scripts/metering.mjs), which spends none (§65 F184). Sequence, `--gap` seconds apart:
//
//   read, then per rep: Claude_Auto over StreamHub (paid scenario, agent-less, self-ID prompt), read;
//   with --control: Claude_Opus over StreamHub (paid scenario, the same self-ID prompt), read.
//
// The control shows the reads see StreamHub spend: it must lower `ClaudeOpusQueryDaily` by 1.
// Each line of the JSONL output is one turn; the summary prints each read's Opus keys and the delta
// against the read before.
//
// Usage (repository root, after `pnpm build`; M365_CONFIG_DIR picks the account, e.g. a profile dir):
//   M365_CONFIG_DIR=~/.config/opencode-m365/profiles/<name> \
//     node scripts/claude-auto-metering.mjs [--reps 3] [--control] [--gap 45] [--out file.jsonl]
//
// Cost: 1 + 2·reps (+2) turns; the control spends one Opus turn, and each Claude_Auto turn one more if
// M365 charges them.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { decodeJwt, getToken } from "../packages/core/dist/index.mjs";
import { oneTurn } from "./_probe-chat.mjs";
import { failureOf, readMetering } from "./metering.mjs";

const PAID = { scenario: "OfficeWebPaidCopilot", licenseType: "Premium" };
const KEYS = ["ClaudeOpusQueryDaily", "ClaudeOpusQuery75", "ClaudeOpus55QueryDailyWord", "ClaudeOpus55QueryWeeklyWord"];
const SELF_ID = "Reply with your model name and version, a semicolon, and your knowledge cutoff (YYYY-mm)";
const PONG = "Reply with exactly the single word: pong";

const { values: opt } = parseArgs({
  options: {
    reps: { type: "string", default: "3" },
    control: { type: "boolean", default: false },
    gap: { type: "string", default: "45" },
    out: { type: "string", default: `.probe-runtime/claude-auto-metering/${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl` },
  },
});
const reps = Number(opt.reps);
const gapMs = Number(opt.gap) * 1000;
mkdirSync(dirname(opt.out), { recursive: true });

const token = await getToken();
const claims = decodeJwt(token);
const account = claims.upn ?? claims.unique_name ?? claims.oid;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reads = [];
let first = true;

async function turn(step, o) {
  if (!first) await sleep(gapMs);
  first = false;
  const r = await oneTurn({ token, claims, agentId: null, ...PAID, ...o });
  const metering = readMetering(r.throttle?.metering);
  const row = {
    step, account, at: new Date().toISOString(), tone: o.tone, transport: r.transport, scenario: PAID.scenario,
    result: r.result?.value ?? null, failure: failureOf(r), text: (r.fullText ?? "").trim().slice(0, 300),
    elapsedMs: r.elapsedMs, serviceVersion: r.serviceVersion, billing: r.billing ?? null,
    opus: metering ? Object.fromEntries(KEYS.map((k) => [k, metering.get(k)])) : null,
  };
  appendFileSync(opt.out, JSON.stringify(row) + "\n");
  console.error(`${row.at} ${step} ${o.tone}/${r.transport}: ${row.result}${row.failure ? ` (${row.failure})` : ""} ${row.text.replace(/\s+/g, " ").slice(0, 80)}`);
  return row;
}

async function read(label) {
  const row = await turn(`read:${label}`, { transport: "chathub", tone: "Magic", text: PONG });
  if (!row.opus) throw new Error(`read ${label} carried no metering map`);
  reads.push({ label, ...row.opus });
}

await read("baseline");
for (let i = 1; i <= reps; i++) {
  await turn(`auto${i}`, { transport: "streamhub", tone: "Claude_Auto", text: SELF_ID });
  await read(`after auto${i}`);
}
if (opt.control) {
  await turn("control", { transport: "streamhub", tone: "Claude_Opus", text: SELF_ID });
  await read("after control");
}

console.log(`account ${account}; output ${opt.out}`);
console.log(["read", ...KEYS].join("\t"));
reads.forEach((r, i) => {
  const cell = (k) => (i === 0 || typeof r[k] !== "number" ? `${r[k]}` : `${r[k]} (${r[k] - reads[i - 1][k] >= 0 ? "+" : ""}${r[k] - reads[i - 1][k]})`);
  console.log([r.label, ...KEYS.map(cell)].join("\t"));
});
