import { afterEach, describe, expect, it } from "vitest";
import { authorizeAdmin } from "./admin-access.js";

describe("authorizeAdmin", () => {
  afterEach(() => { delete process.env.M365_ROLE; });

  it("permits unauthenticated localhost reads, regardless of obsolete credentials", () => {
    expect(authorizeAdmin({ remoteAddress: "127.0.0.1", host: "localhost:4141", origin: null })).toEqual({ kind: "allow" });
    expect(authorizeAdmin({ remoteAddress: "::1", host: "[::1]:4141", origin: "http://[::1]:4141" })).toEqual({ kind: "allow" });
    expect(authorizeAdmin({ remoteAddress: "::ffff:127.0.0.1", host: "127.0.0.1:4141", origin: null })).toEqual({ kind: "allow" });
  });

  it("denies non-loopback peers, DNS-rebinding hosts and cross-origin browser reads", () => {
    for (const input of [
      { remoteAddress: "192.0.2.1", host: "localhost:4141", origin: null },
      { remoteAddress: "127.0.0.1", host: "attacker.example:4141", origin: null },
      { remoteAddress: "127.0.0.1", host: "localhost:4141", origin: "http://attacker.example" },
      { remoteAddress: "127.0.0.1", host: "localhost:4141", origin: "null" },
    ]) expect(authorizeAdmin(input)).toMatchObject({ kind: "deny", status: 403 });
  });

  it("does not expose diagnostics on workers", () => {
    process.env.M365_ROLE = "worker";
    expect(authorizeAdmin({ remoteAddress: "127.0.0.1", host: "localhost:4142", origin: null }))
      .toMatchObject({ kind: "deny", status: 404 });
  });
});
