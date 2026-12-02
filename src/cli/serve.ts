// ── acm serve (ADR-0007) ──────────────────────────────────────────────────────
// One document behind an identity-aware proxy. The proxy signs people in; ACM
// reads who each request is from and refuses any request without one. What the
// platform hands over (a port in $PORT) is honoured, so the same command runs on
// a laptop behind a Cloudflare tunnel, on Cloud Run behind IAP, or in a container
// behind oauth2-proxy.

import { parseAllowedHosts } from "../server/http";
import {
  cloudflareAccessIdentity,
  headerIdentity,
  iapIdentity,
  isCloudflareTeam,
  type ProxyIdentity,
} from "../server/proxyIdentity";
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
  const hostname = invocation.bind ?? "0.0.0.0";
  // A signed identity proves the request came through the proxy, so any Host it
  // forwards is fine; a plain header keeps the named hosts (the parser requires them).
  const signed = { port, hostname, allowedHosts, acceptAnyHost: allowedHosts.length === 0 };
  if (invocation.auth === "cloudflare") {
    if (!isCloudflareTeam(invocation.team!)) {
      return { error: `acm serve: --team must be the <team> of <team>.cloudflareaccess.com (got ${JSON.stringify(invocation.team)})` };
    }
    return {
      ...signed,
      proxyIdentity: cloudflareAccessIdentity({
        team: invocation.team!,
        audience: invocation.audience!,
        agents: new Map(invocation.agents ?? []),
      }),
      identityLine: `people: verified by Cloudflare Access (${invocation.team}.cloudflareaccess.com)`,
    };
  }
  if (invocation.auth === "iap") {
    return {
      ...signed,
      proxyIdentity: iapIdentity({ audience: invocation.audience! }),
      identityLine: `people: verified by Google Cloud IAP (audience ${invocation.audience})`,
    };
  }
  const header = invocation.userHeader!;
  return {
    port,
    hostname,
    allowedHosts,
    acceptAnyHost: false,
    proxyIdentity: headerIdentity(header),
    identityLine: `people: taken from the ${header} header (keep this port reachable through the proxy only)`,
  };
}
