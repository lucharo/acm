// The home page: a shelf of pages for each project, then the files that belong to none.
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { FolderOpen, Headphones, Plus } from "lucide-react";
import type { AcmSession } from "../client/session";
import type { Home, Shelf } from "../server/projects";
import { when } from "../lib/when";
import PagePreview, { PREVIEW_HEIGHT, PREVIEW_WIDTH } from "./PagePreview";

type LauncherSession = Extract<AcmSession, { mode: "launcher" }>;

async function send<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !answer) throw new Error(answer?.error ?? "ACM did not answer. Is it still running?");
  return answer;
}

const button =
  "inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[var(--line-strong)] bg-[var(--panel)] px-3 text-sm font-medium hover:bg-[var(--line)] disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-9";
const primary =
  "min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--panel)] disabled:cursor-not-allowed disabled:bg-transparent disabled:text-[var(--faint)] disabled:opacity-100 disabled:ring-1 disabled:ring-inset disabled:ring-[var(--line-strong)] sm:min-h-9";
// 16px on a touch screen, or iOS zooms the page on focus.
const field =
  "w-full rounded-lg border border-[var(--line-strong)] bg-[var(--bg)] px-3 py-2 text-base outline-none focus:border-[var(--accent)] pointer-fine:text-sm";

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** Drafts of one piece share a title, which the page already shows; the file name tells them apart. */
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.(md|markdown)$/i, "");
const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block text-sm font-medium">
      <span className="mb-1.5 block">{label}</span>
      {children}
    </label>
  );
}

function NewProject({ onCreate, onCancel }: { onCreate: (project: Record<string, string>) => void; onCancel?: () => void }) {
  const [name, setName] = useState("");
  const [about, setAbout] = useState("");
  const [folder, setFolder] = useState("");
  return (
    <form
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (name.trim()) onCreate({ name, about, folder });
      }}
      className="mt-6 grid max-w-2xl gap-4 rounded-xl bg-[var(--panel)] p-5 ring-1 ring-[var(--line)]"
    >
      <Labelled label="Project name">
        <input autoFocus value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" className={field} />
      </Labelled>
      <Labelled label="What it is (optional)">
        <input value={about} onChange={(event) => setAbout(event.target.value)} autoComplete="off" className={field} />
      </Labelled>
      <Labelled label="Folder (optional)">
        <input
          value={folder}
          onChange={(event) => setFolder(event.target.value)}
          placeholder="A new folder in ~/Documents/writing"
          autoComplete="off"
          className={field}
        />
        <span className="mt-1.5 block text-[13px] font-normal text-[var(--muted)]">
          Name a folder you already have to keep its files where they are.
        </span>
      </Labelled>
      <div className="flex gap-2">
        <button type="submit" disabled={!name.trim()} className={primary}>Create project</button>
        {onCancel ? <button type="button" onClick={onCancel} className={button}>Cancel</button> : null}
      </div>
    </form>
  );
}

function OpenFile({ cwd, busy, onOpen, onCancel }: { cwd: string; busy: boolean; onOpen: (path: string, create: boolean) => void; onCancel: () => void }) {
  const [path, setPath] = useState("");
  return (
    <form
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (path.trim()) onOpen(path, false);
      }}
      className="mt-6 grid max-w-2xl gap-4 rounded-xl bg-[var(--panel)] p-5 ring-1 ring-[var(--line)]"
    >
      <Labelled label="Markdown file">
        <input autoFocus value={path} onChange={(event) => setPath(event.target.value)} placeholder="drafts/essay.md" autoComplete="off" className={`${field} font-mono`} />
        <span className="mt-1.5 block break-all text-[13px] font-normal text-[var(--muted)]">A full path, or one from {cwd}</span>
      </Labelled>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !path.trim()} className={primary}>Open</button>
        <button type="button" disabled={busy || !path.trim()} onClick={() => onOpen(path, true)} className={button}>Create it</button>
        <button type="button" onClick={onCancel} className={button}>Cancel</button>
      </div>
    </form>
  );
}

function Page({ document, busy, onOpen }: { document: Shelf["documents"][number]; busy: boolean; onOpen: () => void }) {
  const missing = document.modifiedAt === null;
  return (
    <button
      type="button"
      disabled={busy || missing}
      onClick={onOpen}
      title={document.path}
      className="group flex shrink-0 flex-col items-start self-start text-left disabled:cursor-not-allowed"
      style={{ width: PREVIEW_WIDTH }}
    >
      <PagePreview text={missing ? "This file has moved or been deleted." : document.opening} />
      <span className="mt-2.5 w-full truncate text-[15px] font-semibold">{fileName(document.path)}</span>
      <span className="w-full truncate text-[13px] text-[var(--muted)]">
        {missing ? document.path : `${count(document.words, "word")} · ${when(document.modifiedAt!)}`}
      </span>
      {document.agent ? (
        <span className="mt-1 flex items-center gap-1.5 text-[13px]">
          <Headphones size={14} strokeWidth={2} aria-hidden="true" /> An agent is listening
        </span>
      ) : null}
    </button>
  );
}

/** The blank page at the end of a shelf: name it, and it opens. */
function BlankPage({ project, busy, onCreate }: { project: Shelf; busy: boolean; onCreate: (path: string) => void }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const frame =
    "flex shrink-0 items-center justify-center self-start rounded-sm border border-dashed border-[var(--line-strong)] text-sm text-[var(--muted)]";
  if (!naming) {
    return (
      <button
        type="button"
        disabled={busy}
        onClick={() => setNaming(true)}
        aria-label={`New document in ${project.name}`}
        className={`${frame} gap-1.5 hover:bg-[var(--panel)] hover:text-[var(--ink)]`}
        style={{ width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT }}
      >
        <Plus size={16} aria-hidden="true" /> New document
      </button>
    );
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const file = name.trim().replaceAll("/", "-").replace(/\.md$/i, "");
        if (file) onCreate(`${project.folder}/${file}.md`);
      }}
      onKeyDown={(event) => event.key === "Escape" && setNaming(false)}
      className={`${frame} flex-col gap-3 bg-[var(--panel)] p-4`}
      style={{ width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT }}
    >
      <input autoFocus aria-label="Document name" placeholder="Document name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" className={field} />
      <button type="submit" disabled={busy || !name.trim()} className={`${primary} w-full`}>Create and open</button>
    </form>
  );
}

export default function Launcher({ session, initialHome = null }: { session: LauncherSession; initialHome?: Home | null }) {
  const [home, setHome] = useState(initialHome);
  const [form, setForm] = useState<"project" | "file" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState<string | null>(null);

  const latest = useRef(0); // an answer overtaken by a later request is out of date
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const response = await fetch("/api/home");
      const answer = await response.json();
      if (request !== latest.current) return;
      if (!response.ok) throw new Error(answer.error);
      setHome(answer as Home);
      setUnread(null);
    } catch (cause) {
      if (request !== latest.current) return;
      setHome((now) => now ?? { shelves: [], loose: session.recent });
      setUnread(`Your projects could not be read: ${(cause as Error).message}`);
    }
  }, [session.recent]);
  // Coming back from a document (or another window) shows what changed meanwhile.
  useEffect(() => {
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const onShow = () => {
      setBusy(false); // Back can restore this page as it was left, mid-open
      refresh();
    };
    window.addEventListener("pageshow", onShow);
    window.addEventListener("focus", refresh); // beside another window, this one never hides
    document.addEventListener("visibilitychange", onShow);
    return () => {
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [load]);

  const attempt = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError((cause as Error).message);
    }
    setBusy(false);
  };
  const open = (path: string, create: boolean) =>
    attempt(async () => {
      const { url } = await send<{ url: string }>("/api/launcher/open", { path: path.trim(), create });
      window.location.assign(url);
    });
  const createProject = (project: Record<string, string>) =>
    attempt(async () => {
      await send("/api/projects", project);
      setForm(null);
      await load();
    });
  const addTo = (project: string, path: string) =>
    attempt(async () => {
      await send("/api/projects/documents", { project, path });
      await load();
    });

  const shelves = home?.shelves;

  return (
    <main className="h-full overflow-y-auto bg-[var(--desk)] text-[var(--ink)]">
      <div className="mx-auto w-full max-w-[1360px] px-5 pb-24 pt-6 sm:px-10">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="flex items-center gap-2.5 text-[15px] font-semibold">
            <img src="/logo.png" alt="" className="h-7 w-7 rounded-md" /> ACM
          </h1>
          <span className="flex gap-2">
            <button type="button" aria-expanded={form === "file"} onClick={() => setForm(form === "file" ? null : "file")} className={button}>
              <FolderOpen size={15} aria-hidden="true" /> Open a file
            </button>
            <button type="button" aria-expanded={form === "project"} onClick={() => setForm(form === "project" ? null : "project")} className={button}>
              <Plus size={15} aria-hidden="true" /> New project
            </button>
          </span>
        </header>

        {error ?? unread ? (
          <div role="alert" className="mt-6 rounded-xl border border-[var(--crit-del)] bg-[var(--panel)] px-4 py-3 text-sm text-[var(--crit-del)]">
            {error ?? unread}
          </div>
        ) : null}
        {form === "project" ? <NewProject onCreate={(project) => void createProject(project)} onCancel={() => setForm(null)} /> : null}
        {form === "file" ? <OpenFile cwd={session.cwd} busy={busy} onOpen={(path, create) => void open(path, create)} onCancel={() => setForm(null)} /> : null}

        {shelves?.length === 0 && form !== "project" ? (
          <p className="mt-10 max-w-xl text-base leading-relaxed text-[var(--muted)]">
            A project keeps the drafts, sources and notes of one piece of writing together. Start one with New project, or open a file on its own.
          </p>
        ) : null}

        {shelves?.map((shelf) => (
          <section key={shelf.id} aria-label={shelf.name} className="mt-9">
            <div className="mb-4 flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <h2 className="text-[21px] font-semibold tracking-tight">{shelf.name}</h2>
              <span className="text-sm text-[var(--muted)]">
                {[shelf.about, shelf.sources ? count(shelf.sources, "source") : "", shelf.notes ? count(shelf.notes, "note") : ""].filter(Boolean).join(" · ")}
              </span>
            </div>
            {shelf.problem ? <p className="mb-4 text-sm">{shelf.problem}</p> : null}
            <div className="flex gap-7 overflow-x-auto p-0.5 pb-3">
              {shelf.documents.map((document) => (
                <Page key={document.path} document={document} busy={busy} onOpen={() => void open(document.path, false)} />
              ))}
              <BlankPage project={shelf} busy={busy} onCreate={(path) => void open(path, true)} />
            </div>
          </section>
        ))}

        {home?.loose.length ? (
          <section className="mt-12 max-w-3xl" aria-labelledby="loose-files">
            <h2 id="loose-files" className="mb-2 text-[17px] font-semibold">Files on their own</h2>
            {home.loose.map((document) => (
              <div key={document.path} className="flex items-center gap-3 border-t border-[var(--line-strong)]">
                <button type="button" disabled={busy} onClick={() => void open(document.path, false)} className="min-w-0 flex-1 py-3 text-left hover:underline disabled:cursor-not-allowed">
                  <span className="block truncate text-[15px] font-medium">{document.name}</span>
                  <span className="block truncate text-[13px] text-[var(--muted)]">{folderOf(document.path)} · {when(document.openedAt)}</span>
                </button>
                {home.shelves.length ? (
                  <select
                    aria-label={`Add ${document.name} to a project`}
                    value=""
                    disabled={busy}
                    onChange={(event) => void addTo(event.target.value, document.path)}
                    className="min-h-11 max-w-[45%] rounded-lg border border-[var(--line-strong)] bg-[var(--panel)] px-2 text-base pointer-fine:min-h-9 pointer-fine:text-sm"
                  >
                    <option value="" disabled>Add to project</option>
                    {home.shelves.map((shelf) => <option key={shelf.id} value={shelf.name}>{shelf.name}</option>)}
                  </select>
                ) : null}
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </main>
  );
}
