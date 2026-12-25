# Bug fix plan: confirmed findings (2026-12-25)

> **Status (2026-12-26): done.** All six slices merged into `staging` in order A, B, C, F, D, E; every finding fixed with a regression test shown red before and green after. After the last merge: `pnpm test:unit` 2097 passed / 6 skipped; `npx tsc --noEmit` 0 errors in `packages/proxy-lib` and `packages/core`.
>
> | Slice | Findings | Branch | Merge |
> |---|---|---|---|
> | A | #6, #7 | `fix/bugplan-a-missing-model` | f02d94a |
> | B | #3, #2 | `fix/bugplan-b-aux-slot-cancel` | af59f60 |
> | C | #4 | `fix/bugplan-c-wam-per-account` | 7cbc5e9 |
> | F | #8, #9 + 4 post-plan tsc errors (`safeguards.ts` `log.warn` was a runtime bug: a failed safeguards model call rejected instead of returning no verdict) | `fix/bugplan-f-typecheck-node20` | 565af06 |
> | D | #1 | `fix/bugplan-d-incomplete-stream` | 6c00596 (comment conflict with B in `chat-events.ts`, both kept) |
> | E | #5 | `fix/bugplan-e-login-debug-perms` | 2ff0b3d |
>
> Verification before the work (read-only on a7cc02a): all 9 findings present, none fixed, none obsolete.
>
> | # | Slice | Status | Evidence on staging |
> |---|---|---|---|
> | 6 | A | present | `index.ts:247` TS2345; `profile-registry.ts:528,558` `body.model.indexOf` unguarded |
> | 7 | A | present | `index.ts:260` TS2345; `withProfile` still outside try/catch |
> | 3 | B | present | chat SSE `ReadableStream` (`handler.ts:2766`) has no `cancel()` |
> | 2 | B | present | `releaseWhenDone` `cancel()` calls `release()` at once (`handler.ts:3057`) |
> | 4 | C | present | module-level `createWamAuth` singleton (`auth.ts:65`) |
> | 1 | D | present | `chatEvents` defaults to `reason ?? "stop"` (`chat-events.ts:149`) |
> | 5 | E | present | `mkdirSync(LOGIN_DEBUG_DIR, { recursive: true })` with no mode (`auth.ts:285`) |
> | 8 | F | present | `Promise.withResolvers` in `aux-pool.ts:212`, `native-mcp.test.ts:950-960`, and now also `safeguards.ts:315` |
> | 9 | F | present | `mcp-prompt.test.ts:52` TS2353; `tool_calls` element type still has no `type` |
>
> `npx tsc --noEmit`: `packages/proxy-lib` 9 errors (the 7 above plus new `safeguards.ts:290` TS2339 `warn` and `safeguards.ts:315` TS2550); `packages/core` 2 errors (new, `copilot.test.ts:418,458` TS2345 `MeteredBudget`).

Repo: `/Users/ravi/projects/proxies/m365-copilot-proxy` (branch `staging`)
Source: 9 confirmed findings from the verification workflow.

## Global rules

- Each slice is done in its own worktree or branch off `staging`. Merge one slice at a time.
- Before each merge, run `pnpm test:unit`, and also `npx tsc --noEmit -p packages/proxy-lib` and `npx tsc --noEmit -p packages/core`.
- Write the regression test first and confirm it fails on `staging` before the fix (red), then passes after it (green). Someone other than the slice author reviews each test.
- Typecheck note: `tsc` is red on `staging` today (TS2345 at index.ts:247/260, TS2550 in aux-pool.ts and native-mcp.test.ts, TS2353 in mcp-prompt.test.ts). Slices A and F together bring it to zero. Until both are merged, a slice's typecheck criterion only means "adds no new errors".

## Repo conventions (from AGENTS.md)

- Branch each slice off `staging` in its own worktree and merge back into `staging`. Never commit on `main` or in the main checkout.
- Tests import from `dist/`, so build first: use `pnpm test:unit` (it runs `pnpm build`), not a bare `vitest`.
- Read env flags through `packages/core/src/env-flags.ts`, not `process.env` (`env-flags.test.ts` enforces this). This matters for Slice C (`M365_PROFILES`, `M365_AUTH_MODE`, `M365_LOGIN_HINT`).
- All new tests are pure unit tests (no auth or network). No `pnpm test:live` runs: they use M365 quota and must follow the one-thread-at-a-time rule.
- Commits use Conventional Commits (`fix:` per slice) with **no** `Co-Authored-By` lines.
- Get the owner's approval before pushing `staging`.

## Slice overview

| Slice | Severity | Findings | Files (primary) | Depends on |
|---|---|---|---|---|
| A | high | #6, #7 undefined `model` crashes routing | `proxy-lib/src/profile-registry.ts`, `proxy-lib/src/index.ts` | none |
| B | high + medium | #2 aux slot freed while turn runs; #3 chat SSE stream has no `cancel()` | `proxy-lib/src/handler.ts`, `proxy-lib/src/aux-pool.ts` | none (B1 before B2 inside the slice) |
| C | high | #4 WAM account file is global | `core/src/auth.ts`, `core/src/wam-auth.ts` | none |
| D | medium | #1 truncated stream reported as `stop` | `proxy-lib/src/chat-events.ts`, `messages.ts`, `responses.ts` | none (rebase on B if merged first) |
| E | medium | #5 login-debug artifacts are world-readable | `core/src/auth.ts` (`capture()`) | none (touches a different region of auth.ts than C) |
| F | medium + low | #8 `Promise.withResolvers`; #9 `tool_calls` type has no `type` | `proxy-lib/src/aux-pool.ts`, `proxy-lib/src/native-mcp.test.ts`, `core/src/tools.ts` | none |

All six slices can run in parallel. There are two shared-file pairs; merge them in order and rebase the second one:
- C and E both edit `core/src/auth.ts`. Merge C first because it is high severity.
- B and F both edit `proxy-lib/src/aux-pool.ts`. Merge B first. F's change there is one line.

Suggested merge order: A, B, C, F, D, E. With this order, typecheck is green after F.

---

## Slice A (high): requests without `model` crash in `withProfile`

**Findings:** #6 `index.ts:247` (/v1/responses) and #7 `index.ts:260` (/v1/messages).
**Precondition:** profiles enabled (`profileRegistryFromEnv()` is non-null), `tools` is non-empty, and `tool_choice` is not `none`.

**Files**
- `packages/proxy-lib/src/profile-registry.ts`: `RoutableBody` (~505), `nativeToolProfile` (~528), the wait branch (~553)
- `packages/proxy-lib/src/index.ts`: lines 247 and 260
- Tests: `packages/proxy-lib/src/profile-registry.test.ts`, `packages/proxy-lib/src/index.test.ts`

**Fix approach**
1. Make `RoutableBody.model` `string | undefined`. Then every `.indexOf` on it becomes a compile error until it is guarded.
2. In `nativeToolProfile` and the `noneFreeMode() === "wait"` branch, treat a missing model as "no provider prefix" (`body.model?.includes("/") ?? false`). Do not throw. Downstream handlers already handle an absent model, because the schemas mark it optional.
3. Defence in depth: move the `withProfile(...)` call in both routes inside the existing try/catch, or add one around it. An unexpected routing error then returns the endpoint's own error shape (`anthropicError` for messages, OpenAI `invalid_request_error`/`server_error` for responses) instead of escaping the fetch handler as a raw 500.

**Acceptance criteria / tests**
- `profile-registry.test.ts`: `nativeToolProfile({ tools:[{...}], model: undefined })` does not throw and returns the default/no-prefix routing result. The same check runs for `noneFreeMode` = `wait`.
- `index.test.ts`: with a profile registry configured, POST `/v1/responses` and POST `/v1/messages` with `tools` and no `model` both return a well-formed non-500 response (success, or a 4xx in the endpoint's error shape). On `staging` this test must fail with a 500.
- `tsc --noEmit -p packages/proxy-lib` shows no TS2345 at index.ts:247/260.

---

## Slice B (high): aux slot lifetime and turn cancellation in `handler.ts`

**Findings:** #3 the chat SSE `ReadableStream` (handler.ts ~2736) has no `cancel()`; #2 `releaseWhenDone` (handler.ts ~2999/3028) frees the aux slot on client cancel while the M365 turn still runs.
These two stay in one slice. The correct fix for #2 depends on #3 creating a real "turn finished" signal, and both edit the same streaming code.

**Files**
- `packages/proxy-lib/src/handler.ts`: streaming `ReadableStream` (~2736), heartbeat interval, `produceTurn` call site, `releaseWhenDone` (~2999), aux call site (~1376)
- `packages/proxy-lib/src/aux-pool.ts`: `release`/`markBusy` (~180) only if a "draining" state is needed
- `packages/proxy-lib/src/chat-events.ts`: fix the wrong comment at lines 23-24
- Tests: `packages/proxy-lib/src/streaming.test.ts`, `packages/proxy-lib/src/aux-pool.test.ts`

**Fix approach**
- **B1 (stream cancel):** Create an internal `AbortController` per streaming request, linked to `opts.signal`. Add `cancel(reason)` to the ReadableStream so it aborts that controller. Pass the linked signal to `produceTurn` and to the retry/refusal ladder. Clear the heartbeat interval in a `finally` that runs on completion, error and cancel. Expose a `turnDone: Promise<void>` that settles when `produceTurn` (including the upstream Stop ack or close fallback) has actually returned.
- **B2 (slot release):** Change `releaseWhenDone` so `cancel()` no longer calls `release()` directly. It cancels the inner stream (which triggers B1's abort) and releases the slot only after `turnDone` settles. Keep a once-guard so release runs exactly once across the done, error and cancel paths. Optional hardening: assert in `markBusy` that the slot is not already busy.

**Acceptance criteria / tests**
- `streaming.test.ts`: call `reader.cancel()` on the chat SSE body with no outer signal. The fake upstream `produceTurn` receives an abort, and no heartbeat fires afterwards (fake timers, advance more than 15 s). On `staging` this fails because the turn runs to completion.
- `aux-pool.test.ts` (or a handler-level test with a fake session whose Stop ack is delayed): aux request A streams on `aux:0` and the client cancels. Request B, issued before A's turn has ended, must not get `aux:0`. It waits (or gets another slot) and gets `aux:0` only after A's turn settles. Assert that `conv.sentMessageCount` is never reset while A's turn is in flight.
- Release runs exactly once per request across the complete, error and cancel paths (spy on `auxPool.release`).
- Existing `streaming.test.ts`, `aux-pool.test.ts`, `messages.test.ts` and `responses.test.ts` still pass.

---

## Slice C (high): WAM account must be per profile account

**Finding:** #4 `core/src/auth.ts:65-69` builds one module-level `createWamAuth` with a global `wam-account.json`.

**Files**
- `packages/core/src/auth.ts`: `wamAuth` construction (~65-69) and call sites ~681, ~829, ~886-887, ~938
- `packages/core/src/wam-auth.ts`: `accountFile` handling and `M365_LOGIN_HINT` read
- Tests: `packages/core/src/wam-auth.test.ts`, `packages/core/src/account-isolation.test.ts`

**Fix approach**
1. Replace the singleton with `wamAuthFor(account)`, a lazily created map keyed by the same per-account key that `cacheFile()`/`secretsFile()` use. Each instance gets `accountFile` resolved next to that account's cache file (the same directory logic as `cacheFile()`). The shared MSAL `appPromise` can stay shared; only the remembered-account state must be per account.
2. Route every call site through `wamAuthFor(currentAccount())`.
3. Resolve the login hint per account where one exists. Otherwise keep the env value, but only for the default account.
4. Migration: if the per-account file is missing and the account is the default/unprofiled one, read the legacy global `wam-account.json` once. Never do this for named profiles.

**Acceptance criteria / tests**
- `account-isolation.test.ts`: with `M365_AUTH_MODE=wam`, `M365_PROFILES=1` and a mocked broker with two accounts, profile A and profile B write to and read from different account files. B's `getToken` never returns A's account id, including after B's interactive sign-in has written its file.
- `wam-auth.test.ts`: the legacy global file is migrated for the default account only.
- Single-account WAM behavior does not change (the existing `wam-auth.test.ts` and `auth.test.ts` pass).

---

## Slice D (medium): an abruptly ended stream must not become a `stop` finish

**Finding:** #1 `proxy-lib/src/chat-events.ts:149`. `sseJsonChunks` treats `done=true` like `[DONE]`, and `chatEvents` defaults to `reason: "stop"`.

**Files**
- `packages/proxy-lib/src/chat-events.ts`: `sseJsonChunks`, `chatEvents` (line 149)
- `packages/proxy-lib/src/messages.ts` (~159) and `packages/proxy-lib/src/responses.ts` (~251), which consume the finish event
- Tests: new `packages/proxy-lib/src/chat-events.test.ts`, plus `messages.test.ts` and `responses.test.ts`

**Fix approach**
1. Track `sawDone` (the `[DONE]` sentinel) in `sseJsonChunks` and `finish !== null` in `chatEvents`.
2. If the body ends with neither, yield `{ kind: "error", error: "upstream stream ended before completion" }` (or throw a typed `IncompleteStreamError`) instead of a `stop` finish. Keep the `stop` default only for streams that ended with `[DONE]`.
3. Messages adapter: emit an Anthropic `event: error` (`api_error`) and no `end_turn`/`message_stop`.
4. Responses adapter: emit `response.failed` (or `response.incomplete` with a reason) and not `response.completed`.

**Acceptance criteria / tests**
- `chat-events.test.ts`: (a) content chunks then a clean close with no `[DONE]` and no `finish_reason` gives an error/incomplete event, not finish `stop`; (b) `finish_reason` plus `[DONE]` gives that reason; (c) `[DONE]` with no `finish_reason` gives `stop` (current behavior kept).
- `messages.test.ts`: case (a) gives no `message_stop` or `end_turn` and does give an error event.
- `responses.test.ts`: case (a) gives no `response.completed`.

---

## Slice E (medium): login-debug artifacts must be private

**Finding:** #5 `core/src/auth.ts` `capture()` (~283-292) uses default permissions for the directory and files.

**Files**
- `packages/core/src/auth.ts`: `capture()`
- Tests: `packages/core/src/auth.test.ts` (or `login-page.test.ts` if `capture` is exercised there)

**Fix approach**
1. `mkdirSync(LOGIN_DEBUG_DIR, { recursive: true, mode: 0o700 })`, then `chmodSync(LOGIN_DEBUG_DIR, 0o700)` (mkdir ignores `mode` when the directory already exists).
2. Write `.html` and `.url.txt` with `{ mode: 0o600 }`, then `chmodSync(..., 0o600)` so overwritten existing files are covered too.
3. Screenshot: `chmodSync(path, 0o600)` after `page.screenshot`, or write the buffer yourself with `mode: 0o600`.
4. Optional: redact query and fragment values in `.url.txt` (`code`, `id_token`, `access_token`, `state`).

**Acceptance criteria / tests**
- With `process.umask(0o022)` and a temp `LOGIN_DEBUG_DIR`, a `capture()` call using a stub page leaves the directory at `0700` and every artifact at `0600`.
- A pre-existing `0755` directory is tightened to `0700`.
- POSIX-only assertions; skip on win32.

---

## Slice F (medium + low): typecheck and Node 20 compatibility

**Findings:** #8 `Promise.withResolvers` in `aux-pool.ts:212` (TS2550, missing on Node < 22); #9 the `tool_calls` element type has no `type` (TS2353, `mcp-prompt.test.ts:52`).

**Files**
- `packages/proxy-lib/src/aux-pool.ts:212` (`waitForSlot`)
- `packages/proxy-lib/src/native-mcp.test.ts:910-920`
- `packages/core/src/tools.ts:56` (`Message.tool_calls` element type)

**Fix approach**
1. Replace `Promise.withResolvers` with the executor form, as `native-mcp.ts:155` already does (or a small shared `deferred()` helper). Do the same in `native-mcp.test.ts`. Do not raise `lib`/`target`, since there is no `engines` field limiting the Node version.
2. Optionally add `"engines": { "node": ">=20" }` to the root `package.json` to document the supported floor.
3. Add `type?: "function"` to the `tool_calls` element type in `core/src/tools.ts`. Optional is the safer choice; check that the producers at `messages.ts:95` and `tools.ts:467` still compile.

**Acceptance criteria / tests**
- `aux-pool.test.ts`: a waiter test where there is no free slot and `waitMs > 0` resolves when a slot is released. Run it once with `Promise.withResolvers` deleted (`delete (Promise as any).withResolvers` in the test setup) to emulate Node 20.
- `tsc --noEmit -p packages/proxy-lib` shows no TS2550 and no TS2353. Once A is merged, `tsc` is fully clean.
- `mcp-prompt.test.ts` and `native-mcp.test.ts` pass.

---

## Final gate (after all merges)

- `pnpm test:unit` passes.
- `npx tsc --noEmit` reports 0 errors for `packages/core` and `packages/proxy-lib`.
- A `verifier` subagent that did not write the code re-checks each of the 9 failure scenarios against the merged code.
- A human reviews the integrated diff before anything is pushed. No live or `test:live` run without explicit approval.
