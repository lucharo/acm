#!/usr/bin/env bun
// Points Formula/acm.rb at a new release: rewrites the release tag in each
// asset url and the sha256 under it from that release's SHA256SUMS.
//
//   bun run scripts/update-formula.ts <version> <SHA256SUMS> [formula]
//
// The release workflow runs it after publishing, then commits the result.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const FORMULA_ASSETS = ["acm-darwin-arm64", "acm-darwin-x64", "acm-linux-x64"] as const;

export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
    if (match) sums.set(match[2], match[1]);
  }
  return sums;
}

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export function updateFormula(formula: string, version: string, sums: Map<string, string>): string {
  const bare = version.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(bare)) throw new Error(`not a release version: ${version}`);
  // A late or rerun job for an older release must not move Homebrew backwards.
  const current = formula.match(/releases\/download\/v(\d+\.\d+\.\d+)\//)?.[1];
  if (current && compareVersions(bare, current) < 0) return formula;
  let out = formula;
  for (const asset of FORMULA_ASSETS) {
    const sha = sums.get(asset);
    if (!sha) throw new Error(`SHA256SUMS does not list ${asset}`);
    // Global: one asset can back more than one block (acm-linux-x64 serves
    // Linux on_intel and on_arm).
    const pattern = new RegExp(
      `(url "https://github\\.com/lucharo/acm/releases/download/)v[^/"]+(/${asset}"\\n\\s*sha256 ")[0-9a-f]{64}(")`,
      "g",
    );
    if (!out.match(pattern)) throw new Error(`the formula has no url and sha256 pair for ${asset}`);
    out = out.replace(pattern, `$1v${bare}$2${sha}$3`);
  }
  // A block whose asset is not in FORMULA_ASSETS would keep the old release.
  const stale = [...out.matchAll(/releases\/download\/(v[^/"]+)\/([^"]+)"/g)].find((m) => m[1] !== `v${bare}`);
  if (stale) throw new Error(`the formula's url for ${stale[2]} was not rewritten`);
  return out;
}

if (import.meta.main) {
  const [version, sumsPath, formulaArg] = process.argv.slice(2);
  if (!version || !sumsPath) {
    console.error("usage: bun run scripts/update-formula.ts <version> <SHA256SUMS> [formula]");
    process.exit(2);
  }
  const formulaPath = resolve(formulaArg ?? resolve(import.meta.dir, "..", "Formula", "acm.rb"));
  const updated = updateFormula(
    readFileSync(formulaPath, "utf8"),
    version,
    parseSums(readFileSync(sumsPath, "utf8")),
  );
  writeFileSync(formulaPath, updated);
  const named = updated.match(/releases\/download\/(v[^/]+)\//)?.[1];
  console.log(`${formulaPath} points at ${named}${named === `v${version.replace(/^v/, "")}` ? "" : ` (kept: ${version} is older)`}`);
}
