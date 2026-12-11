import { describe, expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import type { ChangeSpec } from "@codemirror/state";

import { CriticMarkup } from "./criticMarkupParser";
import { resolveLinkAtPos } from "./markdownLinks";
import { standaloneInsertionTokensField } from "./standaloneInsertion";
import {
  editableImageAtPos,
  editableLinkAtPos,
  editableMathAtPos,
  planImageEdit,
  planImageRemove,
  planLinkCreate,
  planLinkEdit,
  planLinkUnlink,
  planMathEdit,
} from "./inlineEditModels";

function stateOf(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [CriticMarkup] }),
      standaloneInsertionTokensField,
    ],
  });
}

function applyChanges(state: EditorState, changes: ChangeSpec[]): string {
  return state.update({ changes }).state.doc.toString();
}

describe("editableLinkAtPos and link edit plans", () => {
  test("resolves inline links, preserves title, edits text + URL, and unlinks cleanly", () => {
    const doc = 'Read [CommonMark](https://spec.commonmark.org/ "Spec") today.';
    const state = stateOf(doc);
    const link = editableLinkAtPos(state, doc.indexOf("CommonMark") + 2);

    expect(link).toEqual({
      kind: "inline",
      from: 5,
      to: 54,
      text: "CommonMark",
      url: "https://spec.commonmark.org/",
      title: '"Spec"',
      href: "https://spec.commonmark.org/",
    });

    const edited = planLinkEdit(link!, "CM Spec [v0.31]", "https://spec.commonmark.org/0.31.2/");
    expect("error" in edited).toBe(false);
    if (!("error" in edited)) {
      expect(applyChanges(state, edited.changes)).toBe(
        'Read [CM Spec \\[v0.31\\]](https://spec.commonmark.org/0.31.2/ "Spec") today.',
      );
    }

    const unlinked = planLinkUnlink(link!);
    expect(unlinked).not.toBeNull();
    expect(applyChanges(state, unlinked!.changes)).toBe("Read CommonMark today.");
  });

  test("resolves and updates autolinks, upgrading to inline link when custom text is given", () => {
    const doc = "Visit <https://example.com/a> now.";
    const state = stateOf(doc);
    const link = editableLinkAtPos(state, doc.indexOf("example.com") + 2);

    expect(link?.kind).toBe("autolink");
    expect(link?.url).toBe("https://example.com/a");

    const sameText = planLinkEdit(link!, "https://example.com/b", "https://example.com/b");
    expect("error" in sameText).toBe(false);
    if (!("error" in sameText)) {
      expect(applyChanges(state, sameText.changes)).toBe("Visit <https://example.com/b> now.");
    }

    const customText = planLinkEdit(link!, "Example", "https://example.com/b");
    expect("error" in customText).toBe(false);
    if (!("error" in customText)) {
      expect(applyChanges(state, customText.changes)).toBe(
        "Visit [Example](https://example.com/b) now.",
      );
    }

    // Unlinking `<https://example.com/a>` would leave a GFM bare URL that immediately
    // re-links; planLinkUnlink suppresses unlink rather than producing a no-op.
    expect(planLinkUnlink(link!)).toBeNull();

    const urlLabelState = stateOf("See [https://example.com/a](https://example.com/b) here.");
    const urlLabel = editableLinkAtPos(urlLabelState, 8)!;
    expect(planLinkUnlink(urlLabel)).toBeNull();
  });

  test("resolves defined reference links and updates definition URL + label in one transaction", () => {
    const doc = [
      "See [the guide][guide] and [guide].",
      "",
      "[guide]: https://commonmark.org/help/",
    ].join("\n");
    const state = stateOf(doc);

    const full = editableLinkAtPos(state, doc.indexOf("the guide") + 2);
    expect(full?.kind).toBe("reference");
    if (full?.kind === "reference") {
      expect(full.label).toBe("guide");
      expect(full.url).toBe("https://commonmark.org/help/");
      expect(full.style).toBe("full");

      const updated = planLinkEdit(full, "CommonMark Guide", "https://spec.commonmark.org/");
      expect("error" in updated).toBe(false);
      if (!("error" in updated)) {
        expect(applyChanges(state, updated.changes)).toBe(
          ["See [CommonMark Guide][guide] and [guide].", "", "[guide]: https://spec.commonmark.org/"].join("\n"),
        );
      }

      const unlinked = planLinkUnlink(full);
      expect(applyChanges(state, unlinked!.changes)).toBe(
        ["See the guide and [guide].", "", "[guide]: https://commonmark.org/help/"].join("\n"),
      );
    }

    const shortcut = editableLinkAtPos(state, doc.indexOf("[guide].") + 2);
    expect(shortcut?.kind).toBe("reference");
    if (shortcut?.kind === "reference") {
      const updated = planLinkEdit(shortcut, "Quick guide", "https://commonmark.org/help/");
      expect("error" in updated).toBe(false);
      if (!("error" in updated)) {
        expect(applyChanges(state, updated.changes)).toBe(
          ["See [the guide][guide] and [Quick guide][guide].", "", "[guide]: https://commonmark.org/help/"].join("\n"),
        );
      }
    }
  });

  test("returns null for unresolved bracketed notes, reference definitions, and unsafe links", () => {
    const doc = [
      "Keep **[run C]** and [bad](javascript:alert(1)) out.",
      "",
      "[ref]: https://example.com/def",
    ].join("\n");
    const state = stateOf(doc);

    expect(editableLinkAtPos(state, doc.indexOf("run C") + 1)).toBeNull();
    expect(editableLinkAtPos(state, doc.indexOf("bad") + 1)).toBeNull();
    expect(editableLinkAtPos(state, doc.indexOf("https://example.com/def") + 4)).toBeNull();
  });

  test("creates a new link from selected text or empty caret and rejects unsafe/empty URLs", () => {
    const doc = "Check specification here.";
    const state = stateOf(doc);
    const from = doc.indexOf("specification");
    const to = from + "specification".length;

    const created = planLinkCreate(from, to, "specification", "https://spec.commonmark.org/");
    expect("error" in created).toBe(false);
    if (!("error" in created)) {
      expect(applyChanges(state, created.changes)).toBe(
        "Check [specification](https://spec.commonmark.org/) here.",
      );
    }

    const withSpaces = planLinkCreate(from, to, "guide", "https://example.com/my doc.pdf");
    expect("error" in withSpaces).toBe(false);
    if (!("error" in withSpaces)) {
      expect(applyChanges(state, withSpaces.changes)).toBe(
        "Check [guide](<https://example.com/my doc.pdf>) here.",
      );
    }

    expect("error" in planLinkCreate(from, to, "x", "")).toBe(true);
    expect("error" in planLinkCreate(from, to, "x", "javascript:alert(1)")).toBe(true);
  });

  test("handles relative inline links without requiring an external href", () => {
    const doc = "Jump to [methods](#methods) now.";
    const state = stateOf(doc);
    const link = editableLinkAtPos(state, doc.indexOf("methods") + 1);

    expect(link).toEqual({
      kind: "inline",
      from: 8,
      to: 27,
      text: "methods",
      url: "#methods",
      title: null,
      href: null,
    });
    const edited = planLinkEdit(link!, "experimental setup", "#setup");
    expect("error" in edited).toBe(false);
    if (!("error" in edited)) {
      expect(applyChanges(state, edited.changes)).toBe("Jump to [experimental setup](#setup) now.");
    }
  });

  test("preserves nested image syntax in link labels on URL change or edited caption", () => {
    const doc = "Click [![alt](img.png)](https://example.com/old) here.";
    const state = stateOf(doc);
    const link = editableLinkAtPos(state, doc.indexOf("alt"));
    expect(link?.kind).toBe("inline");
    expect(link?.text).toBe("![alt](img.png)");

    const urlOnly = planLinkEdit(link!, "![alt](img.png)", "https://example.com/new");
    expect("error" in urlOnly).toBe(false);
    if (!("error" in urlOnly)) {
      expect(applyChanges(state, urlOnly.changes)).toBe(
        "Click [![alt](img.png)](https://example.com/new) here.",
      );
    }

    const withCaption = planLinkEdit(link!, "![alt](img.png) caption", "https://example.com/new");
    expect("error" in withCaption).toBe(false);
    if (!("error" in withCaption)) {
      expect(applyChanges(state, withCaption.changes)).toBe(
        "Click [![alt](img.png) caption](https://example.com/new) here.",
      );
    }

    // Angle-bracket destinations containing unbalanced parens and quoted titles
    // must stay intact as nested images when editing the surrounding link label.
    const angleDoc = 'Click [![alt](<assets/plot(1.png> "t)itle")](https://example.com) here.';
    const angleState = stateOf(angleDoc);
    const angleLink = editableLinkAtPos(angleState, angleDoc.indexOf("alt"));
    expect(angleLink?.kind).toBe("inline");
    const angleCaption = planLinkEdit(
      angleLink!,
      '![alt](<assets/plot(1.png> "t)itle") caption [1]',
      "https://example.com",
    );
    expect("error" in angleCaption).toBe(false);
    if (!("error" in angleCaption)) {
      const next = applyChanges(angleState, angleCaption.changes);
      expect(next).toBe(
        'Click [![alt](<assets/plot(1.png> "t)itle") caption \\[1\\]](https://example.com) here.',
      );
      expect(resolveLinkAtPos(stateOf(next), next.indexOf("caption"))?.href).toBe(
        "https://example.com/",
      );
    }
  });

  test("escapes HTML-entity-shaped substrings and backslashes in destinations so round-trip URLs stay exact", () => {
    const cases = [
      "https://example.com/?q=&copy;",
      "https://example.com/?a=1&amp;b=2",
      "https://example.com/?x=&#38;&y=&#x26;",
      "https://example.com/a\\b",
      "https://example.com/a\\&copy;",
      "https://example.com/a\\(",
      "https://example.com/a\\)",
      "https://example.com/path)paren",
      "https://example.com/my file.pdf",
    ];
    for (const url of cases) {
      const created = planLinkCreate(0, 0, "Link", url);
      expect("error" in created).toBe(false);
      if ("error" in created) continue;
      const doc = applyChanges(stateOf(""), created.changes);
      const nextState = stateOf(doc);
      const resolved = resolveLinkAtPos(nextState, 2);
      const editable = editableLinkAtPos(nextState, 2);
      expect(resolved?.displayUrl).toBe(url);
      expect(editable?.url).toBe(url);
    }
  });

  test("serializes www. and bare email shorthand with explicit https:// and mailto: schemes while keeping relative paths", () => {
    const web = planLinkCreate(0, 0, "Example", "www.example.com");
    expect("error" in web).toBe(false);
    if (!("error" in web)) {
      const doc = applyChanges(stateOf(""), web.changes);
      expect(doc).toBe("[Example](https://www.example.com)");
      expect(resolveLinkAtPos(stateOf(doc), 2)?.href).toBe("https://www.example.com/");
    }

    const email = planLinkCreate(0, 0, "Support", "person@example.com");
    expect("error" in email).toBe(false);
    if (!("error" in email)) {
      const doc = applyChanges(stateOf(""), email.changes);
      expect(doc).toBe("[Support](mailto:person@example.com)");
      expect(resolveLinkAtPos(stateOf(doc), 2)?.href).toBe("mailto:person@example.com");
    }

    const rel = planLinkCreate(0, 0, "Guide", "./guide.md");
    expect("error" in rel).toBe(false);
    if (!("error" in rel)) {
      expect(applyChanges(stateOf(""), rel.changes)).toBe("[Guide](./guide.md)");
    }
  });

  test("escapes odd trailing backslashes in link labels so the closing bracket stays valid", () => {
    const created = planLinkCreate(0, 0, "C:\\", "https://example.com");
    expect("error" in created).toBe(false);
    if (!("error" in created)) {
      const doc = applyChanges(stateOf(""), created.changes);
      expect(doc).toBe("[C:\\\\](https://example.com)");
      const state = stateOf(doc);
      expect(resolveLinkAtPos(state, 2)?.href).toBe("https://example.com/");
      expect(editableLinkAtPos(state, 2)?.kind).toBe("inline");
    }
  });

  test("preserves brackets inside inline code spans when editing link text", () => {
    const doc = "See [`array[0]`](https://example.com) here.";
    const state = stateOf(doc);
    const link = editableLinkAtPos(state, doc.indexOf("array"))!;

    const edited = planLinkEdit(link, "`array[1]`", "https://example.com");
    expect("error" in edited).toBe(false);
    if (!("error" in edited)) {
      expect(applyChanges(state, edited.changes)).toBe("See [`array[1]`](https://example.com) here.");
    }

    const mixed = planLinkEdit(link, "``a `b` [1]`` [outside]", "https://example.com");
    expect("error" in mixed).toBe(false);
    if (!("error" in mixed)) {
      expect(applyChanges(state, mixed.changes)).toBe(
        "See [``a `b` [1]`` \\[outside\\]](https://example.com) here.",
      );
    }
  });

  test("upgrades bare links to inline Markdown links when the updated URL cannot stay a GFM bare URL", () => {
    const doc = "Visit https://example.com now.";
    const state = stateOf(doc);
    const bare = editableLinkAtPos(state, doc.indexOf("example.com"))!;
    expect(bare.kind).toBe("bare");

    // Localhost URLs are not parsed as bare GFM URLs -> must serialize as inline link.
    const localEdit = planLinkEdit(bare, "", "http://localhost:3000/help");
    expect("error" in localEdit).toBe(false);
    if (!("error" in localEdit)) {
      const nextDoc = applyChanges(state, localEdit.changes);
      expect(nextDoc).toBe("Visit [http://localhost:3000/help](http://localhost:3000/help) now.");
      expect(resolveLinkAtPos(stateOf(nextDoc), nextDoc.indexOf("localhost"))?.href).toBe(
        "http://localhost:3000/help",
      );
    }

    // Relative paths also upgrade to inline Markdown links.
    const relEdit = planLinkEdit(bare, "", "./guide.md");
    expect("error" in relEdit).toBe(false);
    if (!("error" in relEdit)) {
      expect(applyChanges(state, relEdit.changes)).toBe("Visit [./guide.md](./guide.md) now.");
    }

    // Dotted-hostname HTTP(S) URLs stay bare when text matches URL.
    const dottedEdit = planLinkEdit(bare, "", "https://example.org/docs");
    expect("error" in dottedEdit).toBe(false);
    if (!("error" in dottedEdit)) {
      expect(applyChanges(state, dottedEdit.changes)).toBe("Visit https://example.org/docs now.");
    }
  });
});

describe("editableMathAtPos and math edit plans", () => {
  test("edits inline math cleanly, trimming outer whitespace and rejecting unescaped $", () => {
    const doc = "Compute $x^2 + 1$ now.";
    const state = stateOf(doc);
    const math = editableMathAtPos(state, doc.indexOf("x^2"));

    expect(math).toEqual({
      from: 8,
      to: 17,
      latex: "x^2 + 1",
      display: false,
      multiline: false,
    });

    const edited = planMathEdit(math!, "  \\alpha + \\beta  ");
    expect("error" in edited).toBe(false);
    if (!("error" in edited)) {
      expect(applyChanges(state, edited.changes)).toBe("Compute $\\alpha + \\beta$ now.");
    }

    expect("error" in planMathEdit(math!, "   ")).toBe(true);
    expect("error" in planMathEdit(math!, "a $ b")).toBe(true);
  });

  test("resolves the clicked equation for adjacent math spans ($x$$y$)", () => {
    const doc = "$x$$y$";
    const state = stateOf(doc);
    expect(editableMathAtPos(state, 0)).toEqual({
      from: 0,
      to: 3,
      latex: "x",
      display: false,
      multiline: false,
    });
    expect(editableMathAtPos(state, 3)).toEqual({
      from: 3,
      to: 6,
      latex: "y",
      display: false,
      multiline: false,
    });
  });

  test("edits single-line and multiline display math while preserving block formatting", () => {
    const single = "Before\n\n$$E = mc^2$$\n\nAfter";
    const sState = stateOf(single);
    const sMath = editableMathAtPos(sState, single.indexOf("E = mc^2"));
    expect(sMath?.display).toBe(true);
    expect(sMath?.multiline).toBe(false);
    const sEdited = planMathEdit(sMath!, "a^2 + b^2 = c^2");
    expect("error" in sEdited).toBe(false);
    if (!("error" in sEdited)) {
      expect(applyChanges(sState, sEdited.changes)).toBe("Before\n\n$$a^2 + b^2 = c^2$$\n\nAfter");
    }

    const multi = "Before\n\n$$\n\\sum_{i=1}^n i\n$$\n\nAfter";
    const mState = stateOf(multi);
    const mMath = editableMathAtPos(mState, multi.indexOf("\\sum"));
    expect(mMath?.multiline).toBe(true);
    const mEdited = planMathEdit(mMath!, "\\int_0^1 x\\,dx");
    expect("error" in mEdited).toBe(false);
    if (!("error" in mEdited)) {
      expect(applyChanges(mState, mEdited.changes)).toBe("Before\n\n$$\n\\int_0^1 x\\,dx\n$$\n\nAfter");
    }

    // Single-line display math ending in an odd trailing backslash would escape the closing `$$`.
    expect("error" in planMathEdit(sMath!, "y\\")).toBe(true);
    // Even trailing backslashes (LaTeX line break `\\`) and multiline equations remain valid.
    const doubleSlash = planMathEdit(sMath!, "x\\\\");
    expect("error" in doubleSlash).toBe(false);
    if (!("error" in doubleSlash)) {
      expect(applyChanges(sState, doubleSlash.changes)).toBe("Before\n\n$$x\\\\$$\n\nAfter");
    }
  });
});

describe("editableImageAtPos and image edit plans", () => {
  test("resolves, edits, and removes inline images while preserving optional titles", () => {
    const doc = 'Figure ![Signal curve](diagram.png "Fig 1") below.';
    const state = stateOf(doc);
    const img = editableImageAtPos(state, doc.indexOf("Signal"));

    expect(img).toEqual({
      from: 7,
      to: 43,
      alt: "Signal curve",
      url: "diagram.png",
      title: '"Fig 1"',
    });

    const edited = planImageEdit(img!, "Step response [2x]", "assets/response.png");
    expect("error" in edited).toBe(false);
    if (!("error" in edited)) {
      expect(applyChanges(state, edited.changes)).toBe(
        'Figure ![Step response \\[2x\\]](assets/response.png "Fig 1") below.',
      );
    }

    const removed = planImageRemove(img!);
    expect(applyChanges(state, removed.changes)).toBe("Figure  below.");

    expect("error" in planImageEdit(img!, "alt", "")).toBe(true);
    expect("error" in planImageEdit(img!, "alt", "javascript:alert(1)")).toBe(true);

    const spaced = planImageEdit(img!, "My plot", "assets/my plot.png");
    expect("error" in spaced).toBe(false);
    if (!("error" in spaced)) {
      const nextDoc = applyChanges(state, spaced.changes);
      expect(nextDoc).toBe('Figure ![My plot](<assets/my plot.png> "Fig 1") below.');
      const roundTrip = editableImageAtPos(stateOf(nextDoc), nextDoc.indexOf("My plot"));
      expect(roundTrip?.url).toBe("assets/my plot.png");
    }

    const trailingSlash = planImageEdit(img!, "C:\\", "diagram.png");
    expect("error" in trailingSlash).toBe(false);
    if (!("error" in trailingSlash)) {
      const nextDoc = applyChanges(state, trailingSlash.changes);
      expect(nextDoc).toBe('Figure ![C:\\\\](diagram.png "Fig 1") below.');
      expect(editableImageAtPos(stateOf(nextDoc), nextDoc.indexOf("C:"))?.url).toBe("diagram.png");
    }

    // Alt text containing a URL must never shadow the real destination after `(`.
    const urlAltDoc = "See ![https://example.com](pic.png) and ![https://example.com][ref]\n\n[ref]: other.png";
    const urlAltState = stateOf(urlAltDoc);
    const urlAltImg = editableImageAtPos(urlAltState, urlAltDoc.indexOf("example.com"));
    expect(urlAltImg).toEqual({
      from: 4,
      to: 35,
      alt: "https://example.com",
      url: "pic.png",
      title: null,
    });
    const altOnly = planImageEdit(urlAltImg!, "Updated caption", urlAltImg!.url);
    expect("error" in altOnly).toBe(false);
    if (!("error" in altOnly)) {
      expect(applyChanges(urlAltState, altOnly.changes)).toBe(
        "See ![Updated caption](pic.png) and ![https://example.com][ref]\n\n[ref]: other.png",
      );
    }
    // Reference-style images whose alt text holds a URL are not inline images.
    expect(editableImageAtPos(urlAltState, urlAltDoc.lastIndexOf("example.com"))).toBeNull();
  });
});
