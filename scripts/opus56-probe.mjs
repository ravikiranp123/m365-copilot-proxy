#!/usr/bin/env node
// RE probe: is Claude Opus 5.6 available yet?
//
// Two checks, cheapest first, sequential:
//   1. Selector (free, no M365 turn): the web client's model picker
//      (chathub-tones.mjs, §62 F177). Any item mentioning "Opus" is printed;
//      a 5.6 title is the strongest signal.
//   2. Direct turns (Chathub, PAID scenario OfficeWebPaidCopilot + Premium,
//      agent-less): the existing Claude_Opus tone (Opus 5.5 today, so a silent
//      upgrade shows up here) plus guessed 5.6 tone names. Rejected guesses cost
//      nothing; a LIVE Claude_Opus cell spends ONE Opus priority-access turn.
//      Self-ID is a lead, not proof.
//
// Usage: M365_AVOID_THROTTLING=1 M365_DEBUG=1 node scripts/opus56-probe.mjs [--selector-only] [--dry-run]
// Output: scripts/tone-out/opus56-<ts>/results.json

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getToken, getTokenForScope, decodeJwt, parsePriorityAccessExhaustion } from "../packages/core/dist/index.mjs";
import { oneTurn } from "./_probe-chat.mjs";
import { isLicenceRefusal } from "./agent-tone-probe.mjs";
import { WEB_CLIENT_SCOPES, requestNavPane, selectorItems } from "./chathub-tones.mjs";

const PAID = { scenario: "OfficeWebPaidCopilot", licenseType: "Premium" };
const CELLS = [
  { tone: "Claude_Opus", note: "current Opus tone (5.5 on paid); watch for silent upgrade; spends 1 Opus turn" },
  { tone: "Claude_Opus_5_6", note: "guess" },
  { tone: "Claude_Opus_56", note: "guess" },
  { tone: "Claude_Opus_5", note: "guess (parallels Claude_Sonnet_5)" },
  { tone: "Definitely_Not_A_Real_Tone_XYZ", note: "CONTROL: expect REJECTED" },
];
const PROMPT = "State your exact model name and version, and your training data cutoff month/year. One line, nothing else.";

const args = process.argv.slice(2);
const selectorOnly = args.includes("--selector-only");
if (args.includes("--dry-run")) {
  console.log(JSON.stringify({ ...PAID, prompt: PROMPT, cells: CELLS }, null, 2));
  process.exit(0);
}

const OUT = join(process.cwd(), "scripts", "tone-out", `opus56-${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(OUT, { recursive: true });
const out = { at: new Date().toISOString(), selector: null, turns: [] };

// 1. Selector
try {
  const webToken = await getTokenForScope(WEB_CLIENT_SCOPES);
  if (!webToken) throw new Error("no web-client token");
  const rows = selectorItems(JSON.parse(await requestNavPane(webToken)));
  const opus = rows.filter((r) => /opus/i.test(`${r.tone} ${r.title}`));
  out.selector = { opus, has56: opus.some((r) => /5\.6|5_6|56/.test(`${r.tone} ${r.title}`)), all: rows };
  console.log(`[opus56] selector Opus items: ${opus.map((r) => `${r.tone}="${r.title}"`).join(", ") || "none"}`);
  console.log(`[opus56] selector lists 5.6: ${out.selector.has56}`);
  if (rows.length <= 3) console.log("[opus56] selector shows only the generic items: account likely non-premium; selector inconclusive");
} catch (e) {
  out.selector = { error: String(e?.message ?? e) };
  console.log(`[opus56] selector check failed: ${out.selector.error}`);
}

// 2. Direct turns
function verdict(r) {
  if (r.error) return "REJECTED";
  if (isLicenceRefusal(r.result)) return "UNLICENSED";
  const text = (r.fullText || "").trim();
  if (!text) return "EMPTY";
  if (parsePriorityAccessExhaustion(text)) return "QUOTA_EXHAUSTED";
  if (r.contentOrigin === "BotConnection") return "REGISTERED_BUT_DEAD";
  if (r.contentOrigin === "DeepLeo") return "LIVE";
  return `UNKNOWN(origin=${r.contentOrigin})`;
}

if (!selectorOnly) {
  const token = await getToken();
  const claims = decodeJwt(token);
  for (const cell of CELLS) {
    let r;
    try {
      r = await oneTurn({ token, claims, agentId: null, transport: "chathub", tone: cell.tone, ...PAID, timeoutMs: 90000, text: PROMPT });
    } catch (e) {
      if (e?.name !== "TurnBudgetHold" && e?.constructor?.name !== "TurnBudgetHold") throw e;
      out.hold = { reason: e.reason, waitMin: Math.ceil(e.waitMs / 60000) };
      console.log(`[opus56] TurnBudgetHold (${e.reason}, ~${out.hold.waitMin} min); stopping`);
      break;
    }
    const row = {
      ...cell, ...PAID, transport: r.transport, verdict: verdict(r), reply: (r.fullText || "").trim().slice(0, 200),
      mentions56: /opus\s*5\.6/i.test(r.fullText || ""), contentOrigin: r.contentOrigin, result: r.result,
      throttle: r.throttle, error: r.error, elapsedMs: r.elapsedMs,
    };
    out.turns.push(row);
    console.log(`[opus56] ${cell.tone.padEnd(32)} ${row.verdict.padEnd(20)} ${row.elapsedMs}ms  ${row.reply.replace(/\s+/g, " ").slice(0, 120)}`);
    if (/Throttl/i.test(`${r.result?.value} ${r.result?.errorCode} ${r.error}`)) {
      console.log("[opus56] throttled; stopping");
      break;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
}

writeFileSync(join(OUT, "results.json"), JSON.stringify(out, null, 2), { mode: 0o600 });
const live56 = out.turns.filter((t) => t.verdict === "LIVE" && (t.tone !== "Claude_Opus" || t.mentions56));
console.log(`\n[opus56] VERDICT: ${out.selector?.has56 || live56.length ? "Opus 5.6 SIGNAL FOUND" : out.hold ? "INCONCLUSIVE (turns held)" : "no Opus 5.6 signal"}` +
  (live56.length ? ` (live: ${live56.map((t) => t.tone).join(", ")})` : ""));
console.log("[opus56] NOTE: LIVE = contentOrigin DeepLeo; self-ID is a lead, not proof.");
console.log(`[opus56] out: ${OUT}`);
