import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", setupFiles: ["./vitest.setup.ts"], exclude: ["**/node_modules/**", "**/.test-tmp/**", "**/settlement-native.test.ts", "**/.probe-runtime/**", "scripts/exp-agent-instructions/**"] } },
      {
        test: {
          name: "settlement-native",
          include: ["packages/proxy-lib/src/settlement-native.test.ts"],
          setupFiles: ["./vitest.setup.ts"],
          alias: {
            ws: new URL("./packages/proxy-lib/src/settlement-wire.fixture.ts", import.meta.url).pathname,
            "@m365-copilot/core": new URL("./packages/core/dist/index.mjs", import.meta.url).pathname,
          },
          server: { deps: { inline: ["@m365-copilot/core"] } },
        },
      },
    ],
  },
});
