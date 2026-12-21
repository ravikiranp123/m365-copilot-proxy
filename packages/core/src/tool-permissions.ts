// Step 7b: grant the Copilot Harness agent's tools "Always allow" in Microsoft
// 365 Copilot's Data controls, so a native-MCP turn runs without a per-call
// confirmation. Ported from the integration branch (proven live, F71.12–F71.14),
// with the multi-profile parts removed: single account, one agent, no
// PermissionQueue, no catalog fingerprints, no persisted catalog state.
import { browserProfileDir, withProfileBrowser } from "./profile-browser.js";
import { createLogger } from "./log.js";

const log = createLogger("tool-permissions");

/** A tool the agent exposes, as the client declared it. */
export interface PermissionTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** The grant scope the read-back proves: the wildcard `*` row, the group row,
 *  per-tool rows, or nothing granted. */
export type PermissionScope = "wildcard" | "group" | "tool" | "none";

export interface PermissionResult {
  agentName: string;
  user: string;
  /** Tool names read back as granted (every tool when a wildcard/group row is on). */
  verified: string[];
  /** Tool names still not granted. */
  pending: string[];
  scope: PermissionScope;
  /** Row summaries before the grant (for the report). */
  before: string[];
  /** Row summaries read back after the grant (the evidence). */
  after: string[];
  error?: string;
  attempts?: number;
}

export type PermissionRunner = (agentName: string, tools: PermissionTool[]) => Promise<PermissionResult>;

const GRANTED = "Always allow";

/**
 * Decide the grant scope from the saved rows' state. The wildcard `*` row is the
 * strongest evidence (one row covers every tool), then the group row, then the
 * set of per-tool rows. Pure, so it is unit-tested.
 */
export function decidePermissionScope(args: {
  wildcardGranted: boolean;
  groupGranted: boolean;
  verifiedTools: string[];
  allTools: string[];
}): PermissionScope {
  if (args.wildcardGranted) return "wildcard";
  if (args.groupGranted) return "group";
  if (args.allTools.length > 0 && args.verifiedTools.length === args.allTools.length) return "tool";
  return "none";
}

/**
 * Retry only propagation gaps — a just-granted row that hasn't saved yet — never
 * identity/login/UI failures or model turns. Ported from integration.
 */
export async function retryPendingPermissions(
  runner: PermissionRunner,
  agentName: string,
  tools: PermissionTool[],
  options = { attempts: 4, delayMs: 10_000 },
): Promise<PermissionResult> {
  if (!Number.isInteger(options.attempts) || options.attempts < 1 || !Number.isFinite(options.delayMs) || options.delayMs < 0) {
    throw new Error("Invalid permission retry limits");
  }
  for (let attempt = 1; ; attempt++) {
    const result = await runner(agentName, tools);
    // Retry a propagation gap: a just-granted row that hasn't saved yet (pending
    // tools) OR nothing granted at all with no hard error (`scope: "none"`, which
    // is also the only signal when the tool list is unknown — F14). An error is
    // terminal; so is the attempt cap.
    const propagationGap = result.pending.length > 0 || result.scope === "none";
    if (!propagationGap || result.error || attempt === options.attempts) {
      return { ...result, attempts: attempt };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, options.delayMs));
  }
}

/** Open Settings → Data controls → Tool Permissions → the agent. */
async function openPermissions(page: any, agentName: string): Promise<void> {
  await page.getByRole("button", { name: "Settings and more", exact: true }).first().click({ timeout: 20_000 });
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click({ timeout: 20_000 });
  await page.getByRole("tab", { name: "Data controls", exact: true }).click({ timeout: 20_000 });
  await page.getByRole("button", { name: "Tool Permissions, Manage tool permissions", exact: true }).click({ timeout: 20_000 });
  await page.getByRole("button", { name: agentName, exact: true }).click({ timeout: 20_000 });
}

/** The permission rows in the open dialog: each combobox's label and selected
 *  value, read from the `aria-label`/`value` attributes the Fluent dropdown sets. */
export interface DialogRow {
  label: string;
  value: string;
}

async function readDialogRows(page: any): Promise<DialogRow[]> {
  const dialog = page.getByRole("dialog").last();
  const handle = await dialog.elementHandle();
  if (!handle) return [];
  return handle.evaluate((root: Element) => {
    const out: { label: string; value: string }[] = [];
    for (const el of Array.from(root.querySelectorAll('[aria-label^="Permission for "]'))) {
      const label = (el.getAttribute("aria-label") || "").replace(/^Permission for /, "").trim();
      const value = (el.getAttribute("value") || el.textContent || "").replace(/\s+/g, " ").trim();
      out.push({ label, value });
    }
    return out;
  });
}

/** The wildcard `*` row's value, or "" when absent. The label is `* (<name>)`,
 *  named for the plugin, so it is matched by the `*` prefix, not a fixed suffix. */
export function wildcardRowValue(rows: DialogRow[]): string {
  return rows.find((r) => r.label.trim().startsWith("*"))?.value ?? "";
}

/** The group-row labels a RemoteMCPServer's "all tools" row uses — the plugin's
 *  namespace or its human group name. A grant on this one row covers every tool. */
const GROUP_ROW_LABELS: Record<string, true> = { "workspace tools": true, workspace: true };

/** The group row's value, or "" when absent. A group row is a non-`*` row whose
 *  label is the plugin's group name (GROUP_ROW_LABELS) — NOT merely any row that
 *  isn't a per-tool row, or an empty `perToolLabels` (tools unknown) would read a
 *  single granted per-tool row as a whole-group grant (F13). */
export function groupRowValue(rows: DialogRow[], _perToolLabels: string[] = []): string {
  return rows.find((r) => !r.label.trim().startsWith("*") && GROUP_ROW_LABELS[r.label.trim().toLowerCase()])?.value ?? "";
}

/** One reconcile pass: set every row to "Always allow", reopen, read it back. */
async function reconcileOnce(agentName: string, tools: PermissionTool[]): Promise<PermissionResult> {
  return withProfileBrowser(async (page, user) => {
    try {
      await openPermissions(page, agentName);
    } catch (err) {
      // A just-uploaded agent may not have propagated to Data controls yet, so
      // its button times out. Treat that as a propagation gap (pending, no
      // error) so retryPendingPermissions tries again, not a terminal failure.
      log.info(`Tool Permissions for "${agentName}" not reachable yet: ${err instanceof Error ? err.message : String(err)}`);
      return { agentName, user, verified: [], pending: tools.map((t) => t.name), scope: "none", before: [], after: [] };
    }

    const before = await summarizeDialog(page);
    if (process.env.M365_PERMISSION_DUMP) await dumpDialog(page, "permission-open.html");

    // Set every combobox not already granted to "Always allow".
    const dialog = page.getByRole("dialog").last();
    const selectors = dialog.getByRole("combobox");
    const count = await selectors.count();
    for (let i = 0; i < count; i++) {
      const selector = selectors.nth(i);
      if ((await selector.innerText()).trim() === GRANTED) continue;
      await selector.click({ timeout: 10_000 });
      await page.getByRole("option", { name: GRANTED, exact: true }).click({ timeout: 10_000 });
    }

    // Reopen the saved list — a successful click is not a grant; the read-back is.
    const back = dialog.getByRole("button", { name: "Back", exact: true });
    if (await back.count()) await back.click({ timeout: 10_000 });
    await page.getByRole("button", { name: agentName, exact: true }).click({ timeout: 20_000 });
    if (process.env.M365_PERMISSION_DUMP) await dumpDialog(page, "permission-readback.html");
    const rows = await readDialogRows(page);
    const after = rows.map((r) => `${r.label}: ${r.value || "(unknown)"}`);

    // Per-tool rows: a row whose label names a tool (`read` or `workspace_read`).
    const toolLabelOf = (row: DialogRow): string | undefined =>
      tools.find((t) => row.label === t.name || row.label === `workspace_${t.name}`)?.name;
    const perToolLabels = rows.map((r) => r.label).filter((l) => l.startsWith("*") ? false : tools.some((t) => l === t.name || l === `workspace_${t.name}`));

    const wildcardGranted = wildcardRowValue(rows) === GRANTED;
    const groupGranted = groupRowValue(rows, perToolLabels) === GRANTED;

    if (wildcardGranted || groupGranted) {
      return {
        agentName, user,
        verified: tools.map((t) => t.name),
        pending: [],
        scope: wildcardGranted ? "wildcard" : "group",
        before, after,
      };
    }

    const verified: string[] = [];
    for (const row of rows) {
      const toolName = toolLabelOf(row);
      if (toolName && row.value === GRANTED && !verified.includes(toolName)) verified.push(toolName);
    }
    const pending = tools.filter((t) => !verified.includes(t.name)).map((t) => t.name);
    if (pending.length) {
      try {
        const { writeFileSync, mkdirSync, chmodSync } = await import("node:fs");
        const { dirname, join } = await import("node:path");
        const dir = dirname(browserProfileDir());
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "permission-pending.html"), await page.content(), { mode: 0o600 });
        const shot = join(dir, "permission-pending.png");
        await page.screenshot({ path: shot });
        chmodSync(shot, 0o600);
      } catch (e) {
        log.error(`Could not save pending-permission artifacts: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return {
      agentName, user, verified, pending,
      scope: decidePermissionScope({ wildcardGranted, groupGranted, verifiedTools: verified, allTools: tools.map((t) => t.name) }),
      before, after,
    };
  });
}

/** Write the current last-dialog HTML next to the browser profile (debugging). */
async function dumpDialog(page: any, file: string): Promise<void> {
  try {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const dir = dirname(browserProfileDir());
    mkdirSync(dir, { recursive: true });
    const html = await page.getByRole("dialog").last().innerHTML();
    writeFileSync(join(dir, file), html, { mode: 0o600 });
    log.info(`Dumped ${file} (${html.length} bytes)`);
  } catch (e) {
    log.error(`Could not dump ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A `<label>: <value>` summary of each permission row in the open dialog. */
async function summarizeDialog(page: any): Promise<string[]> {
  const rows = await readDialogRows(page);
  return rows.map((r) => `${r.label}: ${r.value || "(unknown)"}`);
}

export interface GrantOptions {
  /** The declarative agent's display name (the built package name). */
  agentName: string;
  /** The tools to verify per-row; empty is fine when only the `*` row matters. */
  tools?: PermissionTool[];
}

/**
 * Grant the agent's tools "Always allow" and read the saved state back. Retries
 * only propagation gaps. On any failure the browser helper saves the page HTML +
 * screenshot next to the profile and the result carries `scope: "none"` + error.
 */
export async function grantToolPermissions(options: GrantOptions): Promise<PermissionResult> {
  if (!options.agentName || !options.agentName.trim()) {
    throw new Error("grantToolPermissions needs an agentName");
  }
  const agentName = options.agentName.trim();
  const tools = options.tools ?? [];
  try {
    return await retryPendingPermissions(reconcileOnce, agentName, tools);
  } catch (error) {
    return {
      agentName, user: "", verified: [], pending: tools.map((t) => t.name),
      scope: "none", before: [], after: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
