import { Emoji, GFM, Subscript, Superscript, parser as baseMarkdownParser } from "@lezer/markdown";

import { CriticMarkup } from "../editor/criticMarkupParser";
import { DetailsMarkup } from "./detailsBlocks";

// What the editor's Markdown is made of (`markdownLanguage` and its two extensions).
const editorParser = baseMarkdownParser.configure([GFM, Subscript, Superscript, Emoji, CriticMarkup, DetailsMarkup]);

let kept: { content: string; changes: Map<number, number> } | null = null;

/** The additions and removals the editor shows as changes, end by start. One that starts
 *  in code or an escape, or runs into another block, is plain text there. */
export function shownChanges(content: string): Map<number, number> {
  if (kept?.content !== content) {
    const changes = new Map<number, number>();
    editorParser.parse(content).iterate({
      enter(node) {
        if (node.name === "CMInsert" || node.name === "CMDelete") changes.set(node.from, node.to);
      },
    });
    kept = { content, changes };
  }
  return kept.changes;
}
