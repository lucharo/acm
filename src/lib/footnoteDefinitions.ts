import { markdownLiteralRanges } from "./markdownLiteralRanges";

interface SourceLine {
  from: number;
  to: number;
  text: string;
}

export interface FootnoteSource {
  id: string;
  /** From the start of the label's line to the end of the note's last line, its line break
   *  included. */
  from: number;
  to: number;
  /** The note's own Markdown line by line, without its label or indent, and where each
   *  line's text starts in the document. */
  lines: { text: string; from: number }[];
}

function sourceLines(source: string): SourceLine[] {
  const chunks = source.match(/[^\n]*(?:\n|$)/g) ?? [];
  const lines: SourceLine[] = [];
  let from = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    const rawText = chunk.endsWith("\n") ? chunk.slice(0, -1) : chunk;
    lines.push({ from, to: from + chunk.length, text: rawText.replace(/\r$/, "") });
    from += chunk.length;
  }
  return lines;
}

/** Every footnote written out in a document: `[^id]: text`, and the indented lines and
 *  paragraphs under it. The print view and Insert footnote both read notes with this. */
export function footnoteDefinitions(source: string): FootnoteSource[] {
  const lines = sourceLines(source);
  const literals = markdownLiteralRanges(source);
  const notes: FootnoteSource[] = [];

  for (let i = 0; i < lines.length; ) {
    const { from, text } = lines[i];
    const match = /^(([ \t]*)\[\^([^\]\s]+)\]:[ \t]*)(.*)$/.exec(text);
    const label = from + text.indexOf("[");
    // Markdown alone pairs a backtick in one note with one in the next, but a span that
    // starts in a note ends with it.
    const inNote = (pos: number) => notes.some((note) => pos >= note.from && pos < note.to);
    if (!match || literals.some((r) => label >= r.from && label < r.to && (r.block || !inNote(r.from)))) {
      i += 1;
      continue;
    }
    const note: FootnoteSource = {
      id: match[3],
      from,
      to: lines[i].to,
      lines: [{ text: match[4], from: from + match[1].length }],
    };
    const add = (line: SourceLine, indent: number) => {
      note.lines.push({ text: line.text.slice(indent), from: line.from + indent });
      note.to = line.to;
    };
    // A note in a nested list has the list's indent, and its further lines have that and more.
    const outer = /^ {0,3}$/.test(match[2]) ? "" : match[2];
    const further = new RegExp(`^${outer}(?: {4}|\\t)`);
    let next = i + 1;
    while (next < lines.length) {
      const indent = further.exec(lines[next].text);
      if (indent) {
        add(lines[next], indent[0].length);
      } else {
        let lookahead = next;
        while (lookahead < lines.length && lines[lookahead].text.trim() === "") lookahead += 1;
        if (lookahead === next || lookahead === lines.length || !further.test(lines[lookahead].text)) break;
        add(lines[next], lines[next].text.length);
      }
      next += 1;
    }
    notes.push(note);
    i = next;
  }
  return notes;
}

/** `source` with ranges blanked out: every offset and line break stays where it was.
 *  Lezer and String#slice use UTF-16 code-unit offsets. split("") preserves those offsets;
 *  spreading would collapse surrogate pairs and shift every range after an emoji or other
 *  non-BMP character. */
export function blankRanges(source: string, ranges: readonly { from: number; to: number }[]): string {
  const text = source.split("");
  for (const range of ranges) {
    for (let i = range.from; i < range.to; i += 1) {
      if (text[i] !== "\n" && text[i] !== "\r") text[i] = " ";
    }
  }
  return text.join("");
}
