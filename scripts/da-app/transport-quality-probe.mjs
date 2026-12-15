// Transport quality comparison: paired Chathub vs StreamHub turns on the same
// deterministic coding/reasoning questions, same tone, same account, sequential.
// Agent-less — no Copilot Studio agent attached.
//
// Outputs per question: response text, elapsed ms, result, reasoning (CoT), transport.
// Does NOT run live by itself — the parent coordinates quota.
//
// Usage:
//   M365_AVOID_THROTTLING=1 M365_DEBUG=1 \
//     node scripts/da-app/transport-quality-probe.mjs [tone] [--scenario S]
//
// Default tone: Gpt_5_5_Chat (agent-less, included scenario).
// Override scenario: M365_SCENARIO=OfficeWebIncludedCopilot (non-premium safe).

import { getToken, decodeJwt } from "../../packages/core/dist/index.mjs";
import { oneTurn } from "../_probe-chat.mjs";

// ── Deterministic coding / reasoning questions ──────────────────────────
// Each has an objectively verifiable answer so quality can be scored without
// subjective judgment.
const QUESTIONS = [
  {
    id: "fizzbuzz",
    category: "coding",
    text: "Write a JavaScript function `fizzBuzz(n)` that returns an array of strings from 1 to n where multiples of 3 are \"Fizz\", multiples of 5 are \"Buzz\", multiples of both are \"FizzBuzz\", and all others are the number as a string. Show only the function, no explanation.",
    verify: (text) => {
      // Must contain a function and the three keywords
      const hasFn = /function\s+fizzBuzz|const\s+fizzBuzz|fizzBuzz\s*=/.test(text);
      const hasFizz = /[\"']Fizz[\"']/.test(text);
      const hasBuzz = /[\"']Buzz[\"']/.test(text);
      const hasFizzBuzz = /[\"']FizzBuzz[\"']/.test(text);
      return hasFn && hasFizz && hasBuzz && hasFizzBuzz;
    },
  },
  {
    id: "prime-check",
    category: "reasoning",
    text: "Is 997 a prime number? Answer with exactly one word: Yes or No.",
    verify: (text) => {
      const cleaned = text.trim().toLowerCase();
      // 997 IS prime
      return /\byes\b/.test(cleaned) && !/\bno\b/.test(cleaned);
    },
  },
  {
    id: "binary-search",
    category: "coding",
    text: "Write a Python function `binary_search(arr, target)` that returns the index of target in sorted list arr, or -1 if not found. Use iterative approach. Show only the function, no explanation.",
    verify: (text) => {
      const hasDef = /def\s+binary_search/.test(text);
      const hasWhile = /while\b/.test(text);
      const hasReturn = /return\s+(-1|mid|lo|hi|left|right)/.test(text);
      return hasDef && hasWhile && hasReturn;
    },
  },
];

// ── CLI parsing ─────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flagIdx = args.indexOf("--scenario");
const scenarioOverride = flagIdx >= 0 ? args[flagIdx + 1] : undefined;
const positional = args.filter((_, i) => i !== flagIdx && i !== flagIdx + 1);
const TONE = positional[0] || process.env.TONE || "Gpt_5_5_Chat";

// Non-premium safe default; env / flag wins.
const SCENARIO = scenarioOverride
  || process.env.M365_SCENARIO
  || "OfficeWebIncludedCopilot";
const LICENSE = process.env.M365_LICENSE_TYPE || "Starter";

console.log(`[transport-quality] tone=${TONE} scenario=${SCENARIO} license=${LICENSE}`);
console.log(`[transport-quality] questions=${QUESTIONS.length} transports=chathub,streamhub`);
console.log(`[transport-quality] total turns: ${QUESTIONS.length * 2} (sequential, throttle-guarded)\n`);

// ── Token ────────────────────────────────────────────────────────────────
const token = await getToken();
const claims = decodeJwt(token);
console.log(`[transport-quality] upn=${claims.upn || claims.unique_name}\n`);

// ── Run paired turns ────────────────────────────────────────────────────
const results = [];

for (const q of QUESTIONS) {
  for (const transport of ["chathub", "streamhub"]) {
    const label = `${q.id}/${transport}`;
    console.log(`── ${label} ──`);

    const t0 = Date.now();
    let r;
    try {
      r = await oneTurn({
        token,
        claims,
        tone: TONE,
        text: q.text,
        transport,
        scenario: SCENARIO,
        licenseType: LICENSE,
        timeoutMs: 90_000,
        // No agent, no plugins
        agentId: undefined,
        plugins: [],
      });
    } catch (err) {
      console.log(`  ERROR: ${err.message}`);
      results.push({
        questionId: q.id,
        category: q.category,
        transport,
        tone: TONE,
        elapsedMs: Date.now() - t0,
        error: err.message,
        response: "",
        result: null,
        reasoning: "",
        verified: false,
        disengaged: false,
      });
      continue;
    }

    const elapsedMs = r.elapsedMs ?? (Date.now() - t0);
    const response = r.fullText || "";
    const reasoning = r.reasoning ?? "";
    const verified = q.verify(response);

    const row = {
      questionId: q.id,
      category: q.category,
      transport: r.transport,
      tone: TONE,
      elapsedMs,
      error: r.error ?? null,
      response: response.slice(0, 1200),
      result: r.result ?? null,
      reasoning: reasoning.slice(0, 600),
      verified,
      disengaged: r.disengaged,
      contentOrigin: r.contentOrigin ?? null,
      scores: r.scores ?? null,
      messageTypes: [...(r.messageTypes || [])],
      frameCount: r.frameCount ?? null,
    };
    results.push(row);

    console.log(`  transport=${row.transport} elapsed=${elapsedMs}ms result=${JSON.stringify(row.result?.value ?? row.result)}`);
    console.log(`  verified=${verified} disengaged=${row.disengaged} contentOrigin=${row.contentOrigin}`);
    console.log(`  response (${response.length} chars): ${JSON.stringify(response.slice(0, 200))}`);
    if (reasoning) console.log(`  reasoning (${reasoning.length} chars): ${JSON.stringify(reasoning.slice(0, 160))}`);
    if (row.error) console.log(`  error: ${row.error}`);
    console.log();
  }
}

// ── Summary table ───────────────────────────────────────────────────────
console.log("\n════════ SUMMARY ════════");
console.log(
  "question".padEnd(16) +
  "transport".padEnd(12) +
  "ms".padStart(7) +
  "  verified" +
  "  result" +
  "  disengaged"
);
console.log("─".repeat(70));

for (const row of results) {
  const resultVal = row.result?.value ?? row.error ?? "—";
  console.log(
    row.questionId.padEnd(16) +
    row.transport.padEnd(12) +
    String(row.elapsedMs).padStart(7) +
    `  ${row.verified ? "✓" : "✗"}`.padEnd(10) +
    `  ${resultVal}`.padEnd(18) +
    `  ${row.disengaged}`
  );
}

// Transport-level aggregates
for (const t of ["chathub", "streamhub"]) {
  const rows = results.filter((r) => r.transport === t);
  if (!rows.length) continue;
  const avgMs = Math.round(rows.reduce((s, r) => s + r.elapsedMs, 0) / rows.length);
  const verified = rows.filter((r) => r.verified).length;
  const errors = rows.filter((r) => r.error).length;
  const disengaged = rows.filter((r) => r.disengaged).length;
  console.log(
    `\n[${t}] avg=${avgMs}ms verified=${verified}/${rows.length} errors=${errors} disengaged=${disengaged}`
  );
}

// ── Dump full JSON ──────────────────────────────────────────────────────
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outDir = join("scripts", "da-app", "transport-quality-out");
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outFile = join(outDir, `${stamp}_${TONE}.json`);
writeFileSync(outFile, JSON.stringify({ tone: TONE, scenario: SCENARIO, license: LICENSE, results }, null, 2));
console.log(`\nFull results → ${outFile}`);
