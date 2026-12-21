import { describe, it, expect } from "vitest";
import { clientSessionIdentity, clientSessionKey, SESSION_KEY_MAX_LENGTH } from "./client-identity.js";

/** An env with the headers on (the default), unless a test turns them off. */
const ON: Record<string, string | undefined> = {};

describe("clientSessionIdentity precedence", () => {
  it("reads each session-affinity header alone", () => {
    for (const name of ["x-session-affinity", "session_id", "session-id", "x-session-id", "x-conversation-id"]) {
      const id = clientSessionIdentity(new Headers({ [name]: "sid" }), undefined, ON);
      expect(id).toEqual({ key: "sid", source: `header:${name}` });
    }
  });

  it("prefers x-session-affinity over the later headers", () => {
    const headers = new Headers({ "x-session-affinity": "a", session_id: "b", "x-conversation-id": "c" });
    expect(clientSessionIdentity(headers, undefined, ON).key).toBe("a");
  });

  it("lets a header beat the body's prompt_cache_key", () => {
    const id = clientSessionIdentity(new Headers({ "x-session-affinity": "hdr" }), { prompt_cache_key: "body" }, ON);
    expect(id).toEqual({ key: "hdr", source: "header:x-session-affinity" });
  });

  it("falls to prompt_cache_key, then user, when no header is set", () => {
    expect(clientSessionIdentity(new Headers(), { prompt_cache_key: "p", user: "u" }, ON)).toEqual({ key: "p", source: "body:prompt_cache_key" });
    expect(clientSessionIdentity(new Headers(), { user: "u" }, ON)).toEqual({ key: "u", source: "body:user" });
    expect(clientSessionIdentity(new Headers(), {}, ON)).toEqual({ key: undefined, source: "none" });
  });
});

describe("x-client-request-id", () => {
  it("is ignored on its own (a per-request id, not a session id)", () => {
    const id = clientSessionIdentity(new Headers({ "x-client-request-id": "req-123" }), { prompt_cache_key: "p" }, ON);
    expect(id).toEqual({ key: "p", source: "body:prompt_cache_key" });
  });

  it("is used when it echoes a session-affinity header (that header already wins)", () => {
    const headers = new Headers({ "x-session-affinity": "sid", "x-client-request-id": "sid" });
    expect(clientSessionIdentity(headers, undefined, ON)).toEqual({ key: "sid", source: "header:x-session-affinity" });
  });
});

describe("whitespace and empty values", () => {
  it("trims a header value", () => {
    expect(clientSessionKey(new Headers({ "x-session-affinity": "  sid  " }), undefined, ON)).toBe("sid");
  });

  it("skips an empty or whitespace-only header and reads the next source", () => {
    expect(clientSessionIdentity(new Headers({ "x-session-affinity": "   " }), { user: "u" }, ON)).toEqual({ key: "u", source: "body:user" });
  });

  it("trims and skips empty body values", () => {
    expect(clientSessionKey(new Headers(), { prompt_cache_key: "  p  " }, ON)).toBe("p");
    expect(clientSessionIdentity(new Headers(), { prompt_cache_key: "   ", user: "u" }, ON)).toEqual({ key: "u", source: "body:user" });
  });
});

describe("length cap", () => {
  it("caps a key at SESSION_KEY_MAX_LENGTH characters", () => {
    const long = "x".repeat(SESSION_KEY_MAX_LENGTH + 50);
    expect(clientSessionKey(new Headers({ "x-session-affinity": long }), undefined, ON)).toHaveLength(SESSION_KEY_MAX_LENGTH);
  });
});

describe("M365_CLIENT_SESSION_HEADERS=0", () => {
  const OFF = { M365_CLIENT_SESSION_HEADERS: "0" };
  it("skips the headers and reads only the body", () => {
    const headers = new Headers({ "x-session-affinity": "hdr" });
    expect(clientSessionIdentity(headers, { prompt_cache_key: "body" }, OFF)).toEqual({ key: "body", source: "body:prompt_cache_key" });
    expect(clientSessionIdentity(headers, {}, OFF)).toEqual({ key: undefined, source: "none" });
  });
});

describe("Node header record (Nitro)", () => {
  it("reads a lowercased IncomingHttpHeaders object, array value first", () => {
    expect(clientSessionKey({ "x-session-affinity": "sid" }, undefined, ON)).toBe("sid");
    expect(clientSessionKey({ "x-session-affinity": ["a", "b"] }, undefined, ON)).toBe("a");
  });
});
