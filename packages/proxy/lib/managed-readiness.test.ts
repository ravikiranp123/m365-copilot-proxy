import { describe, expect, it, vi } from "vitest";
import { ManagedWorkerReadinessClient } from "./managed-readiness.js";

const target = { profile: "premium", port: 4142 };
const readyPayload = {
  profile: "premium",
  authReady: true,
  capabilities: { backends: ["chat"], models: ["gpt-5.5"] },
};

describe("ManagedWorkerReadinessClient", () => {
  it("coalesces concurrent probes and rejects redirects", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<Response>();
    const fetcher = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:4142/_internal/readiness");
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-m365-internal-profile")).toBe("premium");
      expect(headers.has("x-m365-internal-token")).toBe(false);
      expect(headers.has("x-m365-internal-caller-id")).toBe(false);
      started.resolve();
      return finish.promise;
    });
    const client = new ManagedWorkerReadinessClient({ fetcher });
    const first = client.check(target);
    await started.promise;
    const second = client.check(target);
    finish.resolve(Response.json(readyPayload));
    const results = await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { ...readyPayload, status: "ready", checkedAt: expect.any(Number), stale: false },
      { ...readyPayload, status: "ready", checkedAt: expect.any(Number), stale: false },
    ]);
  });

  it("rejects a response that followed a redirect", async () => {
    const response = Response.json(readyPayload);
    Object.defineProperty(response, "redirected", { value: true });
    const fetcher = vi.fn().mockResolvedValue(response);
    const client = new ManagedWorkerReadinessClient({ fetcher });
    await expect(client.check(target)).resolves.toEqual({ profile: "premium", status: "unavailable" });
  });

  it("bounds a hung probe and aborts it", async () => {
    const pending = Promise.withResolvers<Response>();
    let signal: AbortSignal | undefined;
    const fetcher = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return pending.promise;
    });
    const client = new ManagedWorkerReadinessClient({ fetcher, timeoutMs: 5 });
    await expect(client.check(target)).resolves.toEqual({ profile: "premium", status: "unavailable" });
    expect(signal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("serves stale readiness only within its configured staleness bound", async () => {
    let now = 1_000;
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json(readyPayload))
      .mockRejectedValueOnce(new Error("worker unavailable"))
      .mockRejectedValueOnce(new Error("worker unavailable"));
    const client = new ManagedWorkerReadinessClient({
      fetcher,
      now: () => now,
      maxAgeMs: 50,
      maxStaleMs: 100,
    });

    await expect(client.check(target)).resolves.toMatchObject({ status: "ready", stale: false });
    now += 75;
    await expect(client.check(target)).resolves.toMatchObject({
      profile: "premium", status: "ready", authReady: true, stale: true, checkedAt: 1_000,
    });
    now += 26;
    await expect(client.check(target)).resolves.toEqual({ profile: "premium", status: "unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("preserves an auth-pending response and its capabilities without treating it as ready", async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({
      profile: "premium",
      authReady: false,
      capabilities: { backends: ["chat"], models: ["gpt-5.5"] },
    }));
    const client = new ManagedWorkerReadinessClient({ fetcher });
    await expect(client.check(target)).resolves.toMatchObject({
      profile: "premium", status: "auth-pending", authReady: false,
      capabilities: { backends: ["chat"], models: ["gpt-5.5"] },
    });
  });
});
