// The file of passages put away from a document (#98): `draft.put-away.md` beside `draft.md`.

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { awayEntry, awayFileStart, readAwayFile, type Passage } from "../lib/putAway";
import { realpathOr } from "./asset";

/** Beside the file itself, so a link to it leads to the same passages. */
export function awayPath(docPath: string): string {
  const file = realpathOr(docPath);
  return join(dirname(file), `${basename(file).replace(/\.(?:md|markdown)$/i, "")}.put-away.md`);
}

async function read(docPath: string): Promise<string> {
  try {
    return await readFile(awayPath(docPath), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function write(docPath: string, text: string): Promise<void> {
  const path = awayPath(docPath);
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path); // nobody reads half of it
}

/** The passages put away from `docPath`, the latest first. */
export async function readAway(docPath: string): Promise<Passage[]> {
  return readAwayFile(await read(docPath)).map(({ passage }) => passage).reverse();
}

export async function addAway(docPath: string, passage: Passage): Promise<void> {
  const file = await read(docPath);
  if (readAwayFile(file).some((one) => one.passage.id === passage.id)) return;
  const start = file.trim() ? file.replace(/\n*$/, "\n") : awayFileStart(basename(docPath));
  await write(docPath, start + awayEntry(passage));
}

/** Everything else a person wrote in the file stays. Without any of that, it goes with its
 *  last passage. */
export async function removeAway(docPath: string, id: string): Promise<void> {
  const file = await read(docPath);
  const entry = readAwayFile(file).find((one) => one.passage.id === id);
  if (!entry) return;
  const left = file.slice(0, entry.from) + file.slice(entry.to);
  if (left.trim() === awayFileStart(basename(docPath)).trim()) await rm(awayPath(docPath), { force: true });
  else await write(docPath, left);
}
