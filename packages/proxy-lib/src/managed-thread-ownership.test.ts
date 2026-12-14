import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ManagedThreadOwnershipError,
  ManagedThreadOwnershipStore,
  type ManagedThreadInput,
} from "./managed-thread-ownership.js";

const stores: ManagedThreadOwnershipStore[] = [];
const directories: string[] = [];

function openStore(): { store: ManagedThreadOwnershipStore; filePath: string } {
  const directory = mkdtempSync(join(tmpdir(), "managed-thread-ownership-"));
  directories.push(directory);
  const filePath = join(directory, "owners.json");
  const store = ManagedThreadOwnershipStore.open(filePath);
  stores.push(store);
  return { store, filePath };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.shutdown();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const reservation: ManagedThreadInput = {
  threadId: "thread-1",
  profile: "premium",
  backend: "worker-premium",
  model: "gpt-5.5",
};
const descriptor = { sessionId: "actual-session-7", conversationId: "actual-conversation-9" };

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
    throw new Error(`expected ownership error: ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(ManagedThreadOwnershipError);
    expect((error as ManagedThreadOwnershipError).code).toBe(code);
  }
}

describe("ManagedThreadOwnershipStore", () => {
  it("reserves a stable thread before dispatch and persists the reservation", () => {
    const { store, filePath } = openStore();
    expect(store.reserve({ ...reservation, now: 10 })).toMatchObject({
      profile: "premium",
      backend: "worker-premium",
      model: "gpt-5.5",
      state: "reserved",
      inFlight: true,
      upstream: null,
    });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(filePath, "utf8"));
    expect(stored.version).toBe(2);
    expect(stored.records[createHash("sha256").update("thread-1").digest("hex")]).toMatchObject({
      threadId: "thread-1", profile: "premium", state: "reserved",
    });
    expect(store.lookup("thread-1")).not.toHaveProperty("callerId");
    expect(store.lookup("thread-1")?.state).toBe("reserved");
    expect(() => store.reserve({ ...reservation, now: 11 })).toThrowError("thread already has an in-flight turn");
    expect(store.reserve({ ...reservation, threadId: "thread-2", now: 12 })).toMatchObject({
      state: "reserved",
      inFlight: true,
    });
    expect(store.lookup("thread-1")?.threadId).toBe("thread-1");
  });

  it("rejects unbounded or invalid identifiers and timestamps", () => {
    const { store } = openStore();
    expectCode(() => store.reserve({ ...reservation, threadId: "x".repeat(513) }), "invalid_input");
    expectCode(() => store.reserve({ ...reservation, now: Number.NaN }), "invalid_input");
    expectCode(() => store.lookup("  "), "invalid_input");
  });

  it("restores a bound owner and exact upstream descriptor after restart", () => {
    const { store, filePath } = openStore();
    store.reserve(reservation);
    store.setUpstreamDescriptor("thread-1", descriptor);
    store.beginDispatch("thread-1");
    store.completeTurn("thread-1", 20);
    store.shutdown();
    stores.splice(stores.indexOf(store), 1);

    const restarted = ManagedThreadOwnershipStore.open(filePath);
    stores.push(restarted);
    expect(restarted.lookup("thread-1")).toMatchObject({
      state: "bound",
      inFlight: false,
      profile: "premium",
      backend: "worker-premium",
      model: "gpt-5.5",
      upstream: descriptor,
    });
    expect(restarted.reserve({ ...reservation, now: 30 }).upstream).toEqual(descriptor);
  });

  it("allows only one in-flight turn for a thread", async () => {
    const { store } = openStore();
    const attempts = await Promise.allSettled([
      Promise.resolve().then(() => store.reserve(reservation)),
      Promise.resolve().then(() => store.reserve(reservation)),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ code: "turn_in_flight" }),
    });
  });

  it("keeps profile, backend, and model immutable after reservation", () => {
    const { store } = openStore();
    store.reserve(reservation);
    expectCode(() => store.reserve({ ...reservation, profile: "included" }), "profile_conflict");
    expectCode(() => store.reserve({ ...reservation, backend: "worker-other" }), "backend_conflict");
    expectCode(() => store.reserve({ ...reservation, model: "claude-sonnet" }), "model_conflict");
  });

  it("binds the actual upstream descriptor and preserves it for continuations", () => {
    const { store } = openStore();
    store.reserve(reservation);
    store.setUpstreamDescriptor("thread-1", descriptor);
    store.beginDispatch("thread-1");
    expect(store.lookup("thread-1")?.state).toBe("dispatching");
    const bound = store.completeTurn("thread-1", 20);
    expect(bound).toMatchObject({ state: "bound", inFlight: false, upstream: descriptor });

    const returned = store.lookup("thread-1");
    expect(returned?.upstream).toEqual(descriptor);
    if (returned?.upstream) returned.upstream.sessionId = "mutated-copy";
    expect(store.lookup("thread-1")?.upstream).toEqual(descriptor);

    store.reserve({ ...reservation, now: 30 });
    expect(store.lookup("thread-1")?.upstream).toEqual(descriptor);
    store.beginDispatch("thread-1");
    expect(store.completeTurn("thread-1", 40)).toMatchObject({
      state: "bound",
      inFlight: false,
      upstream: descriptor,
    });
  });

  it("requires the upstream descriptor before dispatch can start", () => {
    const { store } = openStore();
    store.reserve(reservation);
    expectCode(() => store.beginDispatch("thread-1"), "descriptor_required");
  });

  it("releases only pre-dispatch reservations and never frees an uncertain dispatch", () => {
    const { store } = openStore();
    store.reserve(reservation);
    expect(store.releaseBeforeDispatch("thread-1")).toBe(true);
    expect(store.lookup("thread-1")).toBeNull();
    expect(store.reserve({ ...reservation, profile: "included" })).toMatchObject({ state: "reserved" });
    store.setUpstreamDescriptor("thread-1", descriptor);
    store.beginDispatch("thread-1");
    expectCode(() => store.releaseBeforeDispatch("thread-1"), "dispatch_started");
    expect(store.markUnavailable("thread-1", 50)).toMatchObject({
      state: "unavailable",
      inFlight: false,
      profile: "included",
      upstream: descriptor,
    });
    expectCode(
      () => store.reserve({ ...reservation, profile: "included" }),
      "thread_unavailable",
    );
  });

  it("fails closed after restart when dispatch may have reached the upstream", () => {
    const { store, filePath } = openStore();
    store.reserve(reservation);
    store.setUpstreamDescriptor("thread-1", descriptor);
    store.beginDispatch("thread-1");
    store.shutdown();
    stores.splice(stores.indexOf(store), 1);

    const restarted = ManagedThreadOwnershipStore.open(filePath);
    stores.push(restarted);
    expect(restarted.lookup("thread-1")).toMatchObject({
      state: "unavailable",
      inFlight: false,
      profile: "premium",
      backend: "worker-premium",
      upstream: descriptor,
    });
    expectCode(() => restarted.reserve(reservation), "thread_unavailable");
  });

  it("rejects a second writer while the authoritative store is open", () => {
    const { filePath } = openStore();
    expectCode(() => ManagedThreadOwnershipStore.open(filePath), "store_locked");
  });

  it("closes a thread without releasing its durable owner identity", () => {
    const { store } = openStore();
    store.reserve(reservation);
    store.setUpstreamDescriptor("thread-1", descriptor);
    store.beginDispatch("thread-1");
    store.completeTurn("thread-1");
    expect(store.close("thread-1")).toMatchObject({
      state: "closed",
      inFlight: false,
      profile: "premium",
      upstream: descriptor,
    });
    expectCode(() => store.reserve(reservation), "thread_closed");
  });

  it("refuses to close an owner while its turn is in flight", () => {
    const { store } = openStore();
    store.reserve(reservation);
    store.setUpstreamDescriptor("thread-1", descriptor);
    store.beginDispatch("thread-1");
    expectCode(() => store.close("thread-1"), "turn_in_flight");
    expect(store.lookup("thread-1")).toMatchObject({ state: "dispatching", inFlight: true });
  });

  it("closes an unavailable idle owner while preserving its tombstone", () => {
    const { store } = openStore();
    store.reserve(reservation);
    store.markUnavailable("thread-1");
    expect(store.close("thread-1")).toMatchObject({ state: "closed", inFlight: false });
    expectCode(() => store.reserve(reservation), "thread_closed");
  });

  it("rejects caller-keyed version-1 state with an actionable error rather than reassigning an owner", () => {
    const { store, filePath } = openStore();
    store.shutdown();
    stores.splice(stores.indexOf(store), 1);
    const legacyKey = createHash("sha256").update(JSON.stringify(["caller-a", "thread-1"])).digest("hex");
    writeFileSync(filePath, JSON.stringify({ version: 1, records: { [legacyKey]: {
      callerId: "caller-a", threadId: "thread-1", profile: "premium", backend: "worker-premium",
      model: "gpt-5.5", createdAt: 10, updatedAt: 10, state: "bound", inFlight: false, upstream: descriptor,
    } } }), { mode: 0o600 });
    expect(() => ManagedThreadOwnershipStore.open(filePath)).toThrowError(
      /version 1.*caller.*backup|version 1.*caller.*migrat/i,
    );
  });

  it("fails closed on an unsupported durable format version", () => {
    const { store, filePath } = openStore();
    store.shutdown();
    stores.splice(stores.indexOf(store), 1);
    writeFileSync(filePath, JSON.stringify({ version: 99, records: {} }), { mode: 0o600 });
    expectCode(() => ManagedThreadOwnershipStore.open(filePath), "invalid_store");
  });
});
