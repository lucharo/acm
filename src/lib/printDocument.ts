import { GFM, parser as baseMarkdownParser } from "@lezer/markdown";

import { findDetailsBlocks } from "./detailsBlocks";
import { blankRanges, footnoteDefinitions } from "./footnoteDefinitions";
import { markdownLiteralRanges, positionInRanges } from "./markdownLiteralRanges";
import type { PrintStyle } from "./viewSettings";

export type PrintReferenceSide = "left" | "right";

export interface PrintReference {
  id: string;
  kind: "footnote" | "quote";
  label: string;
  markdown: string;
  side: PrintReferenceSide | null;
}

export interface PrintRow {
  markdown: string;
  references: PrintReference[];
}

export interface PrintDocumentModel {
  style: PrintStyle;
  footnoteLabels: Record<string, string>;
  rows: PrintRow[];
  endnotes: PrintReference[];
}

interface FootnoteDefinition {
  id: string;
  markdown: string;
  from: number;
  to: number;
  firstReference: number;
  label: string;
}

interface InternalReference extends PrintReference {
  sourcePosition: number;
}

interface InternalRow extends PrintRow {
  from: number;
  to: number;
  references: InternalReference[];
}

const markdownParser = baseMarkdownParser.configure(GFM);
const SHORT_QUOTE_LIMIT = 140;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstFootnoteReference(
  source: string,
  id: string,
  protectedRanges: ReturnType<typeof markdownLiteralRanges>,
): number {
  const matcher = new RegExp(`\\[\\^${escapeRegExp(id)}\\]`, "g");
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(source)) !== null) {
    if (!positionInRanges(match.index, protectedRanges)) return match.index;
  }
  return Number.POSITIVE_INFINITY;
}

function extractFootnotes(source: string): {
  body: string;
  definitions: Omit<FootnoteDefinition, "firstReference" | "label">[];
} {
  const notes = footnoteDefinitions(source);
  const definitions = notes.map(({ id, from, to, lines }) => ({
    id,
    markdown: lines.map((line) => line.text).join("\n").trimEnd(),
    from,
    to,
  }));

  return { body: blankRanges(source, notes), definitions };
}

function stripQuoteMarkers(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.replace(/^ {0,3}>[ \t]?/, ""))
    .join("\n")
    .trim();
}

function quoteIsShort(markdown: string): boolean {
  const visible = stripQuoteMarkers(markdown).replace(/\s+/g, " ").trim();
  return visible.length > 0 && visible.length <= SHORT_QUOTE_LIMIT;
}

function assignInitialReferenceSides(rows: InternalRow[]) {
  for (const reference of rows.flatMap((row) => row.references)) reference.side = "right";
  for (const row of rows) {
    row.references.sort((a, b) => a.sourcePosition - b.sourcePosition);
  }
}

/** Odd-numbered book pages use the right outer margin; even pages use the left.
 * `pageIndex` is zero-based because DOM layout math is zero-based. */
export function referenceSideForPage(
  pageIndex: number,
  alternateSides: boolean,
): PrintReferenceSide {
  return alternateSides && pageIndex % 2 === 1 ? "left" : "right";
}

/** Prepare accepted Markdown for browser print without changing source bytes.
 * Simple mode keeps the article flow and collects definitions as endnotes.
 * Tufte mode moves footnotes and short blockquotes into a conservative side rib;
 * long quotations stay in the article so they cannot overflow a narrow margin. */
export function preparePrintDocument(
  markdown: string,
  style: PrintStyle,
  alternateSides: boolean,
): PrintDocumentModel {
  const { body, definitions: rawDefinitions } = extractFootnotes(markdown);
  const protectedRanges = markdownLiteralRanges(body);
  const definitions: FootnoteDefinition[] = rawDefinitions
    .map((definition) => ({
      ...definition,
      firstReference: firstFootnoteReference(body, definition.id, protectedRanges),
      label: "",
    }))
    .sort(
      (a, b) =>
        a.firstReference - b.firstReference ||
        a.from - b.from,
    );
  definitions.forEach((definition, index) => {
    definition.label = String(index + 1);
  });
  const footnoteLabels = Object.fromEntries(
    definitions.map((definition) => [definition.id, definition.label]),
  );

  const rows: InternalRow[] = [];
  let quoteCount = 0;
  const appendNonDetailsRows = (sliceFrom: number, sliceTo: number) => {
    const slice = body.slice(sliceFrom, sliceTo);
    if (!slice.trim()) return;
    const documentNode = markdownParser.parse(slice).topNode;
    for (let block = documentNode.firstChild; block; block = block.nextSibling) {
      const absFrom = sliceFrom + block.from;
      const absTo = sliceFrom + block.to;
      const blockMarkdown = body.slice(absFrom, absTo);
      if (style === "tufte" && block.name === "Blockquote" && quoteIsShort(blockMarkdown)) {
        quoteCount += 1;
        const reference: InternalReference = {
          id: `quote-${quoteCount}`,
          kind: "quote",
          label: "Quote",
          markdown: stripQuoteMarkers(blockMarkdown),
          side: null,
          sourcePosition: absFrom,
        };
        const previous = rows.at(-1);
        if (previous) {
          previous.to = absTo;
          previous.references.push(reference);
        } else {
          rows.push({
            from: absFrom,
            to: absTo,
            markdown: "",
            references: [reference],
          });
        }
        continue;
      }
      rows.push({
        from: absFrom,
        to: absTo,
        markdown: blockMarkdown,
        references: [],
      });
    }
  };

  const topDetails = findDetailsBlocks(body).filter((block) => block.depth === 0);
  if (topDetails.length === 0) {
    appendNonDetailsRows(0, body.length);
  } else {
    let cursor = 0;
    for (const details of topDetails) {
      if (details.from > cursor) appendNonDetailsRows(cursor, details.from);
      rows.push({
        from: details.from,
        to: details.to,
        markdown: body.slice(details.from, details.to),
        references: [],
      });
      cursor = details.to;
    }
    if (cursor < body.length) appendNonDetailsRows(cursor, body.length);
  }

  const endnotes: InternalReference[] = [];
  for (const definition of definitions) {
    const reference: InternalReference = {
      id: definition.id,
      kind: "footnote",
      label: definition.label,
      markdown: definition.markdown,
      side: null,
      sourcePosition: Number.isFinite(definition.firstReference)
        ? definition.firstReference
        : definition.from,
    };
    if (style === "simple") {
      endnotes.push(reference);
      continue;
    }
    const row =
      rows.find(
        (candidate) =>
          reference.sourcePosition >= candidate.from &&
          reference.sourcePosition <= candidate.to,
      ) ?? rows.at(-1);
    if (row) row.references.push(reference);
    else {
      rows.push({
        from: reference.sourcePosition,
        to: reference.sourcePosition,
        markdown: "",
        references: [reference],
      });
    }
  }

  if (style === "tufte") assignInitialReferenceSides(rows);

  return {
    style,
    footnoteLabels,
    rows: rows.map(({ markdown: rowMarkdown, references }) => ({
      markdown: rowMarkdown,
      references: references.map(({ sourcePosition: _sourcePosition, ...reference }) => reference),
    })),
    endnotes: endnotes.map(({ sourcePosition: _sourcePosition, ...reference }) => reference),
  };
}
