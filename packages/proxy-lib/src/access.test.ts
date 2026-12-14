import { describe, expect, it } from "vitest";
import { checkAccess, corsHeaders, corsPolicy, type AccessRequest } from "./access.js";

const req = (over: Partial<AccessRequest> = {}): AccessRequest => ({ origin: null, ...over });

describe("corsPolicy", () => {
  it("is closed by default", () => {
    expect(corsPolicy(undefined)).toEqual({ kind: "none" });
    expect(corsPolicy(" , ")).toEqual({ kind: "none" });
  });
  it("reads * and lists, ignoring trailing slashes", () => {
    expect(corsPolicy("*")).toEqual({ kind: "any" });
    const p = corsPolicy("http://localhost:3000/, https://app.example");
    expect(p.kind === "list" && [...p.origins]).toEqual(["http://localhost:3000", "https://app.example"]);
  });
});

describe("corsHeaders", () => {
  it("sends none by default or without an Origin", () => {
    expect(corsHeaders(corsPolicy(undefined), "https://evil.example")).toEqual({});
    expect(corsHeaders(corsPolicy("*"), null)).toEqual({});
  });
  it("echoes a listed origin and varies on it", () => {
    const h = corsHeaders(corsPolicy("https://app.example"), "https://app.example");
    expect(h["Access-Control-Allow-Origin"]).toBe("https://app.example");
    expect(h.Vary).toBe("Origin");
    expect(corsHeaders(corsPolicy("https://app.example"), "https://other.example")).toEqual({});
  });
  it("keeps the old wildcard behaviour with *", () => {
    expect(corsHeaders(corsPolicy("*"), "https://x.example")["Access-Control-Allow-Origin"]).toBe("*");
  });
  it("allows the methods and thread header required by clients", () => {
    const headers = corsHeaders(corsPolicy("http://localhost:4140"), "http://localhost:4140");
    expect(headers["Access-Control-Allow-Methods"]).toContain("PATCH");
    expect(headers["Access-Control-Allow-Methods"]).toContain("DELETE");
    expect(headers["Access-Control-Allow-Headers"]).toContain("x-m365-thread-id");
    expect(headers["Access-Control-Allow-Headers"]).not.toContain("Authorization");
    expect(headers["Access-Control-Allow-Headers"]).not.toContain("x-api-key");
  });
});

describe("checkAccess", () => {
  it("allows requests without an Origin", () => {
    expect(checkAccess(req(), corsPolicy(undefined))).toEqual({ kind: "allow" });
  });
  it("refuses unexpected browser origins, including DNS-rebound localhost ones", () => {
    for (const origin of ["https://evil.example", "http://rebind.example:4141"]) {
      expect(checkAccess(req({ origin }), corsPolicy(undefined))).toMatchObject({ kind: "deny", status: 403 });
    }
  });
  it("allows a listed Origin", () => {
    expect(checkAccess(req({ origin: "https://app.example" }), corsPolicy("https://app.example")))
      .toEqual({ kind: "allow" });
  });
});
