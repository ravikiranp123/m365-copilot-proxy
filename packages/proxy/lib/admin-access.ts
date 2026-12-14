export type AdminAccessDecision =
  | { kind: "allow" }
  | { kind: "deny"; status: 403 | 404; message: string };

function loopbackHost(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

export function authorizeAdmin(input: {
  remoteAddress: string | undefined;
  host: string | null;
  origin: string | null;
}): AdminAccessDecision {
  if (process.env.M365_ROLE === "worker") {
    return { kind: "deny", status: 404, message: "Admin diagnostics are unavailable." };
  }
  if (!(["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(input.remoteAddress ?? "")) ||
      !input.host || !loopbackHost(input.host)) {
    return { kind: "deny", status: 403, message: "Admin diagnostics require a localhost connection." };
  }
  if (input.origin !== null) {
    try {
      const origin = new URL(input.origin);
      if ((origin.protocol !== "http:" && origin.protocol !== "https:") ||
          origin.host.toLowerCase() !== input.host.toLowerCase() ||
          !loopbackHost(origin.host) || origin.origin !== input.origin) {
        return { kind: "deny", status: 403, message: "Admin diagnostics require the same origin." };
      }
    } catch {
      return { kind: "deny", status: 403, message: "Admin diagnostics require the same origin." };
    }
  }
  return { kind: "allow" };
}
