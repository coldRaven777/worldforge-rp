export interface ConnectionTestKeys {
  openRouterApiKey?: string;
  nanoGptApiKey?: string;
  graydientApiKey?: string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isTrustedLocalOrigin(origin: unknown, host: unknown): boolean {
  if (typeof host !== "string" || !host.trim()) return false;
  let requestUrl: URL;
  try {
    requestUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (requestUrl.username || requestUrl.password) return false;
  if (!LOOPBACK_HOSTNAMES.has(requestUrl.hostname.toLowerCase())) return false;
  if (origin === undefined) return true;
  if (typeof origin !== "string" || !origin.trim()) return false;
  try {
    const originUrl = new URL(origin);
    return originUrl.protocol === "http:"
      && !originUrl.username
      && !originUrl.password
      && originUrl.host.toLowerCase() === requestUrl.host.toLowerCase();
  } catch {
    return false;
  }
}

export function cooldownRemainingMs(lastTestAt: number, now: number, cooldownMs: number): number {
  return Math.max(0, cooldownMs - (now - lastTestAt));
}

export function resolveConnectionTestKey(
  provider: string,
  suppliedKey: unknown,
  configuredKeys: ConnectionTestKeys
): string {
  if (typeof suppliedKey === "string" && suppliedKey.trim() && suppliedKey.trim() !== "•••SET•••") {
    return suppliedKey.trim();
  }

  switch (provider.toLowerCase()) {
    case "openrouter":
      return configuredKeys.openRouterApiKey?.trim() ?? "";
    case "nanogpt":
      return configuredKeys.nanoGptApiKey?.trim() ?? "";
    case "graydient":
      return configuredKeys.graydientApiKey?.trim() ?? "";
    default:
      return "";
  }
}
