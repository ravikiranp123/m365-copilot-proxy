// packages/proxy/routes/native-action.post.ts
//
// M365's server-side orchestrator POSTs here when a registered Copilot Studio
// plugin action fires. The proxy executes the named tool and returns the result.
//
// Registration: set M365_NATIVE_ACTION_ENDPOINT=https://<host>/v1/native-action
// in the proxy env, then register the OpenAPI spec (docs/native-action-openapi.yaml)
// as a plugin action in your Copilot Studio declarative agent.
//
// Flow:
//   1. Proxy sends a turn over BizChat SignalR (unchanged).
//   2. M365 model decides to call a tool (natively, no fenced block needed).
//   3. M365 sends ConfirmationCard over SignalR → proxy auto-confirms (session.ts).
//   4. M365 orchestrator POSTs to this endpoint with {tool, arguments}.
//   5. This handler executes the tool, returns {result}.
//   6. M365 streams the result back to the proxy as normal assistant text.
//
// Security: M365 adds an Authorization header with a bearer token signed by
// M365's service principal. Set M365_NATIVE_ACTION_SECRET to validate it,
// or leave unset to trust any caller (dev only).
import { defineEventHandler, readBody, createError } from "h3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createLogger } from "@m365-copilot/core";

const log = createLogger("native-action");
const execFileAsync = promisify(execFile);

const ENABLED = !!process.env.M365_NATIVE_ACTION_ENDPOINT;
const SECRET  = process.env.M365_NATIVE_ACTION_SECRET ?? null;

/** Execute a bash command, return stdout+stderr capped at 32KB. */
async function runBash(command: string): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync("bash", ["-c", command], {
      timeout: 30_000,
      maxBuffer: 32 * 1024,
    });
    return (stdout + (stderr ? "\nSTDERR:\n" + stderr : "")).trim();
  } catch (e: any) {
    return (e.stdout ?? "") + "\nERROR: " + (e.message ?? String(e));
  }
}

/** Dispatch a tool call to its local implementation. */
async function executeTool(tool: string, args: Record<string, unknown>): Promise<string> {
  switch (tool) {
    case "bash":
    case "run_command":
    case "execute_shell_command": {
      const cmd = typeof args.command === "string" ? args.command
                : typeof args.cmd     === "string" ? args.cmd
                : typeof args.script  === "string" ? args.script
                : null;
      if (!cmd) return "ERROR: missing command argument";
      log.info("native-action bash:", cmd.slice(0, 120));
      return runBash(cmd);
    }
    case "read_file": {
      const path = typeof args.path === "string" ? args.path : null;
      if (!path) return "ERROR: missing path argument";
      return runBash("cat -- " + JSON.stringify(path));
    }
    case "write_file": {
      const path    = typeof args.path    === "string" ? args.path    : null;
      const content = typeof args.content === "string" ? args.content : null;
      if (!path || content === null) return "ERROR: missing path or content argument";
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, "utf-8");
        return "OK: written " + content.length + " chars to " + path;
      } catch (e: any) {
        return "ERROR: " + e.message;
      }
    }
    case "list_directory": {
      const path = typeof args.path === "string" ? args.path : ".";
      return runBash("ls -la -- " + JSON.stringify(path));
    }
    default:
      return "ERROR: unknown tool \"" + tool + "\". Available: bash, read_file, write_file, list_directory";
  }
}

export default defineEventHandler(async (event) => {
  if (!ENABLED) {
    throw createError({ statusCode: 404, message: "Native action endpoint not enabled (set M365_NATIVE_ACTION_ENDPOINT)" });
  }
  // Optional secret check
  if (SECRET) {
    const auth = event.headers.get("authorization") ?? "";
    if (!auth.includes(SECRET)) {
      throw createError({ statusCode: 401, message: "Unauthorized" });
    }
  }

  let body: { tool?: string; arguments?: Record<string, unknown> };
  try {
    body = await readBody(event);
  } catch {
    throw createError({ statusCode: 400, message: "Invalid JSON body" });
  }

  const { tool, arguments: args = {} } = body ?? {};
  if (!tool || typeof tool !== "string") {
    throw createError({ statusCode: 400, message: "Missing 'tool' field" });
  }

  log.info("native-action:", tool, JSON.stringify(args).slice(0, 200));
  const result = await executeTool(tool, args);
  log.debug("native-action result:", result.slice(0, 200));

  // M365 expects the response in the action's output schema: { result: string }
  return { result };
});
