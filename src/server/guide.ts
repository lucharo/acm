// The guided review of a document (#96), in `.acm/guide/<doc>.json` beside it: `acm guide`
// writes it whether or not an editor is open, and the editor reads it.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseGuide, type Guide } from "../lib/guide";
import { realpathOr } from "./asset";
import { selfIgnoreAcmDir } from "./history";

/** Beside the file itself, so a link to it leads to the same guide. */
export function guidePath(docPath: string): string {
  const file = realpathOr(docPath);
  return join(dirname(file), ".acm", "guide", `${basename(file)}.json`);
}

/** The document's guide, or null when it has none that can be read. */
export async function readGuide(docPath: string): Promise<Guide | null> {
  try {
    return parseGuide(JSON.parse(await readFile(guidePath(docPath), "utf8")));
  } catch {
    return null;
  }
}

/** Keep `guide` as the document's, or none with null. */
export async function writeGuide(docPath: string, guide: Guide | null): Promise<void> {
  const path = guidePath(docPath);
  if (!guide) return rm(path, { force: true });
  await mkdir(dirname(path), { recursive: true });
  selfIgnoreAcmDir(dirname(dirname(path)));
  // An editor never reads half of it, and two written at once do not share a file.
  const part = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(part, `${JSON.stringify(guide, null, 2)}\n`);
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
}
