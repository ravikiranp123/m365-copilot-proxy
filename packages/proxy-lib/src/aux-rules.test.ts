import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, utimesSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auxRulesFile,
  parseAuxRules,
  loadAuxRules,
  matchAuxRequest,
  resetAuxRulesCache,
  type AuxRuleSet,
} from "./aux-rules.js";
import type { Message } from "@m365-copilot/core";

const here = dirname(fileURLToPath(import.meta.url));

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const system = (content: string): Message => ({ role: "system", content });

/** Compile a single-entry rule set from one raw rule object. */
function setOf(label: string, ...rawRules: unknown[]): AuxRuleSet[] {
  const { sets } = parseAuxRules(JSON.stringify({ [label]: { rules: rawRules } }));
  return sets;
}

/** The matched entry label, or null. */
function labelOf(req: { messages: Message[]; tools?: unknown }, sets: AuxRuleSet[]): string | null {
  return matchAuxRequest(req, sets)?.label ?? null;
}

const dirs: string[] = [];
function tempFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aux-rules-"));
  dirs.push(dir);
  const path = join(dir, "aux-rules.json");
  writeFileSync(path, contents);
  return path;
}

afterEach(() => {
  resetAuxRulesCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.M365_AUX_RULES_FILE;
});

describe("auxRulesFile", () => {
  it("honours M365_AUX_RULES_FILE", () => {
    expect(auxRulesFile({ M365_AUX_RULES_FILE: "/x/rules.json" })).toBe("/x/rules.json");
  });
  it("defaults under the config dir", () => {
    expect(auxRulesFile({})).toMatch(/aux-rules\.json$/);
  });
});

describe("conditions", () => {
  it("contains", () => {
    const sets = setOf("a", { contains: "pred" });
    expect(labelOf({ messages: [user("a pred b")] }, sets)).toBe("a");
    expect(labelOf({ messages: [user("nope")] }, sets)).toBeNull();
  });

  it("notContains excludes", () => {
    const sets = setOf("a", { contains: "turn", notContains: "tools" });
    expect(labelOf({ messages: [user("ephemeral turn")] }, sets)).toBe("a");
    expect(labelOf({ messages: [user("ephemeral turn with tools")] }, sets)).toBeNull();
  });

  it("startsWith / endsWith (on trimmed text)", () => {
    const starts = setOf("a", { startsWith: "BEGIN" });
    expect(labelOf({ messages: [user("  BEGIN here")] }, starts)).toBe("a");
    const ends = setOf("b", { endsWith: "END" });
    expect(labelOf({ messages: [user("here END  ")] }, ends)).toBe("b");
    expect(labelOf({ messages: [user("END here")] }, ends)).toBeNull();
  });

  it("regex, with flags (g/y stripped)", () => {
    const sets = setOf("a", { regex: "^pred-\\d+$", flags: "gi" });
    expect(labelOf({ messages: [user("PRED-42")] }, sets)).toBe("a");
    expect(labelOf({ messages: [user("pred-x")] }, sets)).toBeNull();
  });

  it("AND applies within ONE message", () => {
    const sets = setOf("a", { contains: "foo", notContains: "bar" });
    // Two different messages each satisfy one half — must NOT match.
    expect(labelOf({ messages: [user("foo bar"), user("has bar")] }, sets)).toBeNull();
    // One message satisfies both.
    expect(labelOf({ messages: [user("foo bar"), user("just foo")] }, sets)).toBe("a");
  });
});

describe("in scopes", () => {
  it("last-user is the trailing user run, each checked separately", () => {
    const sets = setOf("a", { in: "last-user", contains: "mark" });
    const msgs = [user("mark"), assistant("ok"), user("x"), user("mark")];
    expect(labelOf({ messages: msgs }, sets)).toBe("a");
    // Marker only in earlier history, not the trailing user run.
    const earlier = [user("mark"), assistant("ok"), user("real")];
    expect(labelOf({ messages: earlier }, sets)).toBeNull();
  });

  it("system checks system messages only", () => {
    const sets = setOf("a", { in: "system", contains: "<composer-prediction>" });
    expect(labelOf({ messages: [system("<composer-prediction>"), user("hi")] }, sets)).toBe("a");
    expect(labelOf({ messages: [user("<composer-prediction>")] }, sets)).toBeNull();
  });

  it("last is the final message of any role", () => {
    const sets = setOf("a", { in: "last", contains: "done" });
    expect(labelOf({ messages: [user("x"), assistant("done")] }, sets)).toBe("a");
    expect(labelOf({ messages: [assistant("done"), user("x")] }, sets)).toBeNull();
  });
});

describe("tools filter", () => {
  const sets = setOf("a", { contains: "m", tools: false });
  it("matches when tools absent/empty", () => {
    expect(labelOf({ messages: [user("m")] }, sets)).toBe("a");
    expect(labelOf({ messages: [user("m")], tools: [] }, sets)).toBe("a");
  });
  it("excludes when tools present", () => {
    expect(labelOf({ messages: [user("m")], tools: [{ function: { name: "x" } }] }, sets)).toBeNull();
  });
  it("tools:true requires a non-empty tools array", () => {
    const needsTools = setOf("b", { contains: "m", tools: true });
    expect(labelOf({ messages: [user("m")], tools: [{ function: { name: "x" } }] }, needsTools)).toBe("b");
    expect(labelOf({ messages: [user("m")] }, needsTools)).toBeNull();
  });
});

describe("match result", () => {
  it("returns the first matching rule's label, name and fullContext", () => {
    const { sets } = parseAuxRules(
      JSON.stringify({
        first: { rules: [{ name: "r1", contains: "x" }] },
        second: { rules: [{ name: "r2", contains: "x" }] },
      }),
    );
    expect(matchAuxRequest({ messages: [user("x")] }, sets)).toEqual({ label: "first", rule: "first/r1", fullContext: false });
  });

  it("falls back to the index when a rule has no name", () => {
    const sets = setOf("a", { contains: "ignore" }, { contains: "x" });
    expect(matchAuxRequest({ messages: [user("x")] }, sets)?.rule).toBe("a/1");
  });
});

describe("fullContext", () => {
  it("defaults to false", () => {
    const sets = setOf("a", { contains: "x" });
    expect(matchAuxRequest({ messages: [user("x")] }, sets)?.fullContext).toBe(false);
  });

  it("a rule can opt in", () => {
    const sets = setOf("a", { contains: "x", fullContext: true });
    expect(matchAuxRequest({ messages: [user("x")] }, sets)?.fullContext).toBe(true);
  });

  it("entry-level fullContext is the default; a rule's own value wins", () => {
    const { sets } = parseAuxRules(
      JSON.stringify({
        a: {
          fullContext: true,
          rules: [
            { name: "inherits", contains: "one" },
            { name: "overrides", contains: "two", fullContext: false },
          ],
        },
      }),
    );
    expect(matchAuxRequest({ messages: [user("one")] }, sets)?.fullContext).toBe(true);
    expect(matchAuxRequest({ messages: [user("two")] }, sets)?.fullContext).toBe(false);
  });
});

describe("enabled / note", () => {
  it("a disabled rule never matches, the others stay", () => {
    const sets = setOf("a", { contains: "off", enabled: false }, { contains: "on" });
    expect(sets[0].rules).toHaveLength(1);
    expect(labelOf({ messages: [user("off")] }, sets)).toBeNull();
    expect(labelOf({ messages: [user("on")] }, sets)).toBe("a");
  });

  it("note is accepted and ignored by the matcher", () => {
    const sets = setOf("a", { contains: "x", note: "documentation only" });
    expect(sets[0].rules).toHaveLength(1);
    expect(labelOf({ messages: [user("x")] }, sets)).toBe("a");
  });

  it("route:false keeps a match on the main thread and stops matching", () => {
    const sets = setOf("a", { name: "probe", contains: "<progress-check>", route: false }, { name: "all", contains: "side" });
    expect(matchAuxRequest({ messages: [user("side <progress-check>")] }, sets)).toBeNull();
    expect(matchAuxRequest({ messages: [user("side")] }, sets)).toMatchObject({ rule: "a/all" });
  });

  it("drops a non-boolean route", () => {
    const { sets, warnings } = parseAuxRules(JSON.stringify({ a: { rules: [{ contains: "x", route: "no" }] } }));
    expect(sets).toHaveLength(0);
    expect(warnings.join()).toContain('"route" must be a boolean');
  });

  it("an entry with only disabled rules is skipped without warning", () => {
    const { sets, warnings } = parseAuxRules(JSON.stringify({ a: { rules: [{ contains: "x", enabled: false }] } }));
    expect(sets).toHaveLength(0);
    expect(warnings).toHaveLength(0);
  });
});

describe("validation", () => {
  it("drops a rule with no text condition, keeps the others", () => {
    const { sets, warnings } = parseAuxRules(
      JSON.stringify({ a: { rules: [{ in: "last-user" }, { contains: "ok" }] } }),
    );
    expect(sets[0].rules).toHaveLength(1);
    expect(warnings.some((w) => w.includes("no text condition"))).toBe(true);
  });

  it("drops a rule with an unknown key", () => {
    const { sets, warnings } = parseAuxRules(
      JSON.stringify({ a: { rules: [{ contains: "ok", bogus: 1 }, { contains: "keep" }] } }),
    );
    expect(sets[0].rules).toHaveLength(1);
    expect(warnings.some((w) => w.includes("unknown key"))).toBe(true);
  });

  it("drops a rule with an invalid regex", () => {
    const { sets, warnings } = parseAuxRules(
      JSON.stringify({ a: { rules: [{ regex: "(" }, { contains: "keep" }] } }),
    );
    expect(sets[0].rules).toHaveLength(1);
    expect(warnings.some((w) => w.includes("invalid regex"))).toBe(true);
  });

  it("drops a non-string text value", () => {
    const { sets, warnings } = parseAuxRules(JSON.stringify({ a: { rules: [{ contains: 5 }] } }));
    expect(sets).toHaveLength(0);
    expect(warnings.some((w) => w.includes("must be a string"))).toBe(true);
  });

  it("drops a non-boolean fullContext", () => {
    const { sets, warnings } = parseAuxRules(JSON.stringify({ a: { rules: [{ contains: "x", fullContext: "yes" }] } }));
    expect(sets).toHaveLength(0);
    expect(warnings.some((w) => w.includes("fullContext"))).toBe(true);
  });

  it("skips an entry with enabled:false", () => {
    const { sets } = parseAuxRules(
      JSON.stringify({ off: { enabled: false, rules: [{ contains: "x" }] }, on: { rules: [{ contains: "y" }] } }),
    );
    expect(sets.map((s) => s.label)).toEqual(["on"]);
  });

  it("skips an entry with no valid rules", () => {
    const { sets } = parseAuxRules(JSON.stringify({ a: { rules: [{ in: "last-user" }] } }));
    expect(sets).toHaveLength(0);
  });
});

describe("loadAuxRules", () => {
  it("missing file ⇒ no rules (null match)", () => {
    const path = join(tmpdir(), "does-not-exist-aux.json");
    expect(loadAuxRules(path)).toEqual([]);
    expect(matchAuxRequest({ messages: [user("x")] }, loadAuxRules(path))).toBeNull();
  });

  it("reloads after the mtime changes", () => {
    const path = tempFile(JSON.stringify({ a: { rules: [{ contains: "one" }] } }));
    expect(loadAuxRules(path).map((s) => s.label)).toEqual(["a"]);
    writeFileSync(path, JSON.stringify({ b: { rules: [{ contains: "two" }] } }));
    // Bump mtime a second forward so the change is observed deterministically.
    const future = new Date(statSync(path).mtimeMs + 1000);
    utimesSync(path, future, future);
    expect(loadAuxRules(path).map((s) => s.label)).toEqual(["b"]);
  });

  it("invalid JSON keeps the last good set", () => {
    const path = tempFile(JSON.stringify({ a: { rules: [{ contains: "one" }] } }));
    expect(loadAuxRules(path).map((s) => s.label)).toEqual(["a"]);
    writeFileSync(path, "{ not json");
    const future = new Date(statSync(path).mtimeMs + 1000);
    utimesSync(path, future, future);
    expect(loadAuxRules(path).map((s) => s.label)).toEqual(["a"]);
  });

  it("loads the shipped example file", () => {
    const sets = loadAuxRules(join(here, "..", "..", "..", "docs", "aux-rules.example.json"));
    expect(sets.map((s) => s.label)).toContain("omp");
    // The composer-prediction rule matches; the disabled handoff rule does not.
    expect(matchAuxRequest({ messages: [user("<composer-prediction>\nx\n</composer-prediction>")] }, sets)).toMatchObject({ label: "omp" });
  });

  it("example omp rules follow omp's real side-turn shapes", () => {
    const sets = loadAuxRules(join(here, "..", "..", "..", "docs", "aux-rules.example.json"));
    const reminder = "<system-reminder>\nEphemeral side-channel turn; reuses current conversation context.\nTool catalog attached only to keep prompt cache warm; tools NOT available this turn.\n</system-reminder>";
    const readOnly = "<system-reminder>\nEphemeral side-channel turn; reuses current conversation context.\nOnly these tools run this turn, read-only: read, grep.\n</system-reminder>";
    const history = [system("You are omp."), user("fix it"), assistant("done")];
    const rule = (messages: Message[]) => matchAuxRequest({ messages }, sets);
    // Reminder as developer (→ system) before the side prompt.
    expect(rule([...history, system(reminder), user("<composer-prediction>\nPredict")])).toMatchObject({ rule: "omp/composer-prediction", fullContext: false });
    expect(rule([...history, system(reminder), user("<title-request>\nSession UI request")])).toMatchObject({ rule: "omp/title-fork", fullContext: false });
    expect(rule([...history, system(reminder), user("recap please")])).toMatchObject({ rule: "omp/side-turn-system", fullContext: true });
    // Reminder sent as a user turn (no developer role).
    expect(rule([...history, user(reminder), user("recap please")])).toMatchObject({ rule: "omp/side-turn-user", fullContext: true });
    // Kept on the main thread.
    expect(rule([...history, system(reminder), user("<progress-check>\nStatus request")])).toBeNull();
    expect(rule([...history, system(reminder), user("<critical>\nWrite a handoff document for another instance of yourself.")])).toBeNull();
    expect(rule([...history, system(readOnly), user("/btw what is x")])).toBeNull();
    expect(rule(history)).toBeNull();
    // Title / memory calls identified by their system prompt.
    expect(rule([system("You are a title function for a coding agent. The `<user>` message"), user("<user>hi</user>")])).toMatchObject({ rule: "omp/session-title" });
    expect(rule([system("You are a precise long-term memory extractor.\n\nExtract"), user("I use pnpm")])).toMatchObject({ rule: "omp/memory-extract" });
  });
});
