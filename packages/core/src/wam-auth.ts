import { PublicClientApplication } from "@azure/msal-node";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname } from "node:path";
import { createLogger } from "./log.js";

const log = createLogger("wam");

/** One account's broker sign-in: a token for `scopes`, or null when none is
 *  available without the picker and `interactive` is false. */
export interface WamAuth {
  getToken(scopes: string[], interactive: boolean): Promise<string | null>;
}

export function createWamAuth(options: {
  clientId: string;
  authority: string;
  /** Where this account remembers its broker selection (the account id only). */
  accountFile: string;
  /** A selection saved before selections were per account. Read once, while
   *  `accountFile` holds none, and copied into it. */
  legacyAccountFile?: string;
  /** The sign-in name that selects this account's broker account, read per call. */
  loginHint: () => string | undefined;
}): WamAuth {
  let appPromise: Promise<PublicClientApplication> | undefined;
  let legacyPending = options.legacyAccountFile !== undefined;

  async function getApp(): Promise<PublicClientApplication> {
    if (platform() !== "win32") {
      throw new Error("M365_AUTH_MODE=wam requires Windows.");
    }
    return (appPromise ??= (async () => {
      const { NativeBrokerPlugin } = await import("@azure/msal-node-extensions");
      const broker = new NativeBrokerPlugin();
      if (!broker.isBrokerAvailable) {
        throw new Error("The Windows authentication broker is unavailable; browser fallback is disabled.");
      }
      return new PublicClientApplication({
        auth: { clientId: options.clientId, authority: options.authority },
        broker: { nativeBrokerPlugin: broker },
        system: {
          loggerOptions: { piiLoggingEnabled: false, loggerCallback: () => {} },
        },
      });
    })());
  }

  function readSelection(file: string): string | undefined {
    try {
      const saved = JSON.parse(readFileSync(file, "utf-8"));
      return saved.clientId === options.clientId && typeof saved.accountId === "string"
        ? saved.accountId
        : undefined;
    } catch {
      return undefined;
    }
  }

  function saveSelection(accountId: string): void {
    mkdirSync(dirname(options.accountFile), { recursive: true });
    writeFileSync(
      options.accountFile,
      JSON.stringify({ clientId: options.clientId, accountId }),
      { mode: 0o600 },
    );
  }

  function selectedAccountId(): string | undefined {
    const own = readSelection(options.accountFile);
    if (own !== undefined || !legacyPending) return own;
    const legacy = readSelection(options.legacyAccountFile!);
    if (legacy === undefined) {
      legacyPending = false;
      return undefined;
    }
    try {
      saveSelection(legacy);
      legacyPending = false;
    } catch (error) {
      // Kept pending: the next call reads the legacy file again.
      const { code, name } = error as NodeJS.ErrnoException;
      log.info(`Could not copy the legacy WAM account selection: ${code ?? name}`);
    }
    return legacy;
  }

  async function getToken(scopes: string[], interactive: boolean): Promise<string | null> {
    const app = await getApp();
    const accounts = await app.getAllAccounts();
    const hint = options.loginHint()?.trim().toLowerCase();
    const savedId = selectedAccountId();
    const matching = hint
      ? accounts.filter((account) => account.username.toLowerCase() === hint)
      : savedId
        ? accounts.filter((account) => account.nativeAccountId === savedId)
        : accounts;
    let result;
    if (matching.length === 1) {
      try {
        result = await app.acquireTokenSilent({ scopes, account: matching[0] });
      } catch (error: any) {
        log.info(`Silent broker acquisition failed: ${error.errorCode ?? error.name}`);
      }
    }
    if (!result) {
      if (!interactive) return null;
      let windowHandle: Buffer | undefined;
      const rawHandle = process.env.M365_WAM_WINDOW_HANDLE;
      if (rawHandle) {
        if (!/^[1-9]\d*$/.test(rawHandle)) {
          throw new Error("M365_WAM_WINDOW_HANDLE must be a positive decimal window handle.");
        }
        windowHandle = Buffer.alloc(8);
        windowHandle.writeBigUInt64LE(BigInt(rawHandle));
      }
      console.error("[m365 auth] Complete sign-in in the Windows account picker (WAM).");
      result = await app.acquireTokenInteractive({
        scopes,
        prompt: "select_account",
        // The broker shows its own picker. A request MSAL would hand to a
        // browser instead fails here: this mode never falls back to one.
        openBrowser: async () => {
          throw new Error("WAM mode never opens a browser; the native broker didn't take the sign-in.");
        },
        ...(hint && { loginHint: hint }),
        ...(windowHandle && { windowHandle }),
      });
    }
    if (!result.accessToken || result.fromPlatformBroker !== true) {
      throw new Error("WAM did not return a native broker access token; browser fallback is disabled.");
    }
    if (hint && result.account?.username.toLowerCase() !== hint) {
      throw new Error("The selected WAM account does not match the login hint (M365_LOGIN_HINT, or a profile's secrets.json email).");
    }
    const accountId = result.account?.nativeAccountId;
    if (accountId && accountId !== savedId) saveSelection(accountId);
    return result.accessToken;
  }

  return { getToken };
}
