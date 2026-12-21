// The offline parts of the harness installer: agent-id validation and writing
// M365_NATIVE_MCP_AGENT_ID to an env file (the upload and prompt are interactive
// and live-only). 7b tool-permissions and the priming turn are out of scope for
// this dispatch.
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidAgentId, uploadSteps, writeAgentIdToEnvFile } from "./harness-install.mjs";

describe("isValidAgentId", () => {
  it("accepts the registry shape T_<guid>.copilotHarnessAgent", () => {
    expect(isValidAgentId("T_07fe4f66-be92-eb58-39fe-2068c4662939.copilotHarnessAgent")).toBe(true);
  });
  it("rejects a bare guid, a wrong agent id, or a missing T_ prefix", () => {
    expect(isValidAgentId("07fe4f66-be92-eb58-39fe-2068c4662939.copilotHarnessAgent")).toBe(false);
    expect(isValidAgentId("T_07fe4f66-be92-eb58-39fe-2068c4662939.someOtherAgent")).toBe(false);
    expect(isValidAgentId("T_not-a-guid.copilotHarnessAgent")).toBe(false);
    expect(isValidAgentId("")).toBe(false);
    expect(isValidAgentId("   ")).toBe(false);
  });
  it("trims surrounding whitespace before checking", () => {
    expect(isValidAgentId("  T_07fe4f66-be92-eb58-39fe-2068c4662939.copilotHarnessAgent  ")).toBe(true);
  });
});

describe("writeAgentIdToEnvFile", () => {
  it("adds the line to a new file", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-env-"));
    const file = join(dir, "dev.env");
    writeAgentIdToEnvFile(file, "T_guid.copilotHarnessAgent");
    expect(readFileSync(file, "utf8")).toContain("M365_NATIVE_MCP_AGENT_ID=T_guid.copilotHarnessAgent");
  });
  it("replaces an existing line, keeping the other lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-env-"));
    const file = join(dir, "dev.env");
    writeFileSync(file, "M365_PROXY_KEY=abc\nM365_NATIVE_MCP_AGENT_ID=old\nM365_TRANSPORT=streamhub\n");
    writeAgentIdToEnvFile(file, "T_new.copilotHarnessAgent");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("M365_NATIVE_MCP_AGENT_ID=T_new.copilotHarnessAgent");
    expect(text).not.toContain("=old");
    expect(text).toContain("M365_PROXY_KEY=abc");
    expect(text).toContain("M365_TRANSPORT=streamhub");
    // Exactly one agent-id line.
    expect(text.match(/M365_NATIVE_MCP_AGENT_ID=/g)).toHaveLength(1);
  });
});

describe("uploadSteps", () => {
  it("names the admin-center path and the just-me deploy", () => {
    const steps = uploadSteps("scripts/da-app/out/copilot-harness-dev.zip").join("\n");
    expect(steps).toMatch(/admin center/i);
    expect(steps).toMatch(/Registry/);
    expect(steps).toMatch(/copilot-harness-dev\.zip/);
    expect(steps).toMatch(/Just me/i);
  });
});
