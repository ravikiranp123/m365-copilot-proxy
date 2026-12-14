export const MANAGED_WORKER_HEALTH_TIMEOUT_MS = 1_000;

export interface ManagedWorkerHealthTarget {
  port: number;
}

export interface ManagedWorkerHealthOptions {
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

/** Verify the configured loopback worker's own public health endpoint. */
export async function refreshManagedWorkerHealth(
  target: ManagedWorkerHealthTarget,
  options: ManagedWorkerHealthOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? MANAGED_WORKER_HEALTH_TIMEOUT_MS;
  const fetcher = options.fetcher ?? fetch;
  if (!Number.isSafeInteger(target.port) || target.port < 1 || target.port > 65535 ||
      !Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(`http://127.0.0.1:${target.port}/health`, {
      method: "GET",
      signal: controller.signal,
      redirect: "error",
    });
    return response.ok && !response.redirected;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
