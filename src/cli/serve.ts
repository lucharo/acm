// ── acm serve (ADR-0007) ──────────────────────────────────────────────────────
// One document behind an identity-aware proxy. The proxy signs people in; ACM
// reads who each request is from and refuses any request without one. What the
// platform hands over (a port in $PORT) is honoured, so the same command runs on
// Cloud Run, a VM or a container behind oauth2-proxy.

import { parseAllowedHosts } from "../server/http";
import { headerIdentity, iapIdentity, type ProxyIdentity } from "../server/proxyIdentity";
import type { ServeInvocation } from "./invocation";

export const DEFAULT_SERVE_PORT = 8080;

export interface ServeOptions {
  port: number;
  hostname: string;
  allowedHosts: string[];
  proxyIdentity: ProxyIdentity;
  /** Any forwarded Host is accepted (signed IAP identity, no hosts named). */
  acceptAnyHost: boolean;
  /** One line saying how people are identified, for the startup message. */
  identityLine: string;
}

/** The listening port: --port, else the platform's $PORT, else 8080. */
export function servePort(flag: number | undefined, env: string | undefined): number | { error: string } {
  if (flag !== undefined) return flag;
  const raw = env?.trim();
  if (!raw) return DEFAULT_SERVE_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    return { error: `acm serve: $PORT must be an integer from 0 to 65535 (got ${JSON.stringify(raw)})` };
  }
  return port;
}

export function resolveServeOptions(
  invocation: ServeInvocation,
  env: Record<string, string | undefined>,
): ServeOptions | { error: string } {
  const port = servePort(invocation.port, env.PORT);
  if (typeof port !== "number") return port;
  const allowedHosts = parseAllowedHosts(invocation.allowHosts ?? []);
  if (invocation.iapAudience) {
    return {
      port,
      hostname: invocation.bind ?? "0.0.0.0",
      allowedHosts,
      proxyIdentity: iapIdentity({ audience: invocation.iapAudience }),
      acceptAnyHost: allowedHosts.length === 0,
      identityLine: `people: verified by Google Cloud IAP (audience ${invocation.iapAudience})`,
    };
  }
  const header = invocation.userHeader!;
  return {
    port,
    hostname: invocation.bind ?? "0.0.0.0",
    allowedHosts,
    proxyIdentity: headerIdentity(header),
    acceptAnyHost: false,
    identityLine: `people: taken from the ${header} header (keep this port reachable through the proxy only)`,
  };
}
