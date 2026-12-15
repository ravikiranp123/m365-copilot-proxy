import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatCompletionRequest } from "./schemas.js";
import { ProseSupervisor, isAmbiguousToolCandidate, resolveSupervisorTarget } from "./prose-supervisor.js";

const tools = ChatCompletionRequest.parse({
  model: "gpt-5.5",
  messages: [{ role: "user", content: "Check it" }],
  tools: [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } } }],
}).tools;

describe("resolveSupervisorTarget", () => {
  let tempDir = "";
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  });

  it("uses M365 side-thread defaults when only M365_PROSE_SUPERVISOR_MODEL or nothing is set", () => {
    expect(resolveSupervisorTarget({ PORT: "4141" })).toEqual({
      baseUrl: "http://127.0.0.1:4141/v1",
      model: "gpt-6-think-deeper",
      external: false,
    });
    expect(resolveSupervisorTarget({ PORT: "4141", M365_PROSE_SUPERVISOR_MODEL: "gpt-5.5" })).toEqual({
      baseUrl: "http://127.0.0.1:4141/v1",
      model: "gpt-5.5",
      external: false,
    });
  });

  it("routes namespaced M365 models through the gateway port from a managed worker", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "m365-sup-profiles-"));
    const profilesFile = join(tempDir, "profiles.json");
    await writeFile(profilesFile, JSON.stringify({
      routing: { mode: "auto", port: 4141 },
      profiles: {
        ato: { port: 4142 },
        fritz: { port: 4143 },
      },
    }));
    expect(resolveSupervisorTarget({
      M365_ROLE: "worker",
      PORT: "4142",
      M365_PROFILES_FILE: profilesFile,
      M365_PROSE_SUPERVISOR_MODEL: "fritz/gpt-5.5",
    })).toEqual({
      baseUrl: "http://127.0.0.1:4141/v1",
      model: "fritz/gpt-5.5",
      external: false,
    });
  });

  it("resolves new-api group-namespaced models against matching credential files", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "m365-sup-creds-"));
    await writeFile(join(tempDir, "openai-standard-credential.json"), JSON.stringify({
      baseUrl: "http://127.0.0.1:8321/v1",
      key: "sk-test-openai-standard",
    }));
    await writeFile(join(tempDir, "default-credential.json"), JSON.stringify({
      baseUrl: "http://127.0.0.1:8321/v1",
      key: "sk-test-default",
    }));

    expect(resolveSupervisorTarget({
      M365_PROSE_SUPERVISOR_URL: "http://127.0.0.1:8321/v1/",
      M365_PROSE_SUPERVISOR_MODEL: "openai-standard/gpt-4o-mini-2024-07-18",
      M365_NEW_API_CREDENTIAL_DIR: tempDir,
    })).toEqual({
      baseUrl: "http://127.0.0.1:8321/v1",
      model: "gpt-4o-mini-2024-07-18",
      apiKey: "sk-test-openai-standard",
      external: true,
    });

    // OpenRouter-style org/model without an org-credential.json keeps its slash and uses default-credential.json.
    expect(resolveSupervisorTarget({
      M365_PROSE_SUPERVISOR_URL: "http://127.0.0.1:8321/v1",
      M365_PROSE_SUPERVISOR_MODEL: "google/gemma-4-26b-a4b-it:free",
      M365_NEW_API_CREDENTIAL_DIR: tempDir,
    })).toEqual({
      baseUrl: "http://127.0.0.1:8321/v1",
      model: "google/gemma-4-26b-a4b-it:free",
      apiKey: "sk-test-default",
      external: true,
    });
  });

  it("supports an explicit M365_PROSE_SUPERVISOR_AUTH_FILE", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "m365-sup-authfile-"));
    const credDir = join(tempDir, "creds");
    await mkdir(credDir);
    const credPath = join(credDir, "judge.json");
    await writeFile(credPath, JSON.stringify({
      baseUrl: "http://127.0.0.1:8321/v1/",
      key: "sk-explicit-file",
    }));

    expect(resolveSupervisorTarget({
      M365_PROSE_SUPERVISOR_AUTH_FILE: credPath,
      M365_PROSE_SUPERVISOR_MODEL: "gpt-4o-mini-2024-07-18",
    })).toEqual({
      baseUrl: "http://127.0.0.1:8321/v1",
      model: "gpt-4o-mini-2024-07-18",
      apiKey: "sk-explicit-file",
      external: true,
    });
  });
});

describe("isAmbiguousToolCandidate", () => {
  it("skips bare commands and short single-line action preambles", () => {
    expect(isAmbiguousToolCandidate("```bash\nls -la\n```", tools)).toBe(false);
    expect(isAmbiguousToolCandidate("I will inspect the files.\n```bash\nls -la\n```", tools)).toBe(false);
  });

  it("flags prose-wrapped, heading/list, example-cued, and long-intro candidates", () => {
    expect(isAmbiguousToolCandidate("## Usage\n```bash\nnpm test\n```", tools)).toBe(true);
    expect(isAmbiguousToolCandidate("1. Run the command:\n```bash\nnpm test\n```", tools)).toBe(true);
    expect(isAmbiguousToolCandidate("You can run this to verify:\n```bash\nnpm test\n```", tools)).toBe(true);
    expect(isAmbiguousToolCandidate("First run this diagnostic command to check state.\n```bash\ngit status\n```\nThen inspect the modified lines carefully.", tools)).toBe(true);
    expect(isAmbiguousToolCandidate(`${"explanatory prose ".repeat(10)}\n\`\`\`bash\nls -la\n\`\`\``, tools)).toBe(true);
  });
});

describe("ProseSupervisor external mode", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("runs statelessly against external URL with Bearer auth and ignores M365 degradation backoff", async () => {
    vi.stubEnv("M365_PROSE_SUPERVISOR_URL", "http://127.0.0.1:8321/v1");
    vi.stubEnv("M365_PROSE_SUPERVISOR_API_KEY", "sk-ext-test");
    vi.stubEnv("M365_PROSE_SUPERVISOR_MODEL", "gpt-4o-mini-2024-07-18");

    const seenBodies: Array<{ model: string; response_format?: unknown; messages: Array<{ role: string }> }> = [];
    const seenAuth: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get("authorization") ?? "");
      seenBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ prose_example: true, reason: "The candidate is an illustrative example." }) } }],
      });
    }));

    const supervisor = new ProseSupervisor({}, undefined, () => true);
    const body = ChatCompletionRequest.parse({ model: "gpt-5.5", messages: [{ role: "user", content: "How do I list files?" }], tools });
    const calls = [{ function: { name: "bash", arguments: '{"command":"ls -la"}' } }];

    const [v1, v2] = await Promise.all([
      supervisor.judgeToolCall(body, "You can run:\n```bash\nls -la\n```", calls),
      supervisor.judgeToolCall(body, "For example:\n```bash\nls -la\n```", calls),
    ]);

    expect(v1).toMatchObject({ prose_example: true });
    expect(v2).toMatchObject({ prose_example: true });
    expect(seenAuth).toEqual(["Bearer sk-ext-test", "Bearer sk-ext-test"]);
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]).toMatchObject({
      model: "gpt-4o-mini-2024-07-18",
      response_format: { type: "json_object" },
    });
    // Stateless: each external call carries only [system, user], not prior judgments.
    expect(seenBodies[0].messages).toHaveLength(2);
    expect(seenBodies[1].messages).toHaveLength(2);
  });
});
