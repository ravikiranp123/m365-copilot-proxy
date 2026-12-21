/**
 * Open the proxy's persistent Playwright login profile for a Copilot web-UI
 * operation (the step-7b tool-permission grant). Separated from auth.ts so the
 * native-MCP feature keeps its own file and auth.ts only exports the login
 * helpers it already has (`launchLoginContext`, `addEmptyAuthenticator`,
 * `driveAzureLogin`, …).
 */

import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  browserProfileDir as accountBrowserProfileDir,
  addEmptyAuthenticator,
  driveAzureLogin,
  launchLoginContext,
  loadSecrets,
  useSeleniumBrowser,
  useWam,
} from "./auth.js";
import { edgeLoginEnabled } from "./edge-login.js";

/** The persistent login browser-profile directory for the current account
 *  (M365_BROWSER_PROFILE, or the profile's dir under M365_PROFILES=1). */
export function browserProfileDir(): string {
  return accountBrowserProfileDir();
}

/** The Copilot web UI's authenticated host. A page on this host (not on the AAD
 *  login host) is a signed-in web session. Pure, so it is unit-tested. */
export const COPILOT_WEB_HOST = "copilot.cloud.microsoft";

/** Whether a URL's host is the signed-in Copilot web UI (not the AAD login host). */
export function isCopilotWebHost(url: string): boolean {
  try {
    return new URL(url).hostname === COPILOT_WEB_HOST;
  } catch {
    return false;
  }
}

// Serialize browser-profile operations: the persistent profile is one directory,
// and two Chromium contexts opening it at once corrupt it.
let browserLease: Promise<void> = Promise.resolve();

async function withBrowserLease<T>(operation: () => Promise<T>): Promise<T> {
  const previous = browserLease;
  let release!: () => void;
  browserLease = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

/**
 * Open the existing authenticated profile exclusively for a Copilot permissions
 * operation (step 7b). Reuses the proxy's own login steps — `launchLoginContext`,
 * `addEmptyAuthenticator`, `driveAzureLogin` — so a signed-out profile logs in
 * first with secrets.json + TOTP, then keeps its cookies for later runs. Never
 * falls back to another account or a fresh identity. Adapted from the integration
 * branch (proven live, F71.12–F71.14); the multi-profile lease there is one
 * account here.
 */
export async function withProfileBrowser<T>(
  operation: (page: any, expectedEmail: string) => Promise<T>,
): Promise<T> {
  const credentials = loadSecrets();
  if (!credentials?.email) {
    throw new Error("Copilot permissions require an expected email in the profile secrets (secrets.json)");
  }
  if (useWam() || useSeleniumBrowser() || edgeLoginEnabled()) {
    throw new Error("Automatic tool consent currently requires the Playwright login provider.");
  }
  const expectedEmail = credentials.email.trim().toLowerCase();
  return withBrowserLease(async () => {
    const { chromium } = await import("playwright");
    const context = await launchLoginContext(chromium, true);
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      // Dismiss the first-run tour overlay whenever it appears (F71.14).
      await page.addLocatorHandler(page.getByTestId("fre-modal-close-button"), async (close: any) => { await close.click(); });
      await page.goto(`https://${COPILOT_WEB_HOST}/home`, { waitUntil: "domcontentloaded" });
      if (new URL(page.url()).hostname === "login.microsoftonline.com") {
        await addEmptyAuthenticator(context, page);
        await driveAzureLogin(page, credentials);
        await page.waitForURL((url: URL) => url.hostname === COPILOT_WEB_HOST, { timeout: 60_000 });
      }
      if (!isCopilotWebHost(page.url())) {
        throw new Error("Copilot profile is not signed in; permission changes aborted");
      }
      // The profile avatar opens the Microsoft account menu. Require the expected
      // address in that menu, rather than trusting persistent cookies or a tile.
      const accountButton = page.getByRole("button", { name: /, Work account$/ });
      const identity = page.getByText(expectedEmail, { exact: true });
      for (let attempt = 0; attempt < 2; attempt++) {
        await accountButton.first().click({ timeout: 10_000 });
        try {
          await identity.first().waitFor({ state: "visible", timeout: 3_000 });
          break;
        } catch (error) {
          if (attempt === 1) throw error;
        }
      }
      await page.keyboard.press("Escape");
      return await operation(page, expectedEmail);
    } catch (error) {
      const page = context.pages().at(-1);
      if (page && isCopilotWebHost(page.url())) {
        try {
          const shot = join(accountBrowserProfileDir(), "..", "permission-failure.png");
          await page.screenshot({ path: shot });
          // Playwright's screenshot can't set a mode; the capture may hold account
          // UI, so lock it down like the HTML.
          chmodSync(shot, 0o600);
          writeFileSync(join(accountBrowserProfileDir(), "..", "permission-failure.html"), await page.content(), { mode: 0o600 });
        } catch {
          // Diagnostic capture must not replace the original failure.
        }
      }
      throw error;
    } finally {
      await context.close();
    }
  });
}
