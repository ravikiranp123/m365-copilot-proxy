import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Offline tests set their own options. Clear shell overrides before modules
// read them at import time, but keep the caller's settings for test:live.
if (process.env.M365_LIVE !== "1") {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("M365_")) delete process.env[key];
  }
}

// Every test file gets its own HOME, so code that falls back to
// ~/.config/opencode-m365 (configDir(), profileAccount(), …) writes to a temp
// dir instead of the real config. A test that doesn't set M365_CONFIG_DIR, or
// deletes it in an afterEach, used to leave empty profile dirs (`p`, `q`,
// `tu10`, `noagent`) in the real profiles dir.
process.env.HOME = mkdtempSync(join(tmpdir(), "m365-test-home-"));
// A config dir or profiles file inherited from the shell (a probe run with
// M365_CONFIG_DIR=<profile dir>) would point tests at a real account: on
// 2026-12-22 a test run wiped a profile's msal-cache.json that way.
delete process.env.M365_CONFIG_DIR;
delete process.env.M365_PROFILES_FILE;
