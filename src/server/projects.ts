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

/** Open the store, run `use`, close it. Every ACM process shares the file, so none
 *  keeps it open; SQLite's own lock orders their writes. */
function withStore<T>(use: (db: Database) => T): T {
  mkdirSync(configHome(), { recursive: true });
  const db = new Database(join(configHome(), PROJECTS_FILE), { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db);
    return use(db);
  } finally {
    db.close();
  }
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
  return withStore((db) => {
    // The folder is made under the write lock, so a refused project leaves none behind.
    const create = db.transaction(() => {
      if (db.query("SELECT 1 FROM projects WHERE name = ?").get(name)) {
        throw new ProjectError(`There is already a project called "${name}".`);
      }
      mkdirSync(wanted, { recursive: true });
      const folder = realpathSync(wanted);
      const owner = db.query("SELECT name FROM projects WHERE folder = ?").get(folder) as { name: string } | null;
      if (owner) throw new ProjectError(`${folder} is already the folder of "${owner.name}".`);
      return db
        .query(`INSERT INTO projects (name, about, folder, created_at) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`)
        .get(name, options.about?.trim() ?? "", folder, new Date().toISOString()) as Project;
    });
    return create.immediate();
  });
}

/** Put a document that lives elsewhere in a project. The file does not move. */
export function addDocument(name: string, file: string): string {
  const wanted = resolve(file);
  if (!isMarkdownPath(wanted)) throw new ProjectError(`${wanted}: ACM documents must use .md or .markdown.`);
  if (!existsSync(wanted) || !statSync(wanted).isFile()) throw new ProjectError(`${wanted}: no such document.`);
  const path = realpathSync(wanted);
  withStore((db) => {
    const project = find(db, name);
    if (dirname(path) === project.folder) return; // its folder already holds it
    db.query("INSERT OR IGNORE INTO project_documents (project_id, path, added_at) VALUES (?, ?, ?)").run(
      project.id,
      path,
      new Date().toISOString(),
    );
  });
  return path;
}

/** Take a document out of a project. The file stays where it is. */
export function removeDocument(name: string, file: string): string {
  const wanted = resolve(file);
  // A document that is gone from disk can still be taken out, by the path it had.
  const path = existsSync(wanted) ? realpathSync(wanted) : wanted;
  withStore((db) => {
    const project = find(db, name);
    const { changes } = db
      .query("DELETE FROM project_documents WHERE project_id = ? AND path = ?")
      .run(project.id, path);
    if (changes) return;
    throw new ProjectError(
      dirname(path) === project.folder
        ? `${path} is in the project's own folder. Move the file out to take it off the project.`
        : `${path} is not in "${project.name}".`,
    );
  });
  return path;
}

/** Forget a project. Its folder and every file stay. */
export function removeProject(name: string): Project {
  return withStore((db) => {
    const project = find(db, name);
    db.query("DELETE FROM projects WHERE id = ?").run(project.id);
    return project;
  });
}

// ── What a project holds, read from disk ─────────────────────────────────────

async function names(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => !entry.name.startsWith(".") && !entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return []; // no such folder: a project need not have sources or notes
  }
}

function titleOf(text: string, path: string): string {
  const heading = acceptedProse(text).match(/^#{1,6}[ \t]+(.*\S)/m)?.[1];
  return heading ?? basename(path).replace(/\.(md|markdown)$/i, "");
}

async function readDocument(path: string, added: boolean): Promise<ProjectDocument> {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { path, title: titleOf(text, path), words: countWords(text), modifiedAt: info.mtime.toISOString(), added };
  } catch {
    return { path, title: titleOf("", path), words: 0, modifiedAt: null, added };
  }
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
  const links = files.includes("links.md") ? parseLinks(await readFile(join(folder, "links.md"), "utf8")) : [];
  const rest = files.filter((name) => name !== "links.md");
  return [...links, ...rest.map((name) => ({ title: name, path: join(folder, name), why: "" }))];
}

async function readNotes(folder: string): Promise<ProjectNote[]> {
  const files = (await names(folder)).filter(isMarkdownPath);
  return Promise.all(
    files.map(async (name) => {
      const path = join(folder, name);
      const text = await readFile(path, "utf8");
      return { path, title: titleOf(text, path), text };
    }),
  );
}

/** Everything a project holds, documents newest first. */
export async function readProject(name: string): Promise<ProjectContents> {
  const { project, added } = withStore((db) => {
    const found = find(db, name);
    const rows = db.query("SELECT path FROM project_documents WHERE project_id = ?").all(found.id) as { path: string }[];
    return { project: found, added: rows.map((row) => row.path) };
  });
  const own = (await names(project.folder)).filter(isMarkdownPath).map((file) => join(project.folder, file));
  const [documents, sources, notes] = await Promise.all([
    Promise.all([
      ...own.map((path) => readDocument(path, false)),
      ...added.filter((path) => !own.includes(path)).map((path) => readDocument(path, true)),
    ]),
    readSources(join(project.folder, "sources")),
    readNotes(join(project.folder, "notes")),
  ]);
  documents.sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "") || a.path.localeCompare(b.path));
  return { ...project, documents, sources, notes };
}
