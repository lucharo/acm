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

/** `place`: on a phone they stand above its buttons, or under the header while a sheet fills the bottom. */
export default function ToastStack({ toasts, onDismiss, place = "corner" }: { toasts: ToastItem[]; onDismiss: (id: number) => void; place?: "corner" | "above-buttons" | "under-header" }) {
  if (toasts.length === 0) return null;
  return (
    <div className={`pointer-events-none fixed right-4 z-50 flex flex-col items-end gap-2 ${{ corner: "bottom-4", "above-buttons": "bottom-18", "under-header": "top-32" }[place]}`}>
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
