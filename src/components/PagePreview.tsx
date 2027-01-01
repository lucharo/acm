// The start of a document drawn as a small page: enough to recognise it by, never the
// editor. Headings, lists and paragraphs keep their shape; the rest reads as plain text.
import type { ReactNode } from "react";

const PAGE_WIDTH = 620;
const PAGE_HEIGHT = 780;
export const PREVIEW_SCALE = 0.36;

const inline = (text: string) =>
  text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|\*|`)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/[ \t]+(?=[.,;:!?)])/g, ""); // where a comment stood

function block(text: string, key: number): ReactNode {
  const heading = text.match(/^(#{1,6})[ \t]+(.*)/);
  if (heading) {
    const size = heading[1].length === 1 ? "mb-4 text-[33px] leading-tight" : "mb-2 mt-6 text-[24px]";
    return <div key={key} className={`font-semibold tracking-tight ${size}`}>{inline(heading[2])}</div>;
  }
  const lines = text.split("\n");
  if (lines.every((line) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line))) {
    return (
      <div key={key} className="mb-4">
        {lines.map((line, index) => (
          <div key={index} className="mb-1 pl-5 -indent-5">{inline(line.trim().replace(/^[-*+]\s/, "•  "))}</div>
        ))}
      </div>
    );
  }
  const prose = inline(text.replace(/^>[ \t]?/gm, "")).trim();
  return prose ? <p key={key} className="mb-4">{prose}</p> : null;
}

export default function PagePreview({ text }: { text: string }) {
  const body = text.replaceAll("\r\n", "\n").replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  // A heading is a block of its own even with no blank line after it.
  const blocks = body.replace(/^(#{1,6}[ \t].*)$/gm, "\n$1\n").split(/\n\s*\n/).map((part) => part.replace(/^\n+|\n+$/g, ""));
  return (
    <div
      aria-hidden="true"
      className="w-full overflow-hidden bg-[var(--panel)] shadow-sm ring-1 ring-[var(--line-strong)] group-hover:shadow-md"
      style={{ height: PAGE_HEIGHT * PREVIEW_SCALE }}
    >
      <div
        className="break-words px-16 py-14 text-[19px] leading-[1.6]"
        style={{ width: PAGE_WIDTH, transform: `scale(${PREVIEW_SCALE})`, transformOrigin: "0 0" }}
      >
        {blocks.filter(Boolean).map(block)}
      </div>
    </div>
  );
}

export const PREVIEW_WIDTH = PAGE_WIDTH * PREVIEW_SCALE;
export const PREVIEW_HEIGHT = PAGE_HEIGHT * PREVIEW_SCALE;
