// ── ACM editor theme ──────────────────────────────────────────────────────────
// A minimalist, high-density, typographic look. Prose in a comfortable serif,
// generous line-height, a centred ~680px content column with right padding that
// leaves room for the comment sidebar. All CriticMarkup colours come from the
// CSS variables already defined in src/index.css (single palette, no drift).
//
// Line wrapping on. Hidden markdown markers (handled by markdownPreview.ts) and
// hidden comment markup (criticMarkupView.ts) leave no visual gap — these
// `cm-crit-*` rules only style what stays visible.

import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

export const acmTheme: Extension = EditorView.theme(
  {
    "&": {
      color: "var(--ink)",
      backgroundColor: "transparent",
      fontSize: "16px",
    },
    "&.cm-focused": {
      outline: "none",
    },
    ".cm-scroller": {
      fontFamily: "var(--editor-font)",
      lineHeight: "1.68",
      overflow: "auto",
    },
    // Centred prose column. The comment sidebar is its own panel, so the editor
    // only needs a modest right gutter for the comment-anchor glyphs + connectors.
    ".cm-content": {
      maxWidth: "720px",
      // Bottom margin = extra scroll reach when comment cards stack below the
      // last line (set by App from the sidebar's overflow report). A margin —
      // not min-height — so the page sheet never stretches past the prose; the
      // reach reads as desk/background, and scroll range still covers the cards.
      margin: "0 auto var(--acm-scroll-reach, 0px)",
      padding: "3.5rem 2.5rem 6rem 2.5rem",
      caretColor: "var(--ink)",
    },
    ".cm-line": {
      padding: "0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--ink)",
      borderLeftWidth: "2px",
    },
    "::selection": {
      backgroundColor: "var(--cm-selection)",
    },
    // The browser's native selection belongs to whichever control has focus. When
    // the review composer takes focus, this mapped mark keeps its anchor visible,
    // with the same colourblind-safe bottom accent as an active comment highlight.
    ".cm-composer-anchor": {
      backgroundColor: "var(--cm-selection)",
      boxShadow: "inset 0 -2px 0 var(--crit-comment)",
      borderRadius: "2px",
    },

    // ── Markdown live-preview classes (styled by markdownPreview.ts marks) ──────
    ".cm-md-h1": {
      fontSize: "1.9em",
      fontWeight: "700",
      letterSpacing: "-0.012em",
      lineHeight: "1.25",
    },
    ".cm-md-h2": {
      fontSize: "1.3em",
      fontWeight: "600",
      letterSpacing: "-0.012em",
      lineHeight: "1.3",
    },
    ".cm-md-h3": {
      fontSize: "1.1em",
      fontWeight: "600",
      letterSpacing: "-0.012em",
      lineHeight: "1.35",
    },
    ".cm-md-h4, .cm-md-h5, .cm-md-h6": {
      fontSize: "1.05em",
      fontWeight: "650",
    },
    ".cm-md-strong": { fontWeight: "700" },
    ".cm-md-em": { fontStyle: "italic" },
    ".cm-md-underline": { textDecoration: "underline" },
    ".cm-md-strike": { textDecoration: "line-through" },
    // Quiet inline code: a faint tint, no box edge, so it reads as part of
    // the sentence rather than a grey block (#79).
    ".cm-md-code": {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: "0.86em",
      background: "color-mix(in srgb, var(--ink) 5%, transparent)",
      borderRadius: "3px",
      padding: "0.05em 0.22em",
    },
    ".cm-math-widget": {
      color: "inherit",
      cursor: "pointer",
      borderRadius: "4px",
      transition: "background-color 100ms ease, box-shadow 100ms ease",
    },
    ".cm-math-widget:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
    },
    // Block widgets carry their vertical spacing as PADDING, never margin:
    // CodeMirror measures a block's height with getBoundingClientRect, which
    // leaves margins out, so a margin desyncs the height map and everything
    // placed from it drifts under every block (#70).
    ".cm-math-widget .katex-display": {
      margin: "0",
      padding: "0.55em 0",
      overflowX: "auto",
      overflowY: "hidden",
    },
    ".cm-md-quote": {
      color: "var(--muted)",
      fontStyle: "italic",
    },
    // A blockquote line gets a left rule. Applied per line via line decoration.
    ".cm-md-quote-line": {
      borderLeft: "3px solid var(--line-strong)",
      paddingLeft: "1rem",
      "--cm-ln-inset": "calc(1rem + 3px)", // keeps line numbers in their column
    },
    // Rendered list bullet (replaces a `- `/`* `/`+ ` marker + trailing space).
    ".cm-md-bullet": {
      color: "var(--muted)",
      paddingRight: "0.5em",
    },
    // GFM task list checkbox widget (replaces `- [ ] ` or `[ ] `). High-contrast
    // monochrome box + crisp checkmark + line-through text — colourblind-safe in
    // both light and dark themes without relying on hue.
    ".cm-md-task-box": {
      display: "inline-flex",
      alignItems: "center",
      verticalAlign: "-0.16em",
      marginRight: "0.45em",
      userSelect: "none",
    },
    ".cm-md-task-box--ordered": {
      marginLeft: "0.1em",
    },
    ".cm-md-task-checkbox": {
      appearance: "none",
      WebkitAppearance: "none",
      boxSizing: "border-box",
      position: "relative",
      width: "1.02em",
      height: "1.02em",
      margin: "0",
      border: "1.5px solid var(--muted)",
      borderRadius: "3.5px",
      backgroundColor: "transparent",
      cursor: "pointer",
      transition: "background-color 100ms ease, border-color 100ms ease",
    },
    ".cm-md-task-checkbox:hover": {
      borderColor: "var(--ink)",
      backgroundColor: "color-mix(in srgb, var(--ink) 6%, transparent)",
    },
    ".cm-md-task-checkbox:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
    },
    ".cm-md-task-checkbox:checked": {
      backgroundColor: "var(--ink)",
      borderColor: "var(--ink)",
    },
    ".cm-md-task-checkbox:checked::after": {
      content: '""',
      position: "absolute",
      left: "0.28em",
      top: "0.08em",
      width: "0.28em",
      height: "0.55em",
      borderRight: "2px solid var(--panel)",
      borderBottom: "2px solid var(--panel)",
      transform: "rotate(42deg)",
    },
    ".cm-md-task-done": {
      color: "var(--muted)",
      textDecoration: "line-through",
      textDecorationColor: "color-mix(in srgb, var(--muted) 75%, transparent)",
      textDecorationThickness: "1px",
    },
    ".cm-md-link": {
      color: "var(--author-0)",
      textDecoration: "underline",
      textUnderlineOffset: "2px",
    },
    "&.cm-mod-held .cm-md-link-openable": {
      cursor: "pointer",
    },
    // Footnotes: `[^id]` references and `[^id]:` labels are clickable (jump to the
    // note / back to the reference — see footnotes.ts). Colour lives here directly
    // now that unresolved `[…]` nodes no longer receive `.cm-md-link`.
    ".cm-footnote-ref, .cm-footnote-def-label": {
      color: "var(--author-0)",
      cursor: "pointer",
    },
    ".cm-footnote-ref:hover, .cm-footnote-def-label:hover": {
      textDecoration: "underline",
      textUnderlineOffset: "2px",
    },
    // Beside a note being written: back to its mark (footnoteInsert.ts).
    ".cm-footnote-back": {
      marginLeft: "0.6em",
      padding: "0.1em 0.6em",
      border: "1px solid var(--line-strong)",
      borderRadius: "6px",
      background: "var(--panel)",
      color: "var(--muted)",
      fontFamily: "inherit",
      fontSize: "0.8em",
      whiteSpace: "nowrap",
      cursor: "pointer",
    },
    // Brief highlight on the target a footnote jump lands on.
    ".cm-footnote-flash": {
      backgroundColor: "var(--crit-hl-bg-strong)",
      borderRadius: "3px",
    },
    // Bionic-reading: emboldened word-leads (toggled in settings).
    ".cm-bionic": {
      fontWeight: "560", // lighter than bold, so long passages stay calm (#79)
    },
    // Spell check: a red wavy underline under a misspelled word (editor/spellcheck.ts).
    // Decoration-only, so it layers cleanly over any prose — including green
    // insertions or yellow highlights. skip-ink off keeps the wave continuous.
    ".cm-spell-error": {
      textDecoration: "underline",
      textDecorationStyle: "wavy",
      textDecorationColor: "var(--spell)",
      textDecorationSkipInk: "none",
      textUnderlineOffset: "2px",
    },
    // Rendered inline image (replaces `![alt](url)` always in rich preview —
    // markdownPreview.ts ImageWidget). Hovering or clicking reveals the subtle
    // `✎` edit chip matching rendered tables; zero reflow on edit.
    ".cm-md-image": {
      position: "relative",
      display: "inline-block",
      maxWidth: "100%",
      verticalAlign: "text-bottom",
    },
    ".cm-md-image img": {
      maxWidth: "100%",
      maxHeight: "60vh",
      display: "block",
      borderRadius: "6px",
      cursor: "pointer",
      transition: "box-shadow 120ms ease",
    },
    ".cm-md-image--selected img": {
      boxShadow: "0 0 0 2px var(--accent)",
    },
    ".cm-md-image-edit": {
      appearance: "none",
      position: "absolute",
      top: "6px",
      right: "6px",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "1.65rem",
      height: "1.65rem",
      border: "0",
      borderRadius: "999px",
      backgroundColor: "var(--panel)",
      color: "var(--ink)",
      boxShadow: "0 1px 4px rgba(0, 0, 0, 0.2), 0 0 0 1px var(--line-strong)",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      fontSize: "0.82em",
      cursor: "pointer",
      opacity: "0",
      transition: "opacity 100ms ease, background-color 100ms ease",
      zIndex: "2",
    },
    ".cm-md-image-edit:hover": {
      backgroundColor: "var(--line)",
    },
    ".cm-md-image:hover .cm-md-image-edit, .cm-md-image:focus-within .cm-md-image-edit, .cm-md-image--selected .cm-md-image-edit": {
      opacity: "1",
    },
    ".cm-md-image-edit:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
      opacity: "1",
    },
    // A reference whose file didn't load — show the path, don't vanish.
    ".cm-md-image-missing": {
      color: "var(--muted)",
      backgroundColor: "var(--line)",
      borderRadius: "4px",
      padding: "0.05em 1.9em 0.05em 0.45em",
      fontSize: "0.85em",
      fontFamily: "ui-monospace, monospace",
    },
    ".cm-md-image-missing .cm-md-image-edit": {
      top: "50%",
      right: "3px",
      transform: "translateY(-50%)",
      width: "1.3rem",
      height: "1.3rem",
      fontSize: "0.78em",
    },
    // Parsed GFM table (markdownPreview.ts TableWidget). The fixed layout and
    // anywhere wrapping keep wide content inside the prose column.
    ".cm-md-table-wrap": {
      boxSizing: "border-box",
      width: "100%",
      maxWidth: "100%",
      overflow: "hidden",
      cursor: "default",
      position: "relative",
    },
    ".cm-md-table": {
      width: "100%",
      maxWidth: "100%",
      tableLayout: "fixed",
      borderCollapse: "collapse",
      fontFamily: "var(--editor-font)",
      fontSize: "0.94em",
      lineHeight: "1.45",
    },
    ".cm-md-table th, .cm-md-table td": {
      border: "1px solid var(--line-strong)",
      padding: "0.38em 0.55em",
      verticalAlign: "top",
      overflowWrap: "break-word",
      wordBreak: "normal",
      cursor: "text",
      outline: "none",
      transition: "background-color 120ms ease, box-shadow 120ms ease",
      position: "relative",
    },
    "@media (hover: hover)": {
      ".cm-math-widget:hover": {
        backgroundColor: "color-mix(in srgb, var(--ink) 5%, transparent)",
        boxShadow: "0 0 0 1px var(--line-strong)",
      },
      ".cm-md-table th:hover, .cm-md-table td:hover": {
        boxShadow: "inset 0 0 0 1px var(--accent)",
      },
      ".cm-md-details-bar--folded:hover, .cm-md-details-bar--open:hover, .cm-md-details-bar--inline-open:hover": {
        backgroundColor: "color-mix(in srgb, var(--ink) 4.6%, var(--panel))",
        borderColor: "color-mix(in srgb, var(--ink) 20%, var(--line-strong))",
      },
    },
    ".cm-md-table th": {
      backgroundColor: "var(--line)",
      fontWeight: "700",
      color: "var(--ink)",
    },
    ".cm-md-table td": {
      backgroundColor: "var(--panel)",
    },
    ".cm-md-table-cell-commented": {
      boxShadow: "inset 3px 0 0 var(--crit-comment)",
      backgroundColor: "var(--crit-hl-bg)",
    },
    ".cm-md-table-action": {
      appearance: "none",
      border: "0",
      borderRadius: "999px",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      cursor: "pointer",
    },
    ".cm-md-table-edit, .cm-md-table-comment-add": {
      position: "absolute",
      top: "2px",
      width: "1.3rem",
      height: "1.3rem",
      backgroundColor: "var(--panel)",
      boxShadow: "0 0 0 1px var(--line-strong)",
      opacity: "0",
      transition: "opacity 100ms ease",
    },
    ".cm-md-table-edit": {
      right: "1.55rem",
      color: "var(--muted)",
      fontSize: "0.78em",
    },
    ".cm-md-table-comment-marker": {
      marginLeft: "0.35em",
      backgroundColor: "transparent",
      padding: "0 0.12em",
      color: "var(--crit-comment)",
      fontSize: "0.72em",
      verticalAlign: "super",
    },
    ".cm-md-table-comment-add": {
      right: "2px",
      color: "var(--crit-comment)",
    },
    ".cm-md-table th:hover .cm-md-table-edit, .cm-md-table td:hover .cm-md-table-edit, .cm-md-table th:hover .cm-md-table-comment-add, .cm-md-table td:hover .cm-md-table-comment-add, .cm-md-table th:focus-within .cm-md-table-edit, .cm-md-table td:focus-within .cm-md-table-edit, .cm-md-table th:focus-within .cm-md-table-comment-add, .cm-md-table td:focus-within .cm-md-table-comment-add": {
      opacity: "1",
    },
    ".cm-md-table-action:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
      opacity: "1",
    },
    ".cm-md-table-cell-input": {
      boxSizing: "border-box",
      width: "100%",
      minWidth: "0",
      border: "0",
      borderRadius: "3px",
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
      backgroundColor: "var(--panel)",
      color: "var(--ink)",
      font: "inherit",
      lineHeight: "inherit",
      padding: "0",
    },
    ".cm-md-table a": {
      color: "var(--accent)",
      textDecoration: "underline",
      textUnderlineOffset: "0.12em",
    },
    ".cm-md-table code": {
      borderRadius: "3px",
      backgroundColor: "var(--line)",
      padding: "0.08em 0.25em",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: "0.9em",
    },
    ".cm-md-html-block": {
      boxSizing: "border-box",
      width: "100%",
      maxWidth: "100%",
      padding: "0.35em 0", // padding, not margin (#70)
      color: "var(--ink)",
      fontFamily: "var(--editor-font)",
      fontSize: "0.94em",
      lineHeight: "1.5",
    },
    ".cm-md-code-block": {
      boxSizing: "border-box",
      width: "100%",
      maxWidth: "100%",
      padding: "0.55em 0", // padding, not margin (#70)
      color: "var(--ink)",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: "0.88em",
      lineHeight: "1.5",
    },
    ".cm-md-code-block pre": {
      boxSizing: "border-box",
      maxWidth: "100%",
      margin: "0",
      overflowX: "auto",
      border: "0",
      borderRadius: "6px",
      backgroundColor: "color-mix(in srgb, var(--ink) 4%, transparent)",
      padding: "0.7em 0.85em",
      whiteSpace: "pre-wrap",
      overflowWrap: "anywhere",
    },
    ".cm-md-code-block code": {
      font: "inherit",
    },
    ".cm-md-code-block code[data-language]::before": {
      content: "attr(data-language)",
      display: "block",
      marginBottom: "0.35em",
      color: "var(--faint)",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      fontSize: "0.78em",
      fontWeight: "500",
    },
    ".cm-rich-html-table": {
      width: "100%",
      maxWidth: "100%",
      tableLayout: "fixed",
      borderCollapse: "collapse",
    },
    ".cm-rich-html-table th, .cm-rich-html-table td": {
      border: "1px solid var(--line-strong)",
      padding: "0.5em 0.65em",
      verticalAlign: "top",
    },
    ".cm-rich-html-table ul, .cm-rich-html-table ol": {
      margin: "0",
      paddingLeft: "1.25em",
    },
    ".cm-rich-html-table li + li": {
      marginTop: "0.25em",
    },

    // ── Collapsible <details> / <summary> blocks (detailsFold.ts) ──────────────
    // Outer block widget wrappers use padding, never margin, so CodeMirror's
    // height map stays exact (#70). Sober hairline container matching ACM's
    // editorial page in both light and dark themes; chevron orientation carries
    // open/closed state without relying on colour.
    ".cm-md-details-folded": {
      boxSizing: "border-box",
      width: "100%",
      padding: "0.35em 0",
      userSelect: "none",
    },
    ".cm-md-details-folded--inline": {
      display: "inline-flex",
      width: "auto",
      padding: "0",
      verticalAlign: "baseline",
    },
    ".cm-md-details-header": {
      boxSizing: "border-box",
      width: "100%",
      padding: "0.35em 0 0 0",
      userSelect: "none",
    },
    ".cm-md-details-footer": {
      boxSizing: "border-box",
      width: "100%",
      padding: "0 0 0.35em 0",
      userSelect: "none",
    },
    ".cm-md-details-nested": {
      borderLeft: "1px solid var(--line-strong)",
      borderRight: "1px solid var(--line-strong)",
      backgroundColor: "color-mix(in srgb, var(--ink) 1.2%, var(--panel))",
      paddingLeft: "1rem",
      paddingRight: "1rem",
    },
    ".cm-md-details-bar": {
      boxSizing: "border-box",
      display: "flex",
      alignItems: "center",
      gap: "0.45em",
      width: "100%",
      padding: "0.46em 0.72em",
      border: "1px solid var(--line-strong)",
      backgroundColor: "color-mix(in srgb, var(--ink) 2.6%, var(--panel))",
      color: "var(--ink)",
      fontFamily: "var(--editor-font)",
      fontSize: "0.96em",
      lineHeight: "1.45",
      textAlign: "left",
      transition: "background-color 110ms ease, border-color 110ms ease",
    },
    ".cm-md-details-bar--folded": {
      appearance: "none",
      borderRadius: "6px",
      cursor: "pointer",
    },
    ".cm-md-details-bar--open": {
      justifyContent: "space-between",
      borderRadius: "6px 6px 0 0",
      borderBottom: "1px solid var(--line)",
      padding: "0.42em 0.55em 0.42em 0.72em",
    },
    ".cm-md-details-inline-header": {
      display: "inline-flex",
      alignItems: "center",
      marginRight: "0.48em",
      verticalAlign: "baseline",
      userSelect: "none",
    },
    ".cm-md-details-bar--inline-open": {
      display: "inline-flex",
      width: "auto",
      padding: "0.08em 0.42em",
      borderRadius: "4px",
      gap: "0.35em",
    },
    ".cm-md-details-bar--open .cm-md-details-toggle, .cm-md-details-bar--inline-open .cm-md-details-toggle": {
      appearance: "none",
      border: "0",
      background: "transparent",
      padding: "0",
      margin: "0",
      display: "flex",
      alignItems: "center",
      gap: "0.45em",
      flex: "1 1 auto",
      minWidth: "0",
      color: "inherit",
      font: "inherit",
      textAlign: "left",
      cursor: "pointer",
      borderRadius: "4px",
    },
    ".cm-md-details-toggle:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
    },
    ".cm-md-details-chevron": {
      display: "inline-block",
      flex: "0 0 auto",
      width: "11px",
      height: "11px",
      color: "var(--muted)",
    },
    ".cm-md-details-summary": {
      fontWeight: "600",
      color: "var(--ink)",
      overflowWrap: "break-word",
      minWidth: "0",
    },
    ".cm-md-details-summary code": {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: "0.86em",
      backgroundColor: "color-mix(in srgb, var(--ink) 6%, transparent)",
      borderRadius: "3px",
      padding: "0.05em 0.24em",
    },
    ".cm-md-details-edit": {
      appearance: "none",
      flex: "0 0 auto",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "1.45rem",
      height: "1.45rem",
      border: "0",
      borderRadius: "999px",
      backgroundColor: "transparent",
      color: "var(--muted)",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      fontSize: "0.82em",
      cursor: "pointer",
      opacity: "0",
      transition: "opacity 100ms ease, background-color 100ms ease, color 100ms ease",
    },
    ".cm-md-details-edit:hover": {
      backgroundColor: "var(--line)",
      color: "var(--ink)",
    },
    ".cm-md-details-bar:hover .cm-md-details-edit, .cm-md-details-bar:focus-within .cm-md-details-edit": {
      opacity: "1",
    },
    ".cm-md-details-edit:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
      opacity: "1",
    },
    // Touch-safe 16px default prevents iOS focus zoom; fine-pointer desktop matches header font.
    ".cm-md-details-summary-input": {
      boxSizing: "border-box",
      flex: "1 1 auto",
      minWidth: "0",
      border: "1px solid var(--line-strong)",
      borderRadius: "4px",
      backgroundColor: "var(--panel)",
      color: "var(--ink)",
      fontFamily: "var(--editor-font)",
      fontSize: "16px",
      fontWeight: "600",
      lineHeight: "1.35",
      padding: "0.1em 0.4em",
      outline: "2px solid var(--accent)",
      outlineOffset: "1px",
    },
    "@media (pointer: fine)": {
      ".cm-md-details-summary-input": {
        fontSize: "inherit",
      },
    },
    ".cm-line.cm-md-details-body-line": {
      borderLeft: "1px solid var(--line-strong)",
      borderRight: "1px solid var(--line-strong)",
      backgroundColor: "color-mix(in srgb, var(--ink) 1.2%, var(--panel))",
      paddingLeft: "1.1rem",
      paddingRight: "1rem",
      "--cm-ln-inset": "calc(1.1rem + 1px)",
    },
    ".cm-line.cm-md-details-body-line.cm-md-details-body-first": {
      paddingTop: "0.5em",
    },
    ".cm-line.cm-md-details-body-line.cm-md-details-body-last": {
      paddingBottom: "0.22em",
    },
    ".cm-line.cm-md-details-body-line.cm-md-quote-line": {
      borderLeft: "1px solid var(--line-strong)",
      boxShadow: "inset 3px 0 0 var(--line-strong)",
      paddingLeft: "1.75rem",
      "--cm-ln-inset": "calc(1.75rem + 1px)",
    },
    ".cm-line.cm-md-details-body-line.cm-md-details-body-nested": {
      boxShadow:
        "inset 1rem 0 0 color-mix(in srgb, var(--ink) 1.2%, var(--panel)), inset -1rem 0 0 color-mix(in srgb, var(--ink) 1.2%, var(--panel)), inset calc(1rem + 1px) 0 0 var(--line-strong), inset calc(-1rem - 1px) 0 0 var(--line-strong)",
      paddingLeft: "2.1rem",
      paddingRight: "2rem",
      "--cm-ln-inset": "calc(2.1rem + 1px)",
    },
    ".cm-md-details-inner-block": {
      borderLeft: "1px solid var(--line-strong)",
      borderRight: "1px solid var(--line-strong)",
      backgroundColor: "color-mix(in srgb, var(--ink) 1.2%, var(--panel))",
      paddingLeft: "1.1rem",
      paddingRight: "1rem",
    },
    ".cm-md-details-cap": {
      boxSizing: "border-box",
      height: "6px",
      border: "1px solid var(--line-strong)",
      borderTop: "0",
      borderRadius: "0 0 6px 6px",
      backgroundColor: "color-mix(in srgb, var(--ink) 1.2%, var(--panel))",
    },
    ".cm-md-details-cap--empty": {
      height: "auto",
      padding: "0.42em 0.95rem 0.5em",
    },
    ".cm-md-details-inline-empty": {
      display: "inline-flex",
      alignItems: "center",
      marginLeft: "6px",
      verticalAlign: "middle",
    },
    ".cm-md-details-empty-add": {
      appearance: "none",
      border: "0",
      background: "transparent",
      padding: "0",
      color: "var(--muted)",
      fontFamily: "var(--editor-font)",
      fontSize: "0.9em",
      fontStyle: "italic",
      cursor: "pointer",
    },
    ".cm-md-details-empty-add:hover": {
      color: "var(--ink)",
    },
    ".cm-line.cm-md-details-singleline": {
      border: "1px solid var(--line-strong)",
      borderRadius: "6px",
      backgroundColor: "color-mix(in srgb, var(--ink) 1.2%, var(--panel))",
      padding: "0.42em 0.72em",
      "--cm-ln-inset": "calc(0.72em + 1px)",
    },
    ".cm-rich-details": {
      border: "1px solid var(--line-strong)",
      borderRadius: "6px",
      padding: "0.45em 0.75em",
      margin: "0.45em 0",
      backgroundColor: "color-mix(in srgb, var(--ink) 1.5%, var(--panel))",
    },
    ".cm-rich-details > summary": {
      fontWeight: "600",
      color: "var(--ink)",
      cursor: "pointer",
    },
    ".cm-rich-details-body": {
      marginTop: "0.4em",
    },
    ".cm-rich-details-body > :first-child": {
      marginTop: "0",
    },
    ".cm-rich-details-body > :last-child": {
      marginBottom: "0",
    },
    // Substitution arrow rendered in place of `~>`.
    ".cm-md-sub-arrow": {
      color: "var(--muted)",
      padding: "0 0.18em",
      fontWeight: "600",
    },

    // ── CriticMarkup mark classes ───────────────────────────────────────────────
    // An inline addition is green, underlined text: no box, so a one-line
    // addition (a sentence, a list item) sits in the flow of the text (#79).
    ".cm-crit-ins": {
      color: "var(--crit-ins)",
      textDecoration: "underline",
      textDecorationThickness: "2px",
      textUnderlineOffset: "3px",
    },
    // The widget's outer element holds the spacing as padding (#70); the
    // bordered card is the inner section.
    ".cm-crit-block": {
      padding: "0.55em 0",
    },
    ".cm-crit-block-ins": {
      boxSizing: "border-box",
      width: "100%",
      padding: "0.5em 0.7em 0.65em",
      border: "1px solid color-mix(in srgb, var(--crit-ins) 35%, var(--line))",
      borderLeft: "3px solid var(--crit-ins)",
      borderRadius: "7px",
      backgroundColor: "var(--crit-ins-bg)",
      color: "var(--ink)",
      cursor: "pointer",
    },
    ".cm-crit-block-toolbar": {
      display: "flex",
      alignItems: "center",
      gap: "0.6rem",
      marginBottom: "0.4em",
      fontFamily: "ui-sans-serif, -apple-system, sans-serif",
    },
    ".cm-crit-block-label": {
      color: "var(--crit-ins)",
      fontSize: "0.78em",
      fontWeight: "600",
    },
    // The card's ✓ / ✗ stay in view, unlike an inline suggestion's hover pair, and are
    // the size of the margin card's.
    ".cm-crit-block-actions": {
      display: "flex",
      alignItems: "center",
      gap: "0.3rem",
    },
    ".cm-crit-block-actions > button": {
      position: "relative",
      padding: "0",
      width: "1.5rem",
      height: "1.5rem",
      fontSize: "0.8rem",
    },
    ".cm-crit-block-actions > button:focus-visible": {
      outline: "2px solid var(--accent)",
      outlineOffset: "2px",
    },
    ".cm-crit-block-content > :first-child": {
      marginTop: "0",
    },
    ".cm-crit-block-content > :last-child": {
      marginBottom: "0",
    },
    ".cm-crit-block-content h1, .cm-crit-block-content h2, .cm-crit-block-content h3, .cm-crit-block-content h4, .cm-crit-block-content h5, .cm-crit-block-content h6": {
      margin: "0.35em 0 0.25em",
      color: "var(--ink)",
      fontFamily: "var(--editor-font)",
      fontWeight: "700",
      lineHeight: "1.25",
    },
    ".cm-crit-block-content h1": { fontSize: "1.55em" },
    ".cm-crit-block-content h2": { fontSize: "1.35em" },
    ".cm-crit-block-content h3": { fontSize: "1.18em" },
    ".cm-crit-block-content p": {
      margin: "0.3em 0",
    },
    ".cm-crit-block-content ul, .cm-crit-block-content ol": {
      margin: "0.3em 0",
      paddingLeft: "1.5em",
    },
    ".cm-crit-block-content ul": {
      listStyleType: "disc",
    },
    ".cm-crit-block-content ol": {
      listStyleType: "decimal",
    },
    ".cm-crit-block-content li > p": {
      margin: "0.12em 0",
    },
    ".cm-crit-block-content ul > li.cm-rich-task-item, .cm-md-html-block ul > li.cm-rich-task-item": {
      listStyleType: "none",
    },
    ".cm-rich-task": {
      display: "flex",
      alignItems: "baseline",
      gap: "0.45em",
    },
    ".cm-rich-task-checkbox": {
      appearance: "none",
      WebkitAppearance: "none",
      boxSizing: "border-box",
      position: "relative",
      flex: "0 0 auto",
      width: "0.95em",
      height: "0.95em",
      margin: "0",
      transform: "translateY(0.14em)",
      border: "1.5px solid var(--muted)",
      borderRadius: "3px",
      backgroundColor: "transparent",
    },
    ".cm-rich-task-checkbox:checked": {
      backgroundColor: "var(--ink)",
      borderColor: "var(--ink)",
    },
    ".cm-rich-task-checkbox:checked::after": {
      content: '""',
      position: "absolute",
      left: "0.24em",
      top: "0.06em",
      width: "0.26em",
      height: "0.5em",
      borderRight: "2px solid var(--panel)",
      borderBottom: "2px solid var(--panel)",
      transform: "rotate(42deg)",
    },
    ".cm-rich-task-text--done": {
      color: "var(--muted)",
      textDecoration: "line-through",
      textDecorationColor: "color-mix(in srgb, var(--muted) 75%, transparent)",
    },
    ".cm-crit-block-content a": {
      color: "var(--accent)",
      textDecoration: "underline",
      textUnderlineOffset: "0.12em",
    },
    ".cm-crit-block-content code": {
      borderRadius: "3px",
      backgroundColor: "var(--panel)",
      padding: "0.08em 0.25em",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: "0.9em",
    },
    ".cm-crit-del": {
      color: "var(--crit-del)",
      backgroundColor: "var(--crit-del-bg)",
      textDecoration: "line-through",
      borderRadius: "3px",
      padding: "0.02em 0.06em",
    },
    ".cm-crit-sub-old": {
      color: "var(--crit-del)",
      backgroundColor: "var(--crit-del-bg)",
      textDecoration: "line-through",
      borderRadius: "3px 0 0 3px",
      padding: "0.02em 0.06em",
    },
    ".cm-crit-sub-new": {
      color: "var(--crit-ins)",
      backgroundColor: "var(--crit-ins-bg)",
      borderRadius: "0 3px 3px 0",
      padding: "0.02em 0.06em",
    },
    ".cm-crit-hl": {
      backgroundColor: "color-mix(in srgb, var(--crit-hl-bg) 70%, transparent)",
      borderRadius: "3px",
      padding: "0.02em 0.06em",
    },
    // Active comment's anchor — a subtle bottom accent (not a full ring, which read
    // as too heavy), so the focused span stands out just a touch.
    ".cm-crit-hl--active": {
      boxShadow: "inset 0 -2px 0 var(--crit-comment)",
    },
    // Busier span — carries a multi-comment thread. A lightness step down on the
    // same hue (colourblind-safe density cue), like GDocs darkening regions with
    // more comments. Sits under --active/--seen, which override the feel as needed.
    ".cm-crit-hl--busy": {
      backgroundColor: "var(--crit-hl-bg)",
    },
    // …but an ACTIVE busy span keeps its bottom accent: equal-specificity --active
    // and --busy both set boxShadow, so without this the later --busy ring would win
    // and the focused span would lose its underline. A compound (two-class) rule wins
    // on specificity regardless of source order.
    ".cm-crit-hl--active.cm-crit-hl--busy": {
      boxShadow: "inset 0 -2px 0 var(--crit-comment)",
    },
    // Seen comment's anchor — colourblind-safe: muted neutral fill + a dotted
    // underline (lightness + texture, NOT hue), so reviewed spans read as "done".
    ".cm-crit-hl--seen": {
      backgroundColor: "var(--line)",
      color: "var(--muted)",
      textDecoration: "underline dotted",
      textDecorationColor: "var(--faint)",
      textUnderlineOffset: "2px",
    },

    // ── Inline accept / reject pill buttons ─────────────────────────────────────
    // Inline ✓/✗ float just above the end of their suggestion, take no room
    // in the line, and appear only on the line under the pointer (or with
    // keyboard focus), so a paragraph of suggestions reads as prose; the cards
    // keep their own buttons. Absolute with no offsets keeps the box at its
    // place in the text. Touch screens show them inline (rule below).
    ".cm-crit-controls": {
      display: "inline-flex",
      position: "absolute",
      // The shift is measured on hover, so adjacent pairs never cover each other.
      transform: "translate(calc(-0.6em + var(--crit-controls-shift, 0px)), -1.05em)",
      gap: "2px",
      padding: "1px",
      borderRadius: "999px",
      backgroundColor: "var(--panel)",
      boxShadow: "0 1px 4px rgba(0, 0, 0, 0.18)",
      userSelect: "none",
      opacity: "0",
      pointerEvents: "none",
      transition: "opacity 120ms ease",
      zIndex: "2",
    },
    ".cm-line:hover .cm-crit-controls, .cm-crit-controls:focus-within": {
      opacity: "1",
      pointerEvents: "auto",
    },
    ".cm-crit-accept, .cm-crit-reject": {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "1.15em",
      height: "1.15em",
      fontSize: "0.72em",
      lineHeight: "1",
      borderRadius: "999px",
      border: "1px solid var(--line-strong)",
      cursor: "pointer",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      transition: "background-color 80ms ease, color 80ms ease",
    },
    ".cm-crit-accept": {
      color: "var(--crit-ins)",
      backgroundColor: "var(--panel)",
    },
    ".cm-crit-accept:hover": {
      color: "var(--panel)",
      backgroundColor: "var(--crit-ins)",
      borderColor: "var(--crit-ins)",
    },
    ".cm-crit-reject": {
      color: "var(--crit-del)",
      backgroundColor: "var(--panel)",
    },
    ".cm-crit-reject:hover": {
      color: "var(--panel)",
      backgroundColor: "var(--crit-del)",
      borderColor: "var(--crit-del)",
    },

    // ── Comment anchor (replaces hidden comment markup) ─────────────────────────
    // A small, subtle dot rather than an emoji — stacked comments read as a tidy
    // row of dots instead of a crowd of 💬. The active thread's dots are emphasised
    // by criticMarkupView via the cm-crit-comment-anchor--active class.
    ".cm-crit-comment-anchor": {
      display: "inline-block",
      width: "6px",
      height: "6px",
      marginLeft: "2px",
      borderRadius: "50%",
      backgroundColor: "var(--crit-comment)",
      opacity: "0.45",
      verticalAlign: "super",
      cursor: "pointer",
      transition: "opacity 80ms ease, transform 80ms ease",
    },
    ".cm-crit-comment-anchor:hover": {
      opacity: "0.9",
      transform: "scale(1.25)",
    },
    ".cm-crit-comment-anchor--active": {
      opacity: "1",
      transform: "scale(1.25)",
    },
    // A long stack of dots (more than DOT_STACK_LIMIT comments in a row) folds
    // into one small pill with the count, so a busy discussion still stands out.
    ".cm-crit-comment-anchor.cm-crit-comment-anchor--count": {
      width: "auto",
      height: "auto",
      padding: "0 0.32em",
      borderRadius: "999px",
      color: "#fff",
      opacity: "0.85",
      fontFamily: "ui-sans-serif, -apple-system, system-ui, sans-serif",
      fontSize: "0.62em",
      fontWeight: "600",
      lineHeight: "1.45",
    },
    ".cm-crit-comment-anchor--folded": {
      display: "none",
    },
    // A point comment (no highlighted span) is a small "Note" pill, so it can
    // be found in the text; clicking it opens its card (#79). Two classes, so
    // the phone-width dot size below does not shrink it.
    ".cm-crit-comment-anchor.cm-crit-comment-anchor--point": {
      width: "auto",
      height: "auto",
      padding: "0 0.35em",
      borderRadius: "999px",
      color: "#fff",
      opacity: "1",
      verticalAlign: "0.1em",
      fontFamily: "ui-sans-serif, -apple-system, system-ui, sans-serif",
      fontSize: "0.68em",
      lineHeight: "1.5",
    },
    ".cm-crit-comment-anchor--point::before": {
      content: '"Note"',
    },

    // An image and the comments on it, as one box: the dots sit in the image's bottom
    // right corner (the pencil has the top right) and take no room, so a comment never
    // moves the page. The panel disc keeps a dot clear on light and dark pictures.
    ".cm-crit-image-box": {
      display: "inline-block",
      position: "relative",
      maxWidth: "100%",
      verticalAlign: "baseline",
    },
    ".cm-crit-image-box .cm-crit-hl": {
      backgroundColor: "transparent",
      boxShadow: "none",
      padding: "0",
    },
    ".cm-crit-image-box .cm-crit-hl--active img": {
      boxShadow: "0 0 0 2px var(--crit-comment)",
    },
    ".cm-crit-image-box > .cm-crit-comment-anchor": {
      position: "absolute",
      bottom: "8px",
      right: "calc(8px + var(--dots-after, 0) * 20px)",
      width: "18px",
      height: "18px",
      margin: "0",
      boxSizing: "border-box",
      border: "4px solid var(--panel)",
      backgroundColor: "var(--crit-comment)",
      boxShadow: "0 1px 4px rgba(0, 0, 0, 0.25), 0 0 0 1px var(--line-strong)",
      opacity: "1",
      zIndex: "2",
    },
    ".cm-crit-image-box > .cm-crit-comment-anchor.cm-crit-comment-anchor--count": {
      width: "auto",
      height: "auto",
      border: "0",
    },
    // A comment written right after an image is on the image: a dot, not a "Note" pill.
    ".cm-crit-image-box > .cm-crit-comment-anchor.cm-crit-comment-anchor--point": {
      width: "18px",
      height: "18px",
      padding: "0",
    },
    ".cm-crit-image-box > .cm-crit-comment-anchor--point::before": {
      content: "none",
    },
    // A file that did not load is a line of text: its dot follows it, as in text.
    ".cm-crit-image-box:has(.cm-md-image-missing) > .cm-crit-comment-anchor": {
      position: "static",
      marginLeft: "4px",
    },

    // ── Inline SUGGEST: pair (renders like a native substitution) ───────────────
    // The struck "old" half reuses .cm-crit-sub-old (on the anchor highlight); this
    // widget supplies the green "new" half (.cm-crit-sub-new) + ✓/✗ + an optional
    // discussion dot. Keep it baseline-aligned so it sits in the text flow.
    ".cm-crit-suggest": {
      display: "inline",
    },
    // "or" separator before a COMPETING suggestion on the same span, so two
    // proposals never read as one concatenated wording.
    ".cm-crit-suggest-or": {
      color: "var(--muted)",
      fontStyle: "italic",
      fontSize: "0.8em",
      margin: "0 0.35em 0 0.15em",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
    },
    // Suggestion-group membership chip (⛓N) — informational; group-wide controls
    // live on the sidebar card.
    ".cm-crit-suggest-group": {
      marginLeft: "4px",
      color: "var(--muted)",
      fontSize: "0.72em",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      verticalAlign: "baseline",
    },
    // Empty-replacement suggestion = "delete this span" — a muted marker, not green.
    ".cm-crit-suggest-del": {
      color: "var(--muted)",
      fontStyle: "italic",
      fontSize: "0.85em",
      padding: "0.02em 0.06em",
    },
    // The "has discussion" badge — a 💬 + message count, so accepting inline never
    // silently bypasses an unread parent/sibling comment. Overrides the dot visuals
    // of .cm-crit-comment-anchor (kept only for click routing) into a small text pill.
    ".cm-crit-suggest-thread": {
      width: "auto",
      height: "auto",
      marginLeft: "5px",
      padding: "0 0.35em",
      borderRadius: "999px",
      backgroundColor: "transparent",
      color: "var(--crit-comment)",
      opacity: "0.75",
      fontSize: "0.72em",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      verticalAlign: "baseline",
      transform: "none",
    },

    // ── Phone-width reading ─────────────────────────────────────────────────────
    // On a ~390px screen the desktop 3rem side gutters trap prose in a thin column.
    // Pull the gutters in (and the top in a touch) so text uses the width. Lives
    // inside the theme — style-mod still scopes these to the editor's generated
    // class, so they tie specificity with the base rule and win by source order
    // (no fight with index.css). Comes LAST in the spec so it overrides .cm-content.
    "@media (max-width: 640px)": {
      "&": { fontSize: "16px" },
      ".cm-content": {
        padding: "1.25rem 1.1rem 5rem 1.1rem",
      },
      ".cm-md-table": {
        fontSize: "0.88em",
      },
      ".cm-md-table th, .cm-md-table td": {
        padding: "0.3em 0.24em",
      },
    },
    "@media (hover: none)": {
      ".cm-md-table-comment-add, .cm-md-image-edit, .cm-md-details-edit": {
        opacity: "1",
      },
      // (always on show here, so it follows the cell's words instead of lying on them)
      ".cm-md-table-comment-add": {
        position: "static",
        marginLeft: "0.35em",
      },
      ".cm-crit-controls": {
        position: "static",
        transform: "none",
        margin: "0 0.15em 0 0.3em",
        padding: "0",
        boxShadow: "none",
        backgroundColor: "transparent",
        opacity: "1",
        pointerEvents: "auto",
      },
      // The "Added" card has room for what a line of prose lacks: a finger-sized
      // target round each button (44px, the two side by side without overlap).
      ".cm-crit-block-actions": {
        gap: "18px",
        marginLeft: "0.4rem",
      },
      ".cm-crit-block-actions > button": {
        width: "26px",
        height: "26px",
      },
      ".cm-crit-block-actions > button::after": {
        content: '""',
        position: "absolute",
        inset: "-10px",
      },
    },
    // Fatten inline review affordances through tablet widths. Inline controls
    // cannot reach 44px without breaking prose, but the surrounding suggestion or
    // highlighted span is also tappable, so this keeps the compact fallback usable.
    "@media (max-width: 900px)": {
      ".cm-crit-accept, .cm-crit-reject": {
        width: "1.65rem",
        height: "1.65rem",
        fontSize: "0.85em",
      },
      ".cm-crit-comment-anchor": {
        width: "9px",
        height: "9px",
        marginLeft: "3px",
      },
    },
  },
  { dark: false },
);

// Page view (toggled in settings): the page's edges show, Docs-style — a
// panel-coloured sheet with a hairline edge and a soft shadow on a light grey
// desk — plus the page-break markers. Sits AFTER acmTheme in the extension
// array, and the earlier theme wins any shared property, so the sheet's width
// and padding are acmTheme's; this theme adds only the edges and the desk (#39).
export const pageTheme: Extension = EditorView.theme({
  ".cm-scroller": {
    backgroundColor: "var(--desk)",
    padding: "1.5rem 0 4rem",
  },
  ".cm-content": {
    backgroundColor: "var(--panel)",
    border: "1px solid var(--line)",
    borderRadius: "2px",
    boxShadow: "0 1px 3px rgba(0, 0, 0, 0.06)",
    minHeight: "70vh", // a fresh/short doc still reads as a page
  },
  // On a phone the page runs edge to edge: no desk margin or sheet edge.
  "@media (max-width: 640px)": {
    ".cm-scroller": {
      padding: "0.5rem 0 4rem",
      backgroundColor: "var(--panel)",
    },
    ".cm-content": {
      border: "none",
      borderRadius: "0",
      boxShadow: "none",
    },
  },
});
