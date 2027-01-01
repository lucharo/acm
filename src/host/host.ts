// ── ACM's page inside another program's window ──────────────────────────────
// A side panel or a card that shows this page names itself in the address:
//
//   /?host=fluide&scheme=dark&font=Charter&ui=Inter&size=15&c.bg=1e1e1e&c.ink=eeeeee
//
// The page then takes that program's colours and font, leaves out what the window
// around it already says (host.css), and says in the address's fragment what the
// program needs to know before it closes or puts away the page:
//
//   #acm=saved&typing=0&line=12
//
// Opened again with that fragment it starts at the same line. With no `host` nothing
// here does anything.
import { useEffect, useRef } from "react";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { unfoldDetailsEffects } from "../editor/detailsFold";
import { onUnpostedChange, readUnposted } from "../lib/unposted";
import type { SaveState } from "../client/useDocSync";

/** The page's own colours (index.css) that a host may set, as `c.<name>=<hex>`. */
export const HOST_COLOURS = [
  "bg", "desk", "panel", "ink", "muted", "faint", "line", "line-strong", "accent", "accent-doc",
  "crit-ins", "crit-ins-bg", "crit-del", "crit-del-bg", "crit-hl-bg", "crit-hl-bg-strong", "crit-comment",
  "cm-selection",
] as const;

export interface Host {
  name: string;
  scheme: "light" | "dark" | null;
  vars: Record<string, string>;
}

/** What the address says about the window around the page; null for a page of its own.
 *  Anything that is not a colour, a font name or a text size is left out. */
export function readHost(query: string): Host | null {
  const params = new URLSearchParams(query);
  const name = params.get("host");
  if (!name || !/^[a-z0-9-]{1,40}$/i.test(name)) return null;
  const vars: Record<string, string> = {};
  for (const colour of HOST_COLOURS) {
    const value = params.get(`c.${colour}`);
    if (value && /^(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) vars[`--${colour}`] = `#${value}`;
  }
  // The document's font, and the one the buttons and comments around it are in.
  for (const [param, name] of [["font", "--host-font"], ["ui", "--host-ui"]]) {
    const font = params.get(param);
    if (font && /^[\p{L}\p{N} ,'"_-]{1,300}$/u.test(font)) vars[name] = font;
  }
  const size = Number(params.get("size"));
  if (size >= 10 && size <= 32) vars["--host-size"] = `${size}px`;
  const scheme = params.get("scheme");
  return { name, scheme: scheme === "light" || scheme === "dark" ? scheme : null, vars };
}

const host = typeof location === "undefined" ? null : readHost(location.search);

/** Shown inside another program's window, which sets the colours and the font. */
export const isHosted = host !== null;
/** The host's light or dark, which stands over this browser's own theme setting. */
export const hostScheme = host?.scheme ?? null;

export function applyHost(root: HTMLElement, h: Host | null = host): void {
  if (!h) return;
  root.dataset.host = h.name;
  for (const [name, value] of Object.entries(h.vars)) root.style.setProperty(name, value);
}

/** Keys the program around the page uses for itself (its own command palette and
 *  settings): the page leaves them alone there, so they go on to that program. */
export function isHostKey(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  hosted = isHosted,
): boolean {
  if (!hosted || event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey)) return false;
  return event.key.toLowerCase() === "k" || event.key === ",";
}

/** Everything said to the host: whether the document is on disk, whether words sit in
 *  a comment box unposted, and the line at the top of the page. */
export function hostFragment(state: SaveState, connected: boolean, typing: boolean, line: number): string {
  const said = connected ? state : state === "saved" ? "disconnected" : "offline";
  return `#acm=${said}&typing=${typing ? 1 : 0}&line=${line}`;
}

export function lineOfFragment(fragment: string): number | null {
  const line = Number(new URLSearchParams(fragment.replace(/^#/, "")).get("line"));
  return Number.isInteger(line) && line > 0 ? line : null;
}

/** A line put at the top sits a few pixels under the edge (CodeMirror's own margin). */
const TOP_SLACK_PX = 8;

function topLine(view: EditorView): number {
  if (view.scrollDOM.scrollTop <= 0) return 1;
  const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop + TOP_SLACK_PX;
  return view.state.doc.lineAt(view.lineBlockAtHeight(top).from).number;
}

const SCROLL_SETTLES_MS = 200;

/** What opens the blocks a line the reader was at is hidden in. One that starts on that line
 *  shows its title either way, so it stays as the document has it. */
export const unfoldAround = (state: EditorState, lineStart: number) =>
  unfoldDetailsEffects(state, lineStart).filter((effect) => effect.value.openTagFrom < lineStart);

/** Keep the host told, and start where its fragment says. */
export function useHostReport(
  view: EditorView | null,
  documentPath: string,
  doc: string,
  state: SaveState,
  connected: boolean,
): void {
  const tell = useRef(() => {});
  const settled = useRef(() => {});
  tell.current = () => {
    if (!isHosted || !view) return;
    const fragment = hostFragment(state, connected, readUnposted(documentPath).length > 0, topLine(view));
    if (location.hash !== fragment) history.replaceState(history.state, "", fragment);
  };

  useEffect(() => {
    if (!isHosted || !view) return;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      clearTimeout(settle);
      settle = setTimeout(() => tell.current(), SCROLL_SETTLES_MS);
    };
    const offUnposted = onUnpostedChange(() => tell.current());
    const onHide = () => tell.current(); // (a scroll just made has not been told yet)
    document.addEventListener("visibilitychange", onHide);
    const line = lineOfFragment(location.hash);
    // After the editor's own landings: on the last open comment, a frame from now, and on a reply brought back, two.
    let wait = 3;
    const start = () => {
      if (--wait) {
        frame = requestAnimationFrame(start);
        return;
      }
      if (line !== null && line <= view.state.doc.lines) {
        const at = view.state.doc.line(line).from;
        view.dispatch({ effects: [...unfoldAround(view.state, at), EditorView.scrollIntoView(at, { y: "start" })] });
      }
      view.scrollDOM.addEventListener("scroll", onScroll);
      settled.current = onScroll;
      onScroll();
    };
    let frame = requestAnimationFrame(start);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      settled.current = () => {};
      offUnposted();
      document.removeEventListener("visibilitychange", onHide);
      view.scrollDOM.removeEventListener("scroll", onScroll);
    };
  }, [view]);

  useEffect(() => tell.current(), [state, connected]);
  // (lines written above the top one change its number and need not scroll)
  useEffect(() => settled.current(), [doc]);
}
