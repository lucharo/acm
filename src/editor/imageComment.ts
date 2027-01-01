// ── Commenting on a picture by clicking it (#113) ─────────────────────────────
import type { EditorView } from "@codemirror/view";
import { anchorHighlightFor } from "../lib/criticmarkup";
import { isComment, type CommentThread, type CritToken } from "../lib/types";
import { editableImageAtPos } from "./inlineEditModels";

/** The source range of the rendered image holding a clicked element, or null. */
export function imageRangeAt(view: EditorView, target: Element | null): { from: number; to: number } | null {
  const widget = target?.closest(".cm-md-image");
  if (!widget || !view.dom.contains(widget)) return null;
  const image = editableImageAtPos(view.state, view.posAtDOM(widget));
  return image && { from: image.from, to: image.to };
}

/** The thread on an image: on a highlight that holds it, or written right after it. */
export function imageThread(
  image: { from: number; to: number },
  content: string,
  tokens: readonly CritToken[],
  threads: readonly CommentThread[],
): CommentThread | null {
  const highlight = tokens.find((t) => t.type === "highlight" && t.from <= image.from && t.to >= image.to);
  const comment = tokens.find((t) =>
    isComment(t) && (highlight ? anchorHighlightFor(content, t, [highlight]) : t.from === image.to)
  );
  return threads.find((thread) => thread.comments.some((c) => c.id === comment?.id)) ?? null;
}
