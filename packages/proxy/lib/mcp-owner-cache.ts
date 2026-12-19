const OWNER_TTL_MS = 24 * 3_600_000;
const MAX_ENTRIES = 2_000;

interface Entry {
  profile: string;
  expiresAt: number;
}

const owners = new Map<string, Entry>();

export function rememberMcpOwner(conversationId: string, profile: string, now = Date.now()): void {
  const id = conversationId.trim();
  if (!id || !profile.trim()) return;
  owners.delete(id);
  owners.set(id, { profile, expiresAt: now + OWNER_TTL_MS });
  while (owners.size > MAX_ENTRIES) {
    const oldest = owners.keys().next().value;
    if (oldest === undefined) break;
    owners.delete(oldest);
  }
}

export function lookupMcpOwner(conversationId: string, now = Date.now()): string | undefined {
  const id = conversationId.trim();
  if (!id) return undefined;
  const entry = owners.get(id);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    owners.delete(id);
    return undefined;
  }
  return entry.profile;
}

export function clearMcpOwnerCache(): void {
  owners.clear();
}
