// Bottom-right toast stack — transient feedback for actions with an off-screen
// side effect (an image drop writing a file to disk: "Saved assets/…"). Purely
// presentational; App owns the queue and the auto-dismiss timer.

import type { ToastKind } from "../lib/types";

export interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
  /** Something to do about it, like Undo. */
  action?: { label: string; run: () => void };
}

/** `atTop`: out of the way of a sheet that fills the bottom of a phone. */
export default function ToastStack({ toasts, onDismiss, atTop = false }: { toasts: ToastItem[]; onDismiss: (id: number) => void; atTop?: boolean }) {
  if (toasts.length === 0) return null;
  return (
    <div className={`pointer-events-none fixed right-4 z-50 flex flex-col items-end gap-2 ${atTop ? "top-16" : "bottom-4"}`}>
      {toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={[
            "max-w-sm rounded-lg border px-3 py-2 text-[13px] leading-snug shadow-lg",
            t.kind === "error"
              ? "border-[var(--crit-del)] bg-[var(--panel)] text-[var(--crit-del)]"
              : "border-[var(--line)] bg-[var(--panel)] text-[var(--ink)]",
          ].join(" ")}
        >
          {t.message}
          {t.action ? (
            <button
              type="button"
              onClick={() => {
                onDismiss(t.id);
                t.action!.run();
              }}
              className="pointer-events-auto -my-2 ml-3 min-h-9 font-semibold underline underline-offset-2 pointer-coarse:min-h-11"
            >
              {t.action.label}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
