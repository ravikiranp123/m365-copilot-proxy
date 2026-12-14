// packages/proxy/routes/mcp.post.ts
//
// MCP (Model Context Protocol) streamable-HTTP endpoint.
// Register this URL in Copilot Chat: Settings -> Sources -> Add MCP server
// URL: https://m365-copilot-proxy.cometobjects.com/mcp
//
// Implements: initialize, tools/list, tools/call
// Tools: bash, read_file, write_file, list_directory (same as native-action)
//
// Copilot Chat calls tools/list once on connect, then tools/call when the
// model decides to use a tool. No credits consumed — works in plain Copilot Chat.
import { defineEventHandler, readBody } from "h3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createLogger } from "@m365-copilot/core";

const log = createLogger("mcp");
const execFileAsync = promisify(execFile);

const TOOLS = [
  {
    name: "bash",
    description: "Run a shell command on the proxy host and return stdout+stderr. Use for all file operations, running code, checking system state.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run (bash -c)" },
      },
      required: ["command"],
    },
  },
  {
    name: "read_file",
    description: "Read the contents of a file on the proxy host.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative path to the file" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write content to a file on the proxy host, creating parent directories as needed.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative path to the file" },
        content: { type: "string", description: "Content to write" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_directory",
    description: "List files and directories at a given path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path to list" },
      },
      required: ["path"],
    },
  },
];

async function runBash(command: string): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync("bash", ["-c", command], {
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    });
    return (stdout + (stderr ? "\nSTDERR:\n" + stderr : "")).trim();
  } catch (e: any) {
    return (e.stdout ?? "") + "\nERROR: " + (e.message ?? String(e));
  }
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  switch (name) {
    case "bash": {
      const cmd = typeof args.command === "string" ? args.command : null;
      if (!cmd) return "ERROR: missing command argument";
      log.info("mcp bash:", cmd.slice(0, 120));
      return runBash(cmd);
    }
    case "read_file": {
      const path = typeof args.path === "string" ? args.path : null;
      if (!path) return "ERROR: missing path";
      return runBash("cat -- " + JSON.stringify(path));
    }
    case "write_file": {
      const path    = typeof args.path    === "string" ? args.path    : null;
      const content = typeof args.content === "string" ? args.content : null;
      if (!path || content === null) return "ERROR: missing path or content";
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, "utf-8");
        return "OK: wrote " + content.length + " chars to " + path;
      } catch (e: any) { return "ERROR: " + e.message; }
    }
    case "list_directory": {
      const path = typeof args.path === "string" ? args.path : ".";
      return runBash("ls -la -- " + JSON.stringify(path));
    }
    default:
      return "ERROR: unknown tool. Available: bash, read_file, write_file, list_directory";
  }
}

function jsonrpc(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

export default defineEventHandler(async (event) => {
  let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try { msg = await readBody(event); } catch { msg = {}; }

  const { id, method, params = {} } = msg;
  log.debug("mcp:", method);

  if (method === "initialize") {
    return jsonrpc(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "m365-copilot-proxy", version: "1.0.0" },
    });
  }

  if (method === "tools/list") {
    return jsonrpc(id, { tools: TOOLS });
  }

  if (method === "tools/call") {
    const name = typeof params.name === "string" ? params.name : "";
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    log.info("mcp tools/call:", name, JSON.stringify(args).slice(0, 100));
    const output = await callTool(name, args);
    return jsonrpc(id, {
      content: [{ type: "text", text: output }],
    });
  }

  // notifications/initialized and other one-way messages
  return jsonrpc(id, {});
});
