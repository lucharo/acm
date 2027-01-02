// ── Projects (ADR-0008) ───────────────────────────────────────────────────────
// A project groups the documents, sources and notes of one piece of writing. All of
// them are ordinary files; the only thing kept here is the grouping, in one SQLite
// file beside ACM's settings. Losing it loses no writing.
//
//   <folder>/*.md            documents
//   <folder>/sources/        links.md, one line per link and why it matters; PDFs
//   <folder>/notes/*.md      notes
//
// A project can also hold documents that live elsewhere: those are listed by path.

import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { acceptedProse, countWords } from "../lib/criticmarkup";
import { configHome } from "./config";
import { isMarkdownPath } from "./documentTarget";

/** A file a person writes in, and not what was put away from one (#98), which ACM keeps beside it. */
const isWriting = (name: string) => isMarkdownPath(name) && !/\.put-away\.md$/i.test(name);
import { listRecentDocuments, type RecentDocument } from "./recent";

export const PROJECTS_FILE = "acm.db";
const SCHEMA_VERSION = 1;

/** A refusal the person can act on, as opposed to a fault. */
export class ProjectError extends Error {}

export interface Project {
  id: number;
  name: string;
  about: string;
  folder: string;
}

export interface ProjectDocument {
  path: string;
  title: string;
  words: number;
  /** When the file last changed, ISO 8601; null when it is no longer there. */
  modifiedAt: string | null;
  /** Lives outside the project's folder. */
  added: boolean;
}

/** The home page: a shelf for each project, then recent documents that are on none. */
export interface Home {
  shelves: Shelf[];
  loose: RecentDocument[];
}

/** A project as the home page draws it: each document with the start of its text. */
export interface Shelf extends Project {
  documents: (ProjectDocument & { opening: string; agent: boolean })[];
  sources: number;
  notes: number;
  /** Why this project could not be read; the others still are. */
  problem?: string;
}

export interface ProjectSource {
  title: string;
  /** A link, or a file in `sources/`. */
  url?: string;
  path?: string;
  why: string;
}

export interface ProjectNote {
  path: string;
  title: string;
  text: string;
}

export interface ProjectContents extends Project {
  documents: ProjectDocument[];
  sources: ProjectSource[];
  notes: ProjectNote[];
}

// ── The store ────────────────────────────────────────────────────────────────

function migrate(db: Database): void {
  db.transaction(() => {
    const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (version > SCHEMA_VERSION) {
      throw new ProjectError("Your projects were saved by a newer ACM. Update ACM to open them.");
    }
    if (version === SCHEMA_VERSION) return;
    db.run(`CREATE TABLE projects (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      about TEXT NOT NULL DEFAULT '',
      folder TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    ) STRICT`);
    db.run(`CREATE TABLE project_documents (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (project_id, path)
    ) STRICT`);
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

/** Open the store, run `use` in one transaction, close it. Every ACM process shares the
 *  file, so none keeps it open; a `write` holds SQLite's write lock from its first read. */
function withStore<T>(use: (db: Database) => T, mode: "read" | "write" = "read"): T {
  mkdirSync(configHome(), { recursive: true });
  const db = new Database(join(configHome(), PROJECTS_FILE), { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db);
    const run = db.transaction(() => use(db));
    return mode === "write" ? run.immediate() : run.deferred();
  } finally {
    db.close();
  }
}

const change = <T>(use: (db: Database) => T): T => withStore(use, "write");

/** The file behind any link, or the path as given once the file is gone. */
function realPath(file: string): string {
  const path = resolve(file);
  return existsSync(path) ? realpathSync(path) : path;
}

const COLUMNS = "id, name, about, folder";

function find(db: Database, name: string): Project {
  const project = db.query(`SELECT ${COLUMNS} FROM projects WHERE name = ?`).get(name.trim()) as Project | null;
  if (!project) throw new ProjectError(`There is no project called "${name.trim()}".`);
  return project;
}

export function listProjects(): Project[] {
  return withStore((db) => db.query(`SELECT ${COLUMNS} FROM projects ORDER BY name`).all() as Project[]);
}

/** `Reading on screens` → `reading-on-screens`, the folder a new project gets. */
export function folderName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
}

/** Where a new project's folder goes when none is named. */
export function writingHome(): string {
  return join(homedir(), "Documents", "writing");
}

/** Make a project: in a new folder, or around one that exists, whose files stay as they are. */
export function createProject(options: { name: string; about?: string; folder?: string }): Project {
  const name = options.name.trim();
  if (!folderName(name)) throw new ProjectError("Give the project a name.");
  const wanted = options.folder ? resolve(options.folder) : join(writingHome(), folderName(name));
  if (existsSync(wanted) && !statSync(wanted).isDirectory()) {
    throw new ProjectError(`${wanted} is a file, not a folder.`);
  }
  return change((db) => {
    if (db.query("SELECT 1 FROM projects WHERE name = ?").get(name)) {
      throw new ProjectError(`There is already a project called "${name}".`);
    }
    mkdirSync(wanted, { recursive: true }); // after the check, so a refused project leaves no folder
    const folder = realpathSync(wanted);
    const owner = db.query("SELECT name FROM projects WHERE folder = ?").get(folder) as { name: string } | null;
    if (owner) throw new ProjectError(`${folder} is already the folder of "${owner.name}".`);
    return db
      .query(`INSERT INTO projects (name, about, folder, created_at) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`)
      .get(name, options.about?.trim() ?? "", folder, new Date().toISOString()) as Project;
  });
}

// A document is kept by the path it was added by, and two paths are the same document when
// they lead to the same file (`realPath`). Links, moves and second names all follow from that.

function addedDocuments(db: Database, project: Project): string[] {
  const rows = db.query("SELECT path FROM project_documents WHERE project_id = ? ORDER BY added_at, path").all(project.id);
  return (rows as { path: string }[]).map((row) => row.path);
}

/** Whether the project shows this document without being told: it sits in its folder. */
function inFolder(project: Project, path: string): boolean {
  return realPath(dirname(path)) === project.folder && !basename(path).startsWith(".");
}

/** Put documents that live elsewhere in a project, all of them or none. No file moves. */
export function addDocuments(name: string, files: string[]): string[] {
  const paths = files.map((file) => resolve(file));
  for (const path of paths) {
    if (!isMarkdownPath(path)) throw new ProjectError(`${path}: ACM documents must use .md or .markdown.`);
    if (!existsSync(path) || !statSync(path).isFile()) throw new ProjectError(`${path}: no such document.`);
  }
  change((db) => {
    const project = find(db, name);
    const held = new Set(addedDocuments(db, project).map(realPath));
    const add = db.query("INSERT INTO project_documents (project_id, path, added_at) VALUES (?, ?, ?)");
    for (const path of paths) {
      if (inFolder(project, path) || held.has(realPath(path))) continue;
      add.run(project.id, path, new Date().toISOString());
      held.add(realPath(path));
    }
  });
  return paths;
}

/** Take documents out of a project, all of them or none. Every file stays where it is. */
export function removeDocuments(name: string, files: string[]): string[] {
  const paths = files.map((file) => resolve(file));
  change((db) => {
    const project = find(db, name);
    const added = addedDocuments(db, project);
    const going = paths.flatMap((path) => {
      const same = added.filter((held) => held === path || realPath(held) === realPath(path));
      if (same.length) return same;
      throw new ProjectError(
        inFolder(project, path)
          ? `${path} is in the project's own folder. Move the file out to take it off the project.`
          : `${path} is not in "${project.name}".`,
      );
    });
    const remove = db.query("DELETE FROM project_documents WHERE project_id = ? AND path = ?");
    for (const path of going) remove.run(project.id, path);
  });
  return paths;
}

/** Forget a project. Its folder and every file stay. */
export function removeProject(name: string): Project {
  return change((db) => {
    const project = find(db, name);
    db.query("DELETE FROM projects WHERE id = ?").run(project.id);
    return project;
  });
}

// ── What a project holds, read from disk ─────────────────────────────────────

/** What reading finds when there is nothing of the kind there: no file or folder, or one
 *  where the other should be. */
const ABSENT = new Set(["ENOENT", "EISDIR", "ENOTDIR"]);

/** `read`, or null when there is nothing there: a project need not have sources or
 *  notes, and a file can go between being listed and being read. */
async function ifThere<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (ABSENT.has((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw new ProjectError(`This project could not be read: ${(error as Error).message}`);
  }
}

/** The files in a folder. A link counts as what it points to, and a file reached by
 *  two names counts once, by its own name if that is one of them. */
async function names(folder: string, wanted: (name: string) => boolean = () => true): Promise<string[]> {
  const entries = (await ifThere(readdir(folder, { withFileTypes: true }))) ?? [];
  const byFile = new Map<string, string>();
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !wanted(entry.name)) continue;
    const path = join(folder, entry.name);
    const isFile = entry.isSymbolicLink() ? (await ifThere(stat(path)))?.isFile() : entry.isFile();
    if (!isFile) continue;
    const file = realPath(path);
    if (!byFile.has(file) || !entry.isSymbolicLink()) byFile.set(file, entry.name);
  }
  return [...byFile.values()].sort();
}

function titleOf(text: string, path: string): string {
  const heading = acceptedProse(text).match(/^#{1,6}[ \t]+(.*\S)/m)?.[1];
  return heading ?? basename(path).replace(/\.(md|markdown)$/i, "");
}

/** A note's heading, or how it starts: most are a line or two with no heading. */
function noteTitle(text: string, path: string): string {
  const [first = ""] = acceptedProse(text).trim().split("\n");
  return /^#{1,6}[ \t]/.test(first) || !first ? titleOf(text, path) : first.replace(/^[-*] /, "").slice(0, 80);
}

type OpeningDocument = ProjectDocument & { opening: string };

/** Enough text to fill the small page a document is drawn as. */
const OPENING_LENGTH = 1_500;

async function readDocument(path: string, added: boolean): Promise<OpeningDocument> {
  const file = await ifThere(Promise.all([readFile(path, "utf8"), stat(path)]));
  if (!file) return { path, title: titleOf("", path), words: 0, modifiedAt: null, added, opening: "" };
  const [text, info] = file;
  return {
    path,
    title: titleOf(text, path),
    words: countWords(text),
    modifiedAt: info.mtime.toISOString(),
    added,
    opening: acceptedProse(text).slice(0, OPENING_LENGTH),
  };
}

/** The links in `sources/links.md`: `- [Title](https://…): why it matters`, or a bare
 *  address in place of the Markdown link. Lines with no link are left alone. */
export function parseLinks(text: string): ProjectSource[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const link = line.match(/\[([^\]]+)\]\(<?(https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)>?\)(.*)$/);
    const bare = link ? null : line.match(/<?(https?:\/\/[^\s>]+?)>?(?=[:,.]?(?:\s|$))(.*)$/);
    if (!link && !bare) return [];
    const [title, url, rest] = link ? [link[1], link[2], link[3]] : [bare![1], bare![1], bare![2]];
    return [{ title, url, why: rest.replace(/^[\s:|,.–—-]+/, "").trim() }];
  });
}

async function readSources(folder: string): Promise<ProjectSource[]> {
  const files = await names(folder);
  const links = parseLinks((await ifThere(readFile(join(folder, "links.md"), "utf8"))) ?? "");
  const index = realPath(join(folder, "links.md"));
  const rest = files.filter((name) => realPath(join(folder, name)) !== index);
  return [...links, ...rest.map((name) => ({ title: name, path: join(folder, name), why: "" }))];
}

async function readNotes(folder: string): Promise<ProjectNote[]> {
  const files = await names(folder, isWriting);
  const notes = await Promise.all(
    files.map(async (name) => {
      const path = join(folder, name);
      const text = await ifThere(readFile(path, "utf8"));
      return text === null ? [] : [{ path, title: noteTitle(text, path), text }];
    }),
  );
  return notes.flat();
}

/** The documents in the folder and those added from elsewhere, newest first, each file once. */
async function readDocuments(folder: string, added: string[]): Promise<OpeningDocument[]> {
  const own = (await names(folder, isWriting)).map((file) => join(folder, file));
  const seen = new Set(own.map(realPath));
  const others = added.filter((path) => !seen.has(realPath(path)) && seen.add(realPath(path)));
  const documents = await Promise.all([
    ...own.map((path) => readDocument(path, false)),
    ...others.map((path) => readDocument(path, true)),
  ]);
  return documents.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "") || a.path.localeCompare(b.path));
}

/** Everything a project holds. */
export async function readProject(name: string): Promise<ProjectContents> {
  const { project, added } = withStore((db) => {
    const found = find(db, name);
    return { project: found, added: addedDocuments(db, found) };
  });
  const [documents, sources, notes] = await Promise.all([
    readDocuments(project.folder, added),
    readSources(join(project.folder, "sources")),
    readNotes(join(project.folder, "notes")),
  ]);
  return { ...project, documents: documents.map(({ opening: _, ...document }) => document), sources, notes };
}

/** The paths each project shows, its notes too: which project a file is in, and whether ACM
 *  was given it at all. */
export async function projectPaths(): Promise<{ name: string; paths: string[] }[]> {
  const projects = withStore((db) =>
    (db.query(`SELECT ${COLUMNS} FROM projects ORDER BY name`).all() as Project[]).map((project) => ({
      name: project.name,
      folder: project.folder,
      added: addedDocuments(db, project),
    })),
  );
  return Promise.all(
    projects.map(async ({ name, folder, added }) => {
      const inside = async (place: string) =>
        (await names(place, isWriting).catch(() => [])).map((file) => join(place, file)); // one unreadable folder hides only its own
      return { name, paths: [...(await inside(folder)), ...added, ...(await inside(join(folder, "notes")))] };
    }),
  );
}

/** Add a line to `sources/links.md`: a link, and anything said about it. */
export function addSource(name: string, line: string): void {
  const text = line.trim().replace(/\s+/g, " ");
  if (!parseLinks(text).length) throw new ProjectError("Paste a link that starts with http:// or https://.");
  const folder = join(withStore((db) => find(db, name)).folder, "sources");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "links.md");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, `${before && !before.endsWith("\n") ? "\n" : ""}- ${text}\n`);
}

/** Keep a thought in `notes/`, in a file of its own named after its first words. */
export function addNote(name: string, note: string): string {
  const text = note.trim();
  if (!text) throw new ProjectError("Write the note first.");
  const folder = join(withStore((db) => find(db, name)).folder, "notes");
  mkdirSync(folder, { recursive: true });
  const words = folderName(text.split(/\s+/).slice(0, 6).join(" ")).slice(0, 60) || "note";
  for (let copy = 1; ; copy += 1) {
    const path = join(folder, `${words}${copy > 1 ? `-${copy}` : ""}.md`);
    try {
      writeFileSync(path, `${text}\n`, { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** The file a project's source is, or null: only a file its `sources/` lists. */
export async function sourceFile(name: string, file: string): Promise<string | null> {
  const folder = join(withStore((db) => find(db, name)).folder, "sources");
  return (await names(folder)).includes(file) ? join(folder, file) : null;
}

/** Every project, the last written first. `listened` names the documents an agent is on. */
async function readShelves(listened: string[]): Promise<Shelf[]> {
  const agents = new Set(listened.map(realPath));
  const projects = withStore((db) =>
    (db.query(`SELECT ${COLUMNS} FROM projects ORDER BY name`).all() as Project[]).map((project) => ({
      project,
      added: addedDocuments(db, project),
    })),
  );
  const shelves = await Promise.all(
    projects.map(async ({ project, added }): Promise<Shelf> => {
      try {
        const [documents, sources, notes] = await Promise.all([
          readDocuments(project.folder, added),
          readSources(join(project.folder, "sources")),
          names(join(project.folder, "notes"), isWriting),
        ]);
        return {
          ...project,
          documents: documents.map((document) => ({ ...document, agent: agents.has(realPath(document.path)) })),
          sources: sources.length,
          notes: notes.length,
        };
      } catch (error) {
        if (!(error instanceof ProjectError)) throw error;
        return { ...project, documents: [], sources: 0, notes: 0, problem: error.message };
      }
    }),
  );
  const written = (shelf: Shelf) => shelf.documents[0]?.modifiedAt ?? "";
  return shelves.sort((a, b) => written(b).localeCompare(written(a)));
}

const LOOSE_SHOWN = 8;

export async function readHome(listened: string[]): Promise<Home> {
  const [shelves, recent] = await Promise.all([readShelves(listened), listRecentDocuments(Number.POSITIVE_INFINITY)]);
  const shelved = new Set(shelves.flatMap((shelf) => shelf.documents.map((document) => realPath(document.path))));
  return { shelves, loose: recent.filter((document) => !shelved.has(realPath(document.path))).slice(0, LOOSE_SHOWN) };
}
