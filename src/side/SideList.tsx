// The project beside the page: its documents, sources and notes. A React root of its own
// (main.tsx), so it never renders with the editor.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronLeft, FileText, Headphones, Link as LinkIcon, PanelLeft, Plus, StickyNote } from "lucide-react";
import { SAVE_NOW } from "../client/address";
import { offerPlace } from "../client/sideList";
import { inProject, newDocumentPath, send } from "../client/home";
import type { SideItem, SideList as Listed } from "../server/sideList";
import { MOD } from "../lib/platform";

const WIDTH = 288;
/** Below this the page needs the whole window, so the list lies over it and starts closed. */
const BESIDE = "(min-width: 1100px)";
const REFRESH_MS = 20_000;
const HIDDEN_KEY = "acm-side-list-hidden";

const iconButton =
  "flex h-11 w-11 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--line)] hover:text-[var(--ink)] pointer-fine:h-8 pointer-fine:w-8";
const row = "flex min-h-11 w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-snug pointer-fine:min-h-0";
const saveFirst = () => window.dispatchEvent(new Event(SAVE_NOW));

/** One line of the list. `current` is said by weight and a bar at the edge, not by colour. */
function Row({ item, icon, away = false, children }: { item: SideItem; icon?: ReactNode; away?: boolean; children?: ReactNode }) {
  const inside = (
    <>
      {icon ? <span className="mt-[3px] shrink-0 text-[var(--muted)]">{icon}</span> : null}
      <span className="min-w-0 flex-1">{children ?? <span className="block truncate">{item.title}</span>}</span>
    </>
  );
  if (!item.url) return <div className={`${row} text-[var(--muted)]`} title={item.path}>{inside}</div>;
  return (
    <a
      href={item.url}
      {...(away ? { target: "_blank", rel: "noreferrer" } : { onPointerDown: saveFirst })}
      aria-current={item.current ? "page" : undefined}
      title={item.path}
      className={`${row} hover:bg-[var(--line)] ${item.current ? "bg-[var(--panel)] font-semibold shadow-[inset_3px_0_0_var(--ink)] ring-1 ring-[var(--line)]" : ""}`}
    >
      {inside}
    </a>
  );
}

function Section({ title, hint, long, onAdd, children }: { title: string; hint: string; long?: boolean; onAdd: (text: string) => Promise<void>; children: ReactNode }) {
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      await onAdd(text);
      setText("");
      setAdding(false);
    } catch {
      // Said at the top of the list; the text stays to be put right.
    } finally {
      setBusy(false);
    }
  };
  const field = {
    autoFocus: true,
    value: text,
    readOnly: busy, // what is typed while it is being kept would go with the field
    placeholder: hint,
    "aria-label": hint,
    autoComplete: "off",
    // 16px on a touch screen, or iOS zooms the page on focus.
    className:
      "w-full rounded-lg border border-[var(--line-strong)] bg-[var(--panel)] px-3 py-2 text-base outline-none focus:border-[var(--accent)] pointer-fine:text-sm",
    onChange: (event: { target: { value: string } }) => setText(event.target.value),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") setAdding(false);
      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        void submit();
      }
    },
  };
  return (
    <section className="mt-6 first:mt-0">
      <div className="flex items-center justify-between pl-2">
        <h2 className="text-[13px] font-semibold">{title}</h2>
        <button type="button" onClick={() => setAdding(!adding)} aria-expanded={adding} aria-label={hint} title={hint} className={iconButton}>
          <Plus size={16} aria-hidden="true" />
        </button>
      </div>
      {adding ? <div className="pb-2 pl-2">{long ? <textarea rows={3} {...field} /> : <input {...field} />}</div> : null}
      {children}
    </section>
  );
}

export default function SideList({ id }: { id: string }) {
  const [list, setList] = useState<Listed | null>(); // null: the document is in no project
  const [shown, setShown] = useState(() => matchMedia(BESIDE).matches && localStorage.getItem(HIDDEN_KEY) === null);
  const [problem, setProblem] = useState<string | null>(null);

  const read = useRef(false);
  const latest = useRef(0); // an answer overtaken by a later request is out of date
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const asked = new URLSearchParams({ document: id });
      const project = new URLSearchParams(location.search).get("project");
      if (project) asked.set("project", project);
      const response = await fetch(`/api/side-list?${asked}`);
      const answer = await response.json();
      if (request !== latest.current) return;
      if (!response.ok) throw new Error(answer.error);
      if (answer === null && !read.current) setShown(false); // nothing to list, so leave the page its room
      read.current = true;
      setList(answer as Listed | null);
      setProblem(null);
    } catch (cause) {
      if (request === latest.current) setProblem(`This list could not be read: ${(cause as Error).message}`);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!shown) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const timer = setInterval(refresh, REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [shown, load]);

  const show = useCallback((next: boolean) => {
    setShown(next);
    if (!matchMedia(BESIDE).matches) return; // over the page, it closes by itself each time
    if (next) localStorage.removeItem(HIDDEN_KEY);
    else localStorage.setItem(HIDDEN_KEY, "1");
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "\\" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      event.preventDefault();
      show(!shown);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown, show]);

  // Where the editor shows what is put away from the document (#98).
  const place = useCallback((element: HTMLElement | null) => offerPlace(element, () => show(true)), [show]);

  // Room for what the editor pins to the left edge, and for the button in its header.
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--side", shown ? `${WIDTH}px` : "0px");
    root.setProperty("--side-button", shown ? "0px" : "2.75rem");
  }, [shown]);

  const add = async (path: string, text: string) => {
    try {
      await send(path, { project: list!.name, text });
    } catch (cause) {
      setProblem((cause as Error).message);
      throw cause;
    }
    await load();
  };
  const newDocument = async (name: string) => {
    saveFirst();
    try {
      const { url } = await send<{ url: string }>("/api/launcher/open", { path: newDocumentPath(list!.folder, name), create: true });
      window.location.assign(inProject(url, list!.name));
    } catch (cause) {
      setProblem((cause as Error).message);
      throw cause;
    }
  };

  return (
    <>
      {shown ? (
        <div className="fixed inset-0 z-40 bg-black/20 min-[1100px]:hidden" onClick={() => show(false)} />
      ) : (
        <button type="button" onClick={() => show(true)} aria-label="Show the list" title={`Show the list (${MOD}\\)`} className={`${iconButton} fixed left-2 top-1.5 z-20 pointer-fine:top-3`}>
          <PanelLeft size={17} strokeWidth={1.7} aria-hidden="true" />
        </button>
      )}
      {/* Hidden, not gone: a note half written in it is still there when it comes back. */}
      <aside
        hidden={!shown}
        aria-label="Project"
        className="flex h-full shrink-0 flex-col border-r border-[var(--line)] bg-[var(--bg)] text-[var(--ink)] max-[1099px]:fixed max-[1099px]:inset-y-0 max-[1099px]:left-0 max-[1099px]:z-50 max-[1099px]:shadow-xl"
        style={{ width: WIDTH }}
      >
        <div className="flex h-14 shrink-0 items-center justify-between px-3">
          <a href="/" onPointerDown={saveFirst} className="flex min-h-11 items-center gap-1 rounded-md pr-2 text-[14px] text-[var(--muted)] hover:text-[var(--ink)] pointer-fine:min-h-8">
            <ChevronLeft size={16} aria-hidden="true" /> Projects
          </a>
          <button type="button" onClick={() => show(false)} aria-label="Hide the list" title={`Hide the list (${MOD}\\)`} className={iconButton}>
            <PanelLeft size={17} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-16">
          {problem ? <p role="alert" className="mx-2 mb-4 text-[13px]">{problem}</p> : null}
          {list ? (
            <>
              <h1 className="px-2 pb-5 text-[20px] font-semibold leading-tight tracking-tight">{list.name}</h1>
              <Section title="Documents" hint="Name the new document" onAdd={newDocument}>
                {list.documents.map((document) => (
                  <Row key={document.path} item={document}>
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="truncate">{document.title}</span>
                      <span className="shrink-0 text-[12px] font-normal tabular-nums text-[var(--muted)]">
                        {document.url ? `${document.words} words` : "File not found"}
                      </span>
                    </span>
                    {document.agent ? (
                      <span className="mt-1 flex items-center gap-1.5 text-[13px] font-normal">
                        <Headphones size={13} strokeWidth={2} aria-hidden="true" /> An agent is listening
                      </span>
                    ) : null}
                  </Row>
                ))}
              </Section>
              <Section title="Sources" hint="Paste a link" onAdd={(text) => add("/api/projects/sources", text)}>
                {list.sources.map((source, index) => (
                  <Row key={`${index} ${source.url}`} item={{ ...source, path: source.why }} away icon={source.url!.startsWith("/") ? <FileText size={14} aria-hidden="true" /> : <LinkIcon size={14} aria-hidden="true" />}>
                    <span className="block truncate">{source.title}</span>
                    <span className="block truncate text-[12px] text-[var(--muted)]">{source.from}</span>
                  </Row>
                ))}
              </Section>
              <Section title="Notes" hint="Write a note" long onAdd={(text) => add("/api/projects/notes", text)}>
                {list.notes.map((note) => (
                  <Row key={note.path} item={note} icon={<StickyNote size={14} aria-hidden="true" />} />
                ))}
              </Section>
              <div ref={place} />
            </>
          ) : list === undefined ? null : (
            <p className="px-2 text-[14px] text-[var(--muted)]">This document is in no project. Add it to one from Projects.</p>
          )}
        </div>
      </aside>
    </>
  );
}
