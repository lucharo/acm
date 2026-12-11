// ── Floating zero-reflow popovers for Links, Math, and Images ─────────────────
// Rendered as `fixed z-50` overlays anchored near the clicked element so opening,
// typing inside, or closing a popover causes ZERO paragraph reflow. Crisp in both
// light and dark themes, colour-blind-safe (labels + icons, never hue alone),
// keyboard-friendly (Enter / Mod+Enter / Escape), and >=16px inputs on mobile.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import katex from "katex";
import {
  AlertCircle,
  Check,
  ExternalLink,
  Image as ImageIcon,
  Link2,
  Sigma,
  Trash2,
  Unlink,
  X,
} from "lucide-react";

import { MOD } from "../lib/platform";
import { appendMath } from "../editor/math";
import { openExternalLink } from "../editor/markdownLinks";
import {
  planImageEdit,
  planImageRemove,
  planLinkCreate,
  planLinkEdit,
  planLinkUnlink,
  planMathEdit,
  validateLinkUrl,
} from "../editor/inlineEditModels";
import type {
  EditableImage,
  EditableLink,
  EditableMath,
} from "../editor/inlineEditModels";

export interface PopoverRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export type ActiveInlinePopover =
  | {
      kind: "link";
      mode: "edit";
      target: EditableLink;
      anchor: PopoverRect;
      autoFocus: false | "text" | "url";
    }
  | {
      kind: "link";
      mode: "create";
      from: number;
      to: number;
      initialText: string;
      anchor: PopoverRect;
      autoFocus: "text" | "url";
    }
  | {
      kind: "math";
      target: EditableMath;
      anchor: PopoverRect;
    }
  | {
      kind: "image";
      target: EditableImage;
      anchor: PopoverRect;
    };

export interface PopoverPlacement {
  left: number;
  top: number;
  placement: "above" | "below";
}

const POPOVER_GAP = 8;
const VIEWPORT_PAD = 12;

/** Position a floating popover below `anchor` when room exists, flipping above
 *  near the viewport bottom and clamping horizontally inside the viewport. */
export function popoverPosition(
  anchor: PopoverRect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): PopoverPlacement {
  const maxLeft = Math.max(VIEWPORT_PAD, viewport.width - size.width - VIEWPORT_PAD);
  const left = Math.min(maxLeft, Math.max(VIEWPORT_PAD, anchor.left));

  const belowTop = anchor.bottom + POPOVER_GAP;
  if (belowTop + size.height <= viewport.height - VIEWPORT_PAD) {
    return { left, top: belowTop, placement: "below" };
  }
  const aboveTop = anchor.top - POPOVER_GAP - size.height;
  if (aboveTop >= VIEWPORT_PAD) {
    return { left, top: aboveTop, placement: "above" };
  }
  return {
    left,
    top: Math.max(VIEWPORT_PAD, viewport.height - size.height - VIEWPORT_PAD),
    placement: "below",
  };
}

interface InlineEditPopoverProps {
  view: EditorView | null;
  popover: ActiveInlinePopover;
  onClose: () => void;
  onOpenExternal?: (href: string) => void;
}

export default function InlineEditPopover({
  view,
  popover,
  onClose,
  onOpenExternal = openExternalLink,
}: InlineEditPopoverProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const defaultWidth = popover.kind === "math" ? 384 : 336;
  const defaultHeight = popover.kind === "math" ? 236 : 196;

  const [pos, setPos] = useState<PopoverPlacement>(() =>
    popoverPosition(
      popover.anchor,
      { width: defaultWidth, height: defaultHeight },
      {
        width: typeof window !== "undefined" ? window.innerWidth : 1280,
        height: typeof window !== "undefined" ? window.innerHeight : 800,
      },
    ),
  );

  // Measure the real rendered popover box and re-clamp whenever content grows
  // (e.g. tall KaTeX preview, validation errors, textarea resize) or the
  // viewport resizes so Apply/Cancel stay reachable on screen.
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el || typeof window === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const width = rect.width > 0 ? rect.width : defaultWidth;
      const height = rect.height > 0 ? rect.height : defaultHeight;
      const next = popoverPosition(
        popover.anchor,
        { width, height },
        { width: window.innerWidth, height: window.innerHeight },
      );
      setPos((prev) =>
        prev.left === next.left && prev.top === next.top && prev.placement === next.placement
          ? prev
          : next,
      );
    };
    update();
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [popover, defaultWidth, defaultHeight]);

  // Close on Escape (anywhere) or pointerdown outside the popover (unless the
  // user clicked straight onto a link text inside the editor for an edit link
  // popover — the editor click handler updates or closes it cleanly).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        view?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || panelRef.current?.contains(target)) return;
      // Clicking on the link itself while its edit popover is open lets the user
      // reposition their caret in the link text without closing the popover.
      if (popover.kind === "link" && popover.mode === "edit" && target.closest(".cm-md-link")) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose, popover, view]);

  // Close on editor scroll so the floating card never floats detached from its anchor.
  useEffect(() => {
    if (!view) return;
    const onScroll = () => onClose();
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    return () => view.scrollDOM.removeEventListener("scroll", onScroll);
  }, [view, onClose]);

  const popoverKey =
    popover.kind === "link"
      ? popover.mode === "edit"
        ? `link-edit-${popover.target.from}-${popover.target.to}-${popover.target.url}`
        : `link-create-${popover.from}-${popover.to}`
      : popover.kind === "math"
        ? `math-${popover.target.from}-${popover.target.to}`
        : `image-${popover.target.from}-${popover.target.to}`;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={
        popover.kind === "link"
          ? popover.mode === "edit"
            ? "Edit link"
            : "Insert link"
          : popover.kind === "math"
            ? "Edit math equation"
            : "Edit image"
      }
      data-acm-inline-popover={popover.kind}
      className="fixed z-50 overflow-y-auto rounded-xl border border-[var(--line-strong)] bg-[var(--panel)] p-3 text-[var(--ink)] shadow-[0_10px_28px_rgba(0,0,0,0.18)]"
      style={{
        left: pos.left,
        top: pos.top,
        width: `min(${defaultWidth}px, calc(100vw - 24px))`,
        maxHeight: "calc(100vh - 24px)",
      }}
    >
      {popover.kind === "link" ? (
        <LinkPopoverBody
          key={popoverKey}
          view={view}
          popover={popover}
          onClose={onClose}
          onOpenExternal={onOpenExternal}
        />
      ) : popover.kind === "math" ? (
        <MathPopoverBody
          key={popoverKey}
          view={view}
          popover={popover}
          onClose={onClose}
        />
      ) : (
        <ImagePopoverBody
          key={popoverKey}
          view={view}
          popover={popover}
          onClose={onClose}
        />
      )}
    </div>
  );
}

const inputClass =
  "w-full rounded-md border border-[var(--line-strong)] bg-[var(--bg)] px-2.5 py-1.5 text-base text-[var(--ink)] outline-none placeholder:text-[var(--faint)] focus:border-[var(--accent)] pointer-fine:text-[13px]";

const monoInputClass =
  "w-full rounded-md border border-[var(--line-strong)] bg-[var(--bg)] px-2.5 py-1.5 font-mono text-base text-[var(--ink)] outline-none placeholder:text-[var(--faint)] focus:border-[var(--accent)] pointer-fine:text-[12px]";

const secondaryBtnClass =
  "inline-flex items-center gap-1 rounded-md border border-[var(--line-strong)] bg-[var(--panel)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink)] hover:bg-[var(--line)] disabled:opacity-45 disabled:hover:bg-[var(--panel)]";

const primaryBtnClass =
  "inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[12px] font-medium text-[var(--panel)] hover:opacity-90 disabled:opacity-45";

function ErrorNote({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-1.5 flex items-center gap-1.5 text-[12px] text-[var(--crit-del)]">
      <AlertCircle size={13} className="shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

function LinkPopoverBody({
  view,
  popover,
  onClose,
  onOpenExternal,
}: {
  view: EditorView | null;
  popover: Extract<ActiveInlinePopover, { kind: "link" }>;
  onClose: () => void;
  onOpenExternal: (href: string) => void;
}) {
  const initialText = popover.mode === "edit" ? popover.target.text : popover.initialText;
  const initialUrl = popover.mode === "edit" ? popover.target.url : "";
  const [text, setText] = useState(initialText);
  const [url, setUrl] = useState(initialUrl);
  const [error, setError] = useState<string | null>(null);

  const textRef = useRef<HTMLInputElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (popover.mode !== "edit") return;
    const focusedEl = document.activeElement;
    if (focusedEl === textRef.current || focusedEl === urlRef.current) return;
    setText(popover.target.text);
    setUrl(popover.target.url);
  }, [popover]);

  useEffect(() => {
    if (popover.autoFocus === "text") {
      textRef.current?.focus();
      textRef.current?.select();
    } else if (popover.autoFocus === "url") {
      urlRef.current?.focus();
      urlRef.current?.select();
    }
  }, [popover.autoFocus]);

  const validated = validateLinkUrl(url);
  const openableHref = validated.ok ? validated.href : null;
  const canUnlink = popover.mode === "edit" && planLinkUnlink(popover.target) !== null;

  const apply = (event?: FormEvent) => {
    event?.preventDefault();
    if (!view) return;
    const plan =
      popover.mode === "edit"
        ? planLinkEdit(popover.target, text, url)
        : planLinkCreate(popover.from, popover.to, text, url);
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    if (plan.changes.length > 0) {
      view.dispatch({
        changes: plan.changes,
        selection: EditorSelection.cursor(plan.anchor),
        scrollIntoView: true,
        userEvent: "input.popover",
      });
    }
    onClose();
    view.focus();
  };

  const unlink = () => {
    if (!view || popover.mode !== "edit") return;
    const plan = planLinkUnlink(popover.target);
    if (!plan) return;
    view.dispatch({
      changes: plan.changes,
      selection: EditorSelection.cursor(plan.anchor),
      scrollIntoView: true,
      userEvent: "input.popover",
    });
    onClose();
    view.focus();
  };

  return (
    <form onSubmit={apply}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--ink)]">
          <Link2 size={14} strokeWidth={1.9} aria-hidden="true" />
          <span>{popover.mode === "edit" ? "Link" : "Insert link"}</span>
          {popover.mode === "edit" && popover.target.kind === "reference" ? (
            <span className="rounded bg-[var(--line)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--muted)]">
              [{popover.target.label}]
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => {
            onClose();
            view?.focus();
          }}
          className="rounded p-0.5 text-[var(--muted)] hover:bg-[var(--line)] hover:text-[var(--ink)]"
          aria-label="Close"
          title="Close (Esc)"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">Text</span>
        <input
          ref={textRef}
          type="text"
          aria-label="Link text"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (error) setError(null);
          }}
          placeholder="Link text"
          className={inputClass}
        />
      </label>

      <label className="mt-2 block">
        <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">URL</span>
        <input
          ref={urlRef}
          type="text"
          aria-label="Link URL"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            if (error) setError(null);
          }}
          placeholder="https://example.com"
          className={monoInputClass}
        />
      </label>

      {popover.mode === "edit" && popover.target.kind === "reference" ? (
        <p className="mt-1 text-[11px] text-[var(--muted)]">
          Changing URL updates the <code>[{popover.target.label}]</code> definition.
        </p>
      ) : null}

      {error ? <ErrorNote message={error} /> : null}

      <div className="mt-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {openableHref ? (
            <button
              type="button"
              onClick={() => onOpenExternal(openableHref)}
              className={secondaryBtnClass}
              aria-label="Open link"
              title={`Open ${openableHref} in new tab`}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>Open</span>
            </button>
          ) : null}
          {canUnlink ? (
            <button
              type="button"
              onClick={unlink}
              className={secondaryBtnClass}
              aria-label="Unlink"
              title="Remove link formatting and keep plain text"
            >
              <Unlink size={13} aria-hidden="true" />
              <span>Unlink</span>
            </button>
          ) : null}
        </div>

        <button
          type="submit"
          className={primaryBtnClass}
          aria-label="Apply link"
          title="Apply (Enter)"
        >
          <Check size={13} aria-hidden="true" />
          <span>Apply</span>
        </button>
      </div>
    </form>
  );
}

function MathPopoverBody({
  view,
  popover,
  onClose,
}: {
  view: EditorView | null;
  popover: Extract<ActiveInlinePopover, { kind: "math" }>;
  onClose: () => void;
}) {
  const { target } = popover;
  const [latex, setLatex] = useState(target.latex);
  const [error, setError] = useState<string | null>(null);
  const [syntaxWarning, setSyntaxWarning] = useState<string | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const field = target.display ? textareaRef.current : inputRef.current;
    field?.focus();
    field?.select();
  }, [target.display]);

  // Live KaTeX preview inside the popover.
  useEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    el.replaceChildren();
    const trimmed = latex.trim();
    if (!trimmed) {
      setSyntaxWarning(null);
      return;
    }
    try {
      katex.renderToString(trimmed, {
        displayMode: target.display,
        throwOnError: true,
        strict: "ignore",
      });
      setSyntaxWarning(null);
    } catch (cause) {
      setSyntaxWarning(cause instanceof Error ? cause.message.replace(/^KaTeX parse error:\s*/i, "") : "LaTeX syntax issue");
    }
    if (!appendMath(el, trimmed, target.display)) {
      el.textContent = trimmed;
    }
  }, [latex, target.display]);

  const commit = () => {
    if (!view) return;
    const plan = planMathEdit(target, latex);
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    view.dispatch({
      changes: plan.changes,
      selection: EditorSelection.cursor(plan.anchor),
      scrollIntoView: true,
      userEvent: "input.popover",
    });
    onClose();
    view.focus();
  };

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    commit();
  };

  const onTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      commit();
    }
  };

  return (
    <form onSubmit={onFormSubmit}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--ink)]">
          <Sigma size={14} strokeWidth={1.9} aria-hidden="true" />
          <span>{target.display ? "Display math" : "Inline math"}</span>
        </div>
        <span className="text-[11px] text-[var(--muted)]">
          {target.display ? `${MOD}↵ to apply` : "Enter to apply"}
        </span>
      </div>

      <div
        className="mb-2.5 flex min-h-11 items-center justify-center overflow-x-auto rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[var(--ink)]"
        aria-label="Live math preview"
      >
        {latex.trim() ? (
          <div ref={previewRef} className="max-w-full" />
        ) : (
          <span className="text-[12px] italic text-[var(--faint)]">LaTeX preview</span>
        )}
      </div>

      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">LaTeX</span>
        {target.display ? (
          <textarea
            ref={textareaRef}
            rows={3}
            aria-label="LaTeX expression"
            value={latex}
            onChange={(e) => {
              setLatex(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={onTextareaKeyDown}
            placeholder="\\sum_{i=1}^{n} x_i"
            className={`${monoInputClass} resize-y`}
          />
        ) : (
          <input
            ref={inputRef}
            type="text"
            aria-label="LaTeX expression"
            value={latex}
            onChange={(e) => {
              setLatex(e.target.value);
              if (error) setError(null);
            }}
            placeholder="x^2 + y^2"
            className={monoInputClass}
          />
        )}
      </label>

      {error ? (
        <ErrorNote message={error} />
      ) : syntaxWarning ? (
        <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[var(--warn)]">
          <AlertCircle size={12} className="shrink-0" aria-hidden="true" />
          <span className="truncate" title={syntaxWarning}>
            {syntaxWarning}
          </span>
        </p>
      ) : null}

      <div className="mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            onClose();
            view?.focus();
          }}
          className={secondaryBtnClass}
          aria-label="Cancel"
        >
          <span>Cancel</span>
        </button>

        <button
          type="submit"
          className={primaryBtnClass}
          aria-label="Apply math"
          disabled={!latex.trim()}
        >
          <Check size={13} aria-hidden="true" />
          <span>Apply</span>
        </button>
      </div>
    </form>
  );
}

function ImagePopoverBody({
  view,
  popover,
  onClose,
}: {
  view: EditorView | null;
  popover: Extract<ActiveInlinePopover, { kind: "image" }>;
  onClose: () => void;
}) {
  const { target } = popover;
  const [alt, setAlt] = useState(target.alt);
  const [url, setUrl] = useState(target.url);
  const [error, setError] = useState<string | null>(null);
  const altRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    altRef.current?.focus();
    altRef.current?.select();
  }, []);

  const apply = (event: FormEvent) => {
    event.preventDefault();
    if (!view) return;
    const plan = planImageEdit(target, alt, url);
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    view.dispatch({
      changes: plan.changes,
      selection: EditorSelection.cursor(plan.anchor),
      scrollIntoView: true,
      userEvent: "input.popover",
    });
    onClose();
    view.focus();
  };

  const remove = () => {
    if (!view) return;
    const plan = planImageRemove(target);
    view.dispatch({
      changes: plan.changes,
      selection: EditorSelection.cursor(plan.anchor),
      scrollIntoView: true,
      userEvent: "input.popover",
    });
    onClose();
    view.focus();
  };

  return (
    <form onSubmit={apply}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--ink)]">
          <ImageIcon size={14} strokeWidth={1.9} aria-hidden="true" />
          <span>Edit image</span>
        </div>
        <button
          type="button"
          onClick={() => {
            onClose();
            view?.focus();
          }}
          className="rounded p-0.5 text-[var(--muted)] hover:bg-[var(--line)] hover:text-[var(--ink)]"
          aria-label="Close"
          title="Close (Esc)"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <label className="block">
        <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">Alt text</span>
        <input
          ref={altRef}
          type="text"
          aria-label="Image alt text"
          value={alt}
          onChange={(e) => {
            setAlt(e.target.value);
            if (error) setError(null);
          }}
          placeholder="Describe the image"
          className={inputClass}
        />
      </label>

      <label className="mt-2 block">
        <span className="mb-1 block text-[11px] font-medium text-[var(--muted)]">Path / URL</span>
        <input
          type="text"
          aria-label="Image path or URL"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            if (error) setError(null);
          }}
          placeholder="assets/figure.png"
          className={monoInputClass}
        />
      </label>

      {error ? <ErrorNote message={error} /> : null}

      <div className="mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={remove}
          className={`${secondaryBtnClass} text-[var(--crit-del)]`}
          aria-label="Remove image"
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>Remove</span>
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onClose();
              view?.focus();
            }}
            className={secondaryBtnClass}
            aria-label="Cancel"
          >
            <span>Cancel</span>
          </button>
          <button type="submit" className={primaryBtnClass} aria-label="Apply image">
            <Check size={13} aria-hidden="true" />
            <span>Apply</span>
          </button>
        </div>
      </div>
    </form>
  );
}
