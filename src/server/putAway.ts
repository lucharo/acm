// The file of passages put away from a document (#98): `draft.put-away.md` beside `draft.md`.

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { awayEntry, awayFileStart, readAwayFile, type Passage } from "../lib/putAway";
import { realpathOr } from "./asset";
import { documentUpdateLockPath, withFileUpdateLock } from "./fileLock";

/** Beside the file itself, so a link to it leads to the same passages. `draft.markdown` keeps
 *  its ending in the name: `draft.md` may be there too. */
export function awayPath(docPath: string): string {
  const file = realpathOr(docPath);
  return join(dirname(file), `${basename(file).replace(/\.md$/i, "")}.put-away.md`);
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

/** One change of the file at a time, also by another editor on the same document. */
const alone = (docPath: string, change: () => Promise<void>) =>
  withFileUpdateLock(documentUpdateLockPath(awayPath(docPath)), `passages put away from ${docPath}`, change);

/** The passages put away from `docPath`, the latest first. */
export async function readAway(docPath: string): Promise<Passage[]> {
  return readAwayFile(await read(docPath)).map(({ passage }) => passage).reverse();
}

/** Put away again before the file let go of it, it stays as it is there, from now on. */
export function addAway(docPath: string, passage: Passage): Promise<void> {
  return alone(docPath, async () => {
    const file = await read(docPath);
    const there = readAwayFile(file).find((one) => one.passage.id === passage.id);
    if (there) {
      const entry = file.slice(there.from, there.to).replace(JSON.stringify(there.passage.at), () => JSON.stringify(passage.at));
      return write(docPath, file.slice(0, there.from) + entry + file.slice(there.to));
    }
    const start = file.trim() ? file.replace(/\n*$/, "\n") : awayFileStart(basename(docPath));
    await write(docPath, start + awayEntry(passage));
  });
}

/** Everything else a person wrote in the file stays. Without any of that, it goes with its
 *  last passage. With `text`, only the passage that still says that goes: one that was written
 *  in meanwhile is nowhere else. */
export function removeAway(docPath: string, id: string, text?: string): Promise<void> {
  return alone(docPath, async () => {
    const file = await read(docPath);
    const entry = readAwayFile(file).find((one) => one.passage.id === id);
    if (!entry || (text !== undefined && entry.passage.text !== text)) return;
    const left = file.slice(0, entry.from) + file.slice(entry.to);
    if (left.replace(/\r\n/g, "\n").trim() === awayFileStart(basename(docPath)).trim()) await rm(awayPath(docPath), { force: true });
    else await write(docPath, left);
  });
}
