// The guided review of a document (#96), in `.acm/guide/<doc>.json` beside it: `acm guide`
// writes it whether or not an editor is open, and the editor reads it.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseGuide, type Guide } from "../lib/guide";
import { selfIgnoreAcmDir } from "./history";

export function guidePath(docPath: string): string {
  return join(dirname(docPath), ".acm", "guide", `${basename(docPath)}.json`);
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
  selfIgnoreAcmDir(join(dirname(docPath), ".acm"));
  await writeFile(`${path}.tmp`, `${JSON.stringify(guide, null, 2)}\n`);
  await rename(`${path}.tmp`, path); // an editor never reads half of it
}
