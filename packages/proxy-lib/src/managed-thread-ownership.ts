import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";

export type ManagedThreadState =
  | "reserved"
  | "dispatching"
  | "bound"
  | "unavailable"
  | "closed";

export interface ManagedThreadUpstreamDescriptor {
  sessionId: string;
  conversationId: string;
}

export interface ManagedThreadInput {
  threadId: string;
  profile: string;
  backend: string;
  model: string;
  now?: number;
}

export interface ManagedThreadRecord extends Omit<ManagedThreadInput, "now"> {
  createdAt: number;
  updatedAt: number;
  state: ManagedThreadState;
  inFlight: boolean;
  upstream: ManagedThreadUpstreamDescriptor | null;
  workerThreadId?: string;
  transcript?: { count: number; digest: string };
}

export type ManagedThreadOwnershipErrorCode =
  | "invalid_input"
  | "store_locked"
  | "store_insecure"
  | "invalid_store"
  | "store_unavailable"
  | "thread_not_found"
  | "turn_in_flight"
  | "profile_conflict"
  | "backend_conflict"
  | "model_conflict"
  | "thread_unavailable"
  | "thread_closed"
  | "descriptor_required"
  | "descriptor_conflict"
  | "dispatch_started"
  | "invalid_transition";

export class ManagedThreadOwnershipError extends Error {
  readonly code: ManagedThreadOwnershipErrorCode;

  constructor(code: ManagedThreadOwnershipErrorCode, message: string = code) {
    super(message);
    this.name = "ManagedThreadOwnershipError";
    this.code = code;
  }
}

const FORMAT_VERSION = 2;
type StoredRecord = ManagedThreadRecord;
type StoreDocument = { version: typeof FORMAT_VERSION; records: Record<string, StoredRecord> };

function fail(code: ManagedThreadOwnershipErrorCode, message?: string): never {
  throw new ManagedThreadOwnershipError(code, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.trim().length > 0 && value.length <= maxLength;
}

function validateThreadId(threadId: string): void {
  if (!validText(threadId, 512)) fail("invalid_input");
}

function validateTimestamp(now: number): void {
  if (!Number.isFinite(now)) fail("invalid_input", "timestamp must be finite");
}

function validateInput(input: ManagedThreadInput): void {
  if (
    !validText(input.threadId, 512) ||
    !validText(input.profile, 128) ||
    !validText(input.backend, 256) ||
    !validText(input.model, 256) ||
    (input.now !== undefined && !Number.isFinite(input.now))
  ) {
    fail("invalid_input", "thread, profile, backend, model, and timestamp must be valid");
  }
}

function descriptorCopy(descriptor: ManagedThreadUpstreamDescriptor | null): ManagedThreadUpstreamDescriptor | null {
  return descriptor ? { sessionId: descriptor.sessionId, conversationId: descriptor.conversationId } : null;
}

function recordCopy(record: StoredRecord): ManagedThreadRecord {
  return { ...record, upstream: descriptorCopy(record.upstream), ...(record.transcript ? { transcript: { ...record.transcript } } : {}) };
}

function threadKey(threadId: string): string {
  return createHash("sha256").update(threadId).digest("hex");
}

function isState(value: unknown): value is ManagedThreadState {
  return value === "reserved" || value === "dispatching" || value === "bound" ||
    value === "unavailable" || value === "closed";
}

function validTranscript(value: unknown): value is NonNullable<ManagedThreadRecord["transcript"]> {
  return isObject(value) && typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count > 0 &&
    typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest);
}

function parseRecord(value: unknown, key: string): StoredRecord {
  if (!isObject(value)) fail("invalid_store", "ownership store contains a malformed record");
  const record = value;
  const validUpstream = record.upstream === null || (
    isObject(record.upstream) &&
    validText(record.upstream.sessionId, 512) &&
    validText(record.upstream.conversationId, 512)
  );
  if (
    "callerId" in record || !validText(record.threadId, 512) ||
    !validText(record.profile, 128) || !validText(record.backend, 256) ||
    !validText(record.model, 256) || !Number.isFinite(record.createdAt) ||
    !Number.isFinite(record.updatedAt) || !isState(record.state) ||
    typeof record.inFlight !== "boolean" || !validUpstream ||
    (record.workerThreadId !== undefined && !validText(record.workerThreadId, 256)) ||
    (record.transcript !== undefined && !validTranscript(record.transcript)) ||
    threadKey(record.threadId) !== key ||
    (record.state === "dispatching" && (!record.inFlight || record.upstream === null)) ||
    ((record.state === "unavailable" || record.state === "closed") && record.inFlight) ||
    (record.state === "bound" && record.upstream === null)
  ) {
    fail("invalid_store", "ownership store contains an invalid record");
  }
  return {
    threadId: record.threadId,
    profile: record.profile,
    backend: record.backend,
    model: record.model,
    createdAt: record.createdAt as number,
    updatedAt: record.updatedAt as number,
    state: record.state,
    inFlight: record.inFlight,
    upstream: descriptorCopy(record.upstream as ManagedThreadUpstreamDescriptor | null),
    ...(typeof record.workerThreadId === "string" ? { workerThreadId: record.workerThreadId } : {}),
    ...(validTranscript(record.transcript) ? { transcript: record.transcript } : {}),
  };
}

function parseDocument(text: string): Map<string, StoredRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("invalid_store", "ownership store is not valid JSON");
  }
  if (isObject(parsed) && parsed.version === 1) {
    fail("invalid_store", "ownership store version 1 uses caller-keyed threads; back up the state and migrate explicitly before restarting");
  }
  if (!isObject(parsed) || parsed.version !== FORMAT_VERSION || !isObject(parsed.records)) {
    return fail("invalid_store", "ownership store has an unsupported format");
  }
  const records = new Map<string, StoredRecord>();
  for (const [key, value] of Object.entries(parsed.records)) {
    if (!/^[a-f0-9]{64}$/.test(key)) fail("invalid_store", "ownership store has an invalid key");
    records.set(key, parseRecord(value, key));
  }
  return records;
}

/**
 * Durable, single-writer thread ownership ledger. Records are retained
 * indefinitely: close/unavailable never frees an ID for reuse. A dispatch that
 * was in progress at process restart becomes unavailable rather than being
 * reseeded. The lock is intentionally not auto-recovered; after a crash an
 * operator must verify the old writer is gone before removing a stale lock.
 */
export class ManagedThreadOwnershipStore {
  private records: Map<string, StoredRecord>;
  private lockFd: number;
  private closed = false;
  private poisoned = false;

  private constructor(
    private readonly filePath: string,
    private readonly lockPath: string,
    lockFd: number,
    records: Map<string, StoredRecord>,
  ) {
    this.lockFd = lockFd;
    this.records = records;
  }

  static open(filePath: string): ManagedThreadOwnershipStore {
    const absolutePath = resolve(filePath);
    const directory = dirname(absolutePath);
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const directoryStat = lstatSync(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || (directoryStat.mode & 0o077) !== 0) {
        fail("store_insecure", "ownership store directory must be a private, non-symlink directory");
      }
    } catch (error) {
      if (error instanceof ManagedThreadOwnershipError) throw error;
      fail("store_unavailable", "could not prepare ownership store directory");
    }

    const lockPath = `${absolutePath}.lock`;
    let lockFd: number | undefined;
    try {
      lockFd = openSync(lockPath, "wx", 0o600);
      writeFileSync(lockFd, `${process.pid}\n`);
      fsyncSync(lockFd);
    } catch (error) {
      if (lockFd !== undefined) {
        try { closeSync(lockFd); } catch { /* preserve the acquisition error */ }
        try { unlinkSync(lockPath); } catch { /* remove only the lock created by this attempt */ }
      }
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        fail("store_locked", "ownership store already has an authoritative writer");
      }
      fail("store_unavailable", "could not acquire ownership store lock");
    }
    const acquiredLockFd = lockFd;
    if (acquiredLockFd === undefined) fail("store_unavailable", "could not acquire ownership store lock");

    try {
      let records = new Map<string, StoredRecord>();
      if (existsSync(absolutePath)) {
        const stateStat = lstatSync(absolutePath);
        if (!stateStat.isFile() || stateStat.isSymbolicLink() || (stateStat.mode & 0o077) !== 0) {
          fail("store_insecure", "ownership state must be a private, regular file");
        }
        records = parseDocument(readFileSync(absolutePath, "utf8"));
      }
      const store = new ManagedThreadOwnershipStore(absolutePath, lockPath, acquiredLockFd, records);
      let recovered = false;
      for (const [key, record] of records) {
        if (record.state === "dispatching") {
          records.set(key, { ...record, state: "unavailable", inFlight: false, updatedAt: Date.now() });
          recovered = true;
        } else if (record.inFlight) {
          records.set(key, { ...record, inFlight: false });
          recovered = true;
        }
      }
      store.records = records;
      if (recovered) store.persist(records);
      return store;
    } catch (error) {
      closeSync(lockFd);
      try { unlinkSync(lockPath); } catch { /* preserve the original error */ }
      if (error instanceof ManagedThreadOwnershipError) throw error;
      fail("store_unavailable", "could not load ownership state");
    }
  }

  listAll(): ManagedThreadRecord[] {
    this.assertOpen();
    return [...this.records.values()].map(recordCopy);
  }

  lookup(threadId: string): ManagedThreadRecord | null {
    this.assertOpen();
    validateThreadId(threadId);
    const record = this.records.get(threadKey(threadId));
    return record ? recordCopy(record) : null;
  }

  /** Resolve a callback only against an already bound upstream conversation. */
  lookupConversation(conversationId: string): ManagedThreadRecord | null {
    this.assertOpen();
    const matches = [...this.records.values()].filter(record =>
      record.upstream?.conversationId === conversationId &&
      (record.state === "bound" || record.state === "dispatching"),
    );
    return matches.length === 1 ? recordCopy(matches[0]) : null;
  }

  /** Atomically reserves an owner and admission slot before a worker is called. */
  reserve(input: ManagedThreadInput): ManagedThreadRecord {
    this.assertOpen();
    validateInput(input);
    const key = threadKey(input.threadId);
    const existing = this.records.get(key);
    const now = input.now ?? Date.now();
    if (!existing) {
      const created: StoredRecord = {
        threadId: input.threadId,
        profile: input.profile,
        backend: input.backend,
        model: input.model,
        createdAt: now,
        updatedAt: now,
        state: "reserved",
        inFlight: true,
        upstream: null,
      };
      const next = new Map(this.records);
      next.set(key, created);
      this.commit(next);
      return recordCopy(created);
    }
    if (existing.profile !== input.profile) fail("profile_conflict", "thread profile is immutable");
    if (existing.backend !== input.backend) fail("backend_conflict", "thread backend is immutable");
    if (existing.model !== input.model) fail("model_conflict", "thread model is immutable");
    if (existing.state === "unavailable") fail("thread_unavailable", "thread owner is unavailable");
    if (existing.state === "closed") fail("thread_closed", "thread is closed");
    if (existing.inFlight) fail("turn_in_flight", "thread already has an in-flight turn");

    const updated: StoredRecord = { ...existing, updatedAt: now, inFlight: true };
    const next = new Map(this.records);
    next.set(key, updated);
    this.commit(next);
    return recordCopy(updated);
  }

  /** Record the actual worker session IDs before the first upstream dispatch. */
  setUpstreamDescriptor(
    threadId: string,
    descriptor: ManagedThreadUpstreamDescriptor,
  ): ManagedThreadRecord {
    this.assertOpen();
    validateThreadId(threadId);
    if (
      !isObject(descriptor) || !validText(descriptor.sessionId, 512) ||
      !validText(descriptor.conversationId, 512)
    ) fail("invalid_input", "upstream session and conversation IDs are required");
    const key = threadKey(threadId);
    const record = this.requireRecord(key);
    if (record.state === "unavailable") fail("thread_unavailable");
    if (record.state === "closed") fail("thread_closed");
    if (record.state !== "reserved" && record.state !== "bound") fail("invalid_transition");
    if (record.upstream) {
      if (record.upstream.sessionId !== descriptor.sessionId || record.upstream.conversationId !== descriptor.conversationId) {
        fail("descriptor_conflict", "upstream session identity is immutable");
      }
      return recordCopy(record);
    }
    if (record.state !== "reserved") fail("descriptor_required");
    const nextRecord: StoredRecord = {
      ...record,
      upstream: descriptorCopy(descriptor),
      updatedAt: Date.now(),
    };
    const next = new Map(this.records);
    next.set(key, nextRecord);
    this.commit(next);
    return recordCopy(nextRecord);
  }

  /** Persist the point after which delivery may have reached the worker/upstream. */
  beginDispatch(threadId: string, handoff?: { profile: string; workerThreadId: string; upstream: ManagedThreadUpstreamDescriptor }): ManagedThreadRecord {
    this.assertOpen();
    validateThreadId(threadId);
    const key = threadKey(threadId);
    const record = this.requireRecord(key);
    if (record.state === "unavailable") fail("thread_unavailable");
    if (record.state === "closed") fail("thread_closed");
    if (!record.inFlight) fail("invalid_transition", "thread has no reserved turn");
    if (record.state !== "reserved" && record.state !== "bound") fail("invalid_transition");
    if (!record.upstream) fail("descriptor_required", "worker session identity must be recorded before dispatch");
    if (handoff && (record.state !== "bound" || !record.transcript || handoff.profile === record.profile ||
      !validText(handoff.profile, 128) || !validText(handoff.workerThreadId, 256) ||
      !validText(handoff.upstream.sessionId, 512) || !validText(handoff.upstream.conversationId, 512))) fail("invalid_transition");
    const nextRecord: StoredRecord = {
      ...record,
      ...(handoff ? { profile: handoff.profile, workerThreadId: handoff.workerThreadId, upstream: descriptorCopy(handoff.upstream) } : {}),
      state: "dispatching",
      inFlight: true,
      updatedAt: Date.now(),
    };
    const next = new Map(this.records);
    next.set(key, nextRecord);
    this.commit(next);
    return recordCopy(nextRecord);
  }

  /** Mark a successfully finalized turn as bound to its immutable upstream IDs. */
  completeTurn(threadId: string, now = Date.now(), transcript?: ManagedThreadRecord["transcript"]): ManagedThreadRecord {
    this.assertOpen();
    validateThreadId(threadId);
    validateTimestamp(now);
    const key = threadKey(threadId);
    const record = this.requireRecord(key);
    if (record.state !== "dispatching" || !record.inFlight || !record.upstream) fail("invalid_transition");
    if (transcript && !validTranscript(transcript)) fail("invalid_input");
    const nextRecord: StoredRecord = { ...record, state: "bound", inFlight: false, updatedAt: now, transcript: transcript && { ...transcript } };
    const next = new Map(this.records);
    next.set(key, nextRecord);
    this.commit(next);
    return recordCopy(nextRecord);
  }

  /**
   * Release a turn only when dispatch is known not to have started. A fresh
   * reservation is deleted; an established owner remains pinned for retry.
   */
  releaseBeforeDispatch(threadId: string, now = Date.now()): boolean {
    this.assertOpen();
    validateThreadId(threadId);
    validateTimestamp(now);
    const key = threadKey(threadId);
    const record = this.requireRecord(key);
    if (record.state === "dispatching") fail("dispatch_started", "dispatch may have reached the worker");
    if (!record.inFlight || (record.state !== "reserved" && record.state !== "bound")) fail("invalid_transition");
    const next = new Map(this.records);
    if (record.state === "reserved") {
      next.delete(key);
    } else {
      next.set(key, { ...record, inFlight: false, updatedAt: now });
    }
    this.commit(next);
    return true;
  }

  /** Preserve the owner and forbid reseeding after uncertain delivery or loss. */
  markUnavailable(threadId: string, now = Date.now()): ManagedThreadRecord {
    this.assertOpen();
    validateThreadId(threadId);
    validateTimestamp(now);
    const key = threadKey(threadId);
    const record = this.requireRecord(key);
    if (record.state === "closed") fail("thread_closed");
    const nextRecord: StoredRecord = { ...record, state: "unavailable", inFlight: false, updatedAt: now };
    const next = new Map(this.records);
    next.set(key, nextRecord);
    this.commit(next);
    return recordCopy(nextRecord);
  }

  /** Retain a terminal tombstone; a closed client thread ID can never be reused. */
  close(threadId: string, now = Date.now()): ManagedThreadRecord {
    this.assertOpen();
    validateThreadId(threadId);
    validateTimestamp(now);
    const key = threadKey(threadId);
    const record = this.requireRecord(key);
    if (record.inFlight) fail("turn_in_flight", "cannot close a thread with an active turn");
    if (record.state === "closed") return recordCopy(record);
    const nextRecord: StoredRecord = { ...record, state: "closed", inFlight: false, updatedAt: now };
    const next = new Map(this.records);
    next.set(key, nextRecord);
    this.commit(next);
    return recordCopy(nextRecord);
  }

  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    try { closeSync(this.lockFd); } finally {
      try { unlinkSync(this.lockPath); } catch { /* lock cleanup is best-effort after close */ }
    }
  }

  private requireRecord(key: string): StoredRecord {
    const record = this.records.get(key);
    if (!record) fail("thread_not_found", "thread reservation does not exist");
    return record;
  }

  private assertOpen(): void {
    if (this.closed || this.poisoned) fail("store_unavailable", "ownership store is not writable");
  }

  private commit(next: Map<string, StoredRecord>): void {
    try {
      this.persist(next);
      this.records = next;
    } catch {
      this.poisoned = true;
      fail("store_unavailable", "could not durably update ownership state");
    }
  }

  private persist(records: Map<string, StoredRecord>): void {
    const document: StoreDocument = { version: FORMAT_VERSION, records: Object.fromEntries(records) };
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temporaryPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify(document));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporaryPath, this.filePath);
      const directoryFd = openSync(dirname(this.filePath), "r");
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporaryPath); } catch { /* renamed or never created */ }
    }
  }
}
