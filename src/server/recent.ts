import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { readConfig, updateConfig } from "./config";
import { liveInstances } from "./instances";

const FILE = "recent-documents.json";
/** More than is shown: a page left open finds its document again by this list. One that an
 *  editor has open is kept beyond it. After a restart the oldest pages of more than this
 *  many have no address any more: they say so, and open again from their file. */
const MAX_STORED = 500;

interface StoredRecentDocument {
  path: string;
  openedAt: string;
  /** The image folder its last editor was given: the next one gets it too. */
  assetRoot?: string;
}

interface RecentDocumentStore {
  documents?: unknown;
}

export interface RecentDocument extends StoredRecentDocument {
  name: string;
}

function validDocuments(value: unknown): StoredRecentDocument[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is StoredRecentDocument =>
      !!entry &&
      typeof entry === "object" &&
      typeof (entry as StoredRecentDocument).path === "string" &&
      typeof (entry as StoredRecentDocument).openedAt === "string",
  );
}

export async function recordRecentDocument(
  documentPath: string,
  openedAt = new Date().toISOString(),
  { assetRoot, max = MAX_STORED }: { assetRoot?: string; max?: number } = {},
): Promise<boolean> {
  try {
    const path = resolve(documentPath);
    const open = new Set((await liveInstances()).map((entry) => resolve(entry.doc)));
    await updateConfig<RecentDocumentStore>(FILE, {}, (current) => {
      const documents = validDocuments(current.documents).filter(
        (entry) => resolve(entry.path) !== path,
      );
      documents.unshift({ path, openedAt, ...(assetRoot ? { assetRoot } : {}) });
      return { documents: documents.filter((entry, at) => at < max || open.has(resolve(entry.path))) };
    });
    return true;
  } catch {
    return false;
  }
}

export async function listRecentDocuments(limit = 8): Promise<RecentDocument[]> {
  const current = await readConfig<RecentDocumentStore>(FILE, {});
  return validDocuments(current.documents)
    .map((entry) => ({ ...entry, path: resolve(entry.path) }))
    .filter((entry) => existsSync(entry.path))
    .sort((a, b) => b.openedAt.localeCompare(a.openedAt))
    .slice(0, limit)
    .map((entry) => ({ ...entry, name: basename(entry.path) }));
}
