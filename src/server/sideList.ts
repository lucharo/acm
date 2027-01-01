// What the list beside an open document shows: the project it is in, and all that holds.

import { documentId, sameDocument } from "./frontDoor";
import { projectPaths, readProject, sourceFile } from "./projects";

export interface SideItem {
  title: string;
  /** Where it opens, or null when the file has gone. */
  url: string | null;
  path?: string;
  current?: boolean;
}

export interface SideList {
  name: string;
  folder: string;
  documents: (SideItem & { words: number; agent: boolean })[];
  sources: (SideItem & { why: string; from: string })[];
  notes: SideItem[];
}

const siteOf = (url: string) => (URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : "");
const byTitle = (a: SideItem, b: SideItem) => a.title.localeCompare(b.title, undefined, { numeric: true });

/** The list for the document at `/d/<id>/`, or null when it is in no project. In several, it
 *  is the one the person came from (`wanted`), else the first. */
export async function readSideList(id: string, listened: string[], wanted?: string): Promise<SideList | null> {
  const holding = (await projectPaths()).filter(({ paths }) => paths.some((path) => sameDocument(documentId(path), id)));
  const project = holding.find((one) => one.name === wanted) ?? holding[0];
  if (!project) return null;
  const { name, folder, documents, sources, notes } = await readProject(project.name);
  const agents = listened.map(documentId);
  const place = (path: string, title: string) => {
    const own = documentId(path);
    return { title, path, url: `/d/${own}/?${new URLSearchParams({ project: name })}`, current: sameDocument(own, id) };
  };
  return {
    name,
    folder,
    // By name, so the list keeps still while its documents are written.
    documents: documents
      .map((document) => ({
        // Drafts of one piece share a title, so the file name tells them apart.
        ...place(document.path, document.path.slice(document.path.lastIndexOf("/") + 1).replace(/\.(md|markdown)$/i, "")),
        ...(document.modifiedAt === null ? { url: null } : {}),
        words: document.words,
        agent: agents.some((agent) => sameDocument(agent, documentId(document.path))),
      }))
      .sort(byTitle),
    sources: sources.map(({ title, url, why }) =>
      url
        ? { title: title === url ? url.replace(/^https?:\/\/(www\.)?/, "") : title, url, why, from: siteOf(url) }
        : {
            title,
            url: `/api/source?${new URLSearchParams({ project: name, file: title })}`,
            why,
            from: title.includes(".") ? title.slice(title.lastIndexOf(".") + 1).toUpperCase() : "File",
          },
    ),
    notes: notes.map((note) => place(note.path, note.title)).sort(byTitle),
  };
}

/** A file from a project's `sources/`. Only a PDF or a plain picture is shown; anything
 *  else downloads, so a saved web page cannot run as part of ACM. */
export async function serveSource(project: string, name: string): Promise<Response> {
  const path = await sourceFile(project, name);
  if (!path) return new Response("Not found", { status: 404 });
  const shown = /\.(pdf|png|jpe?g|gif|webp)$/i.test(name);
  return new Response(Bun.file(path), {
    headers: {
      "Content-Disposition": `${shown ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
