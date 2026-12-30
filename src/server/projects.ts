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
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { acceptedProse, countWords } from "../lib/criticmarkup";
import { configHome } from "./config";
import { isMarkdownPath } from "./documentTarget";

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

/** Put documents that live elsewhere in a project, all of them or none. No file moves. */
export function addDocuments(name: string, files: string[]): string[] {
  const paths = files.map((file) => {
    const wanted = resolve(file);
    if (!isMarkdownPath(wanted)) throw new ProjectError(`${wanted}: ACM documents must use .md or .markdown.`);
    if (!existsSync(wanted) || !statSync(wanted).isFile()) throw new ProjectError(`${wanted}: no such document.`);
    return realpathSync(wanted);
  });
  change((db) => {
    const project = find(db, name);
    const add = db.query("INSERT OR IGNORE INTO project_documents (project_id, path, added_at) VALUES (?, ?, ?)");
    for (const path of paths) {
      if (dirname(path) !== project.folder) add.run(project.id, path, new Date().toISOString());
    }
  });
  return paths;
}

/** Take documents out of a project, all of them or none. Every file stays where it is. */
export function removeDocuments(name: string, files: string[]): string[] {
  // The path it was added by, or any link to it. The first can itself have become a link since.
  const paths = [...new Set(files.map((file) => resolve(file)))];
  change((db) => {
    const project = find(db, name);
    const remove = db.query("DELETE FROM project_documents WHERE project_id = ? AND path IN (?, ?)");
    for (const path of paths) {
      if (remove.run(project.id, path, realPath(path)).changes) continue;
      throw new ProjectError(
        dirname(realPath(path)) === project.folder
          ? `${path} is in the project's own folder. Move the file out to take it off the project.`
          : `${path} is not in "${project.name}".`,
      );
    }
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

/** `read`, or null when there is nothing there: a project need not have sources or
 *  notes, and a file can go between being listed and being read. */
async function ifThere<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ProjectError(`could not read the project: ${(error as Error).message}`);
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

async function readDocument(path: string, added: boolean): Promise<ProjectDocument> {
  const file = await ifThere(Promise.all([readFile(path, "utf8"), stat(path)]));
  if (!file) return { path, title: titleOf("", path), words: 0, modifiedAt: null, added };
  const [text, info] = file;
  return { path, title: titleOf(text, path), words: countWords(text), modifiedAt: info.mtime.toISOString(), added };
}

/** The links in `sources/links.md`: `- [Title](https://…): why it matters`, or a bare
 *  address in place of the Markdown link. Lines with no link are left alone. */
export function parseLinks(text: string): ProjectSource[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const link = line.match(/\[([^\]]+)\]\(<?(https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)>?\)(.*)$/);
    const bare = link ? null : line.match(/<?(https?:\/\/[^\s>]+?)>?(?=[:,.]?(?:\s|$))(.*)$/);
    if (!link && !bare) return [];
    const [title, url, rest] = link ? [link[1], link[2], link[3]] : [bare![1], bare![1], bare![2]];
    return [{ title, url, why: rest.replace(/^[\s:,.–—-]+/, "").trim() }];
  });
}

async function readSources(folder: string): Promise<ProjectSource[]> {
  const files = await names(folder);
  const links = parseLinks((await ifThere(readFile(join(folder, "links.md"), "utf8"))) ?? "");
  const rest = files.filter((name) => name !== "links.md");
  return [...links, ...rest.map((name) => ({ title: name, path: join(folder, name), why: "" }))];
}

async function readNotes(folder: string): Promise<ProjectNote[]> {
  const files = await names(folder, isMarkdownPath);
  const notes = await Promise.all(
    files.map(async (name) => {
      const path = join(folder, name);
      const text = await ifThere(readFile(path, "utf8"));
      return text === null ? [] : [{ path, title: titleOf(text, path), text }];
    }),
  );
  return notes.flat();
}

/** Everything a project holds, documents newest first. */
export async function readProject(name: string): Promise<ProjectContents> {
  const { project, added } = withStore((db) => {
    const found = find(db, name);
    const rows = db.query("SELECT path FROM project_documents WHERE project_id = ?").all(found.id) as { path: string }[];
    return { project: found, added: rows.map((row) => row.path) };
  });
  const own = (await names(project.folder, isMarkdownPath)).map((file) => join(project.folder, file));
  const held = new Set(own.map(realPath)); // a link in the folder is the same document as the file it names
  const [documents, sources, notes] = await Promise.all([
    Promise.all([
      ...own.map((path) => readDocument(path, false)),
      ...added.filter((path) => !held.has(path)).map((path) => readDocument(path, true)),
    ]),
    readSources(join(project.folder, "sources")),
    readNotes(join(project.folder, "notes")),
  ]);
  documents.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "") || a.path.localeCompare(b.path));
  return { ...project, documents, sources, notes };
}
