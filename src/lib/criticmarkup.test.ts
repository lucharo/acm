import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applySuggestion,
  applySuggestionToken,
  countWords,
  formatComment,
  groupCards,
  groupThreads,
  healNestedComments,
  healOneNestedComment,
  insertComment,
  nestedCommentIssues,
  resolveAnchorEdit,
  scanTokens,
  suggestionReplacement,
  applySuggestionEdit,
  rejectSuggestionEdit,
  suggestCards,
  suggestionGroupMembers,
  applicableSuggestionIds,
  validateMarkup,
  hardWrap,
  healDocument,
  pageBreakLines,
  wrappableSpan,
  isStandaloneInsertion,
  commentBodyEdit,
  suggestionProposalEdit,
  selectionAnnotationEdit,
} from "./criticmarkup";
import { isComment, isSuggestion } from "./types";
import type { CommentToken, SubstituteToken, SuggestionToken } from "./types";

// ── scanTokens: each construct in isolation ───────────────────────────────────

describe("scanTokens — single constructs", () => {
  test("insertion {++ ++}", () => {
    const text = "a {++added++} b";
    const [t, ...rest] = scanTokens(text);
    expect(rest).toHaveLength(0);
    expect(t.type).toBe("insert");
    expect(t.raw).toBe("{++added++}");
    expect(t.from).toBe(2);
    expect(t.to).toBe(2 + "{++added++}".length);
    if (t.type === "insert") expect(t.inner).toBe("added");
  });

  test("deletion {-- --}", () => {
    const [t] = scanTokens("x {--gone--} y");
    expect(t.type).toBe("delete");
    expect(t.raw).toBe("{--gone--}");
    if (t.type === "delete") expect(t.inner).toBe("gone");
  });

  test("highlight {== ==}", () => {
    const [t] = scanTokens("see {==this==} here");
    expect(t.type).toBe("highlight");
    expect(t.raw).toBe("{==this==}");
    if (t.type === "highlight") expect(t.inner).toBe("this");
  });

  test("substitution {~~old~>new~~}", () => {
    const [t] = scanTokens("we {~~spend~>budget~~} it");
    expect(t.type).toBe("substitute");
    expect(t.raw).toBe("{~~spend~>budget~~}");
    if (t.type === "substitute") {
      expect(t.oldText).toBe("spend");
      expect(t.newText).toBe("budget");
    }
  });

  test("comment with @author prefix", () => {
    const [t] = scanTokens("anchor {>>@editor: needs a citation<<} tail");
    expect(t.type).toBe("comment");
    if (t.type === "comment") {
      expect(t.author).toBe("editor");
      expect(t.body).toBe("needs a citation");
    }
  });

  test("comment without prefix → author null", () => {
    const [t] = scanTokens("anchor {>>just a note<<}");
    expect(t.type).toBe("comment");
    if (t.type === "comment") {
      expect(t.author).toBeNull();
      expect(t.body).toBe("just a note");
    }
  });
});

// ── standalone insertions (#54) ──────────────────────────────────────────────

describe("standalone insertions", () => {
  test("recognizes a single-line addition only when it owns its whole line", () => {
    const standalone = "before\n{++# Heading++}\nafter";
    const [token] = scanTokens(standalone);

    expect(token.type).toBe("insert");
    expect(isStandaloneInsertion(standalone, token)).toBe(true);
    expect(token.raw).toBe("{++# Heading++}");

    const inline = "before {++# Heading++} after";
    const [inlineToken] = scanTokens(inline);
    expect(inlineToken.type).toBe("insert");
    expect(isStandaloneInsertion(inline, inlineToken)).toBe(false);
  });

  test("recognizes multiline headings, lists, links, inline formatting, and blank lines", () => {
    const inner = "# Heading\n\n- **first**\n- [second](https://example.com) with `code`";
    const content = `intro\n{++${inner}++}\noutro`;
    const [token] = scanTokens(content);

    expect(token).toMatchObject({ type: "insert", inner });
    expect(isStandaloneInsertion(content, token)).toBe(true);
    expect(content.slice(token.from, token.to)).toBe(token.raw);
  });

  test("does not relax no-swallow protection for inline, dangling, or nested additions", () => {
    expect(scanTokens("inline {++one\n\ntwo++} prose")).toEqual([]);
    expect(scanTokens("inline {++one\r\n\r\ntwo++} prose")).toEqual([]);
    expect(scanTokens("{++dangling\n\nprose")).toEqual([]);
    expect(scanTokens("{++outer\n\n{--nested--}\n\nouter++}")).toEqual([
      expect.objectContaining({ type: "delete", inner: "nested" }),
    ]);
  });

  test.each([
    ["one reply", "{>>@You: why?<<}"],
    ["stacked replies", "{>>@You: why?<<} {>>@claude: asked for<<}"],
    ["a reply over two lines", "{>>@You: why\nthis one?<<}"],
  ])("stays a whole-line addition with %s after it", (_name, replies) => {
    for (const inner of ["## Heading", "## Heading\n\n- first\n\nThe end."]) {
      const content = `before\n\n{++${inner}++}${replies}\n\nafter`;
      const insertion = scanTokens(content).find((token) => token.type === "insert");
      expect(insertion).toMatchObject({ inner });
      expect(isStandaloneInsertion(content, insertion!)).toBe(true);
    }
  });

  test("prose after the reply still makes it an addition in a line", () => {
    const content = "{++## Heading++}{>>@You: why?<<} and more";
    expect(isStandaloneInsertion(content, scanTokens(content)[0])).toBe(false);
    expect(scanTokens("{++one\n\ntwo++}{>>@You: why?<<} and more").map((t) => t.type)).toEqual(["comment"]);
  });

  test("accept keeps exact multiline inner bytes and reject removes the whole token", () => {
    const inner = "# Heading\n\n- [link](url)\n\n**strong** and `code`";
    const raw = `{++${inner}++}`;

    expect(applySuggestion(raw, "accept")).toBe(inner);
    expect(applySuggestion(raw, "reject")).toBe("");
  });
});

// ── a deletion touching an insertion (#120) ─────────────────────────────────

describe("a deletion touching an insertion", () => {
  test.each([
    ["deletion first", "{--old--}{++new++}"],
    ["insertion first", "{++new++}{--old--}"],
  ])("%s: one replacement, and one card that holds the comments after it", (_order, pair) => {
    const content = `Say ${pair}{>>@Sam: better<<} here.`;
    const tokens = scanTokens(content);

    expect(tokens.map((token) => token.type)).toEqual(["substitute", "comment"]);
    expect(tokens[0]).toMatchObject({ raw: pair, from: 4, to: 4 + pair.length, oldText: "old", newText: "new" });
    const cards = groupCards(tokens, content);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "suggestion", suggestion: { type: "substitute" } });
    expect(cards[0].comments.map((comment) => comment.body)).toEqual(["better"]);
  });

  test("accept takes the new text and reject the old, in either order", () => {
    for (const pair of ["{--old--}{++new++}", "{++new++}{--old--}"]) {
      expect(applySuggestion(pair, "accept")).toBe("new");
      expect(applySuggestion(pair, "reject")).toBe("old");
    }
  });

  test.each([
    ["a space", "{--old--} {++new++}"],
    ["a comment", "{--old--}{>>@Sam: why?<<}{++new++}"],
    ["a line break", "{--old--}\n{++new++}"],
  ])("%s between them keeps them apart", (_gap, content) => {
    const types = scanTokens(content).map((token) => token.type);
    expect(types.filter((type) => type !== "comment")).toEqual(["delete", "insert"]);
  });

  test("two of the same kind are not a pair, and a third change stays its own", () => {
    expect(scanTokens("{++a++}{++b++}").map((token) => token.type)).toEqual(["insert", "insert"]);
    expect(scanTokens("{--a--}{++b++}{--c--}").map((token) => token.raw)).toEqual(["{--a--}{++b++}", "{--c--}"]);
  });

  test("text after a change that only looks like the inside of another stays text", () => {
    for (const [change, rest] of [["{--old--}", "x++new++}"], ["{++new++}", "x--old--}"]]) {
      expect(scanTokens(change + rest).map((token) => token.raw)).toEqual([change]);
    }
  });

  test("an escaped change is text, so it is no half of a pair; an escaped backslash escapes nothing", () => {
    for (const [first, second] of [["{--old--}", "{++new++}"], ["{++new++}", "{--old--}"]]) {
      expect(scanTokens(`\\${first}${second}`).at(-1)?.raw).toBe(second);
      expect(scanTokens(`\\\\${first}${second}`).map((token) => token.raw)).toEqual([first + second]);
    }
  });

  test.each([
    ["code", "Say `{--old`--}{++new++} here.", "{++new++}"],
    ["an HTML tag", '<a title="{--old">--}{++new++}</a>', "{++new++}"],
    ["the paragraph above a heading", "Say {--old\n# heading--}{++new++} here.", "{++new++}"],
    ["the list item above", "- Say {--old\n- next--}{++new++} here.", "{++new++}"],
  ])("a first half that starts in %s is text, so the change after it stands alone", (_where, content, alone) => {
    const change = scanTokens(content).at(-1)!;
    expect(change).toMatchObject({ type: "insert", raw: alone });
    expect(groupCards(scanTokens(content), content).at(-1)).toMatchObject({ suggestion: { raw: alone } });
  });

  test("is found inside commented text", () => {
    const tokens = scanTokens("{==Say {--old--}{++new++} here==}{>>@Sam: tone<<}");
    expect(tokens.map((token) => token.type)).toEqual(["highlight", "substitute", "comment"]);
  });

  test.each(["{--old--}{++new++}", "{++new++}{--old--}"])("an edit that would split %s is refused, a line break is not", (pair) => {
    for (const [content, split, kept] of [
      [`Say ${pair} here.`, "new\n# Heading", "new\nwords"],
      [`Say ${pair} here.`, "new\n- item", "new\n    words"],
      // Inside a list, four spaces are its own indent and not a deeper line.
      [`- Say ${pair} here.`, "new\n    # Heading", "new\n  words"],
    ]) {
      const token = scanTokens(content)[0] as SubstituteToken;
      expect(suggestionProposalEdit(content, token, split)).toEqual({ ok: false, reason: "invalid-markup" });
      expect(suggestionProposalEdit(content, token, kept)).toMatchObject({ ok: true });
    }
  });

  test("an edit changes only the new wording and keeps the way the file is written", () => {
    for (const [pair, edited] of [
      ["{--old--}{++new++}", "{--old--}{++newer++}"],
      ["{++new++}{--old--}", "{++newer++}{--old--}"],
    ]) {
      const [token] = scanTokens(pair) as [SuggestionToken];
      expect(suggestionProposalEdit(pair, token, "newer")).toEqual({
        ok: true,
        change: { from: 0, to: pair.length, insert: edited },
      });
      expect(suggestionProposalEdit(pair, token, "a ++} b")).toEqual({ ok: false, reason: "invalid-markup" });
    }
  });
});

// ── @author parsing edge cases ────────────────────────────────────────────────

describe("scanTokens — @author parsing", () => {
  test("author name with spaces", () => {
    const [t] = scanTokens("{>>@Jane Doe: looks fine<<}") as [CommentToken];
    expect(t.author).toBe("Jane Doe");
    expect(t.body).toBe("looks fine");
  });

  test("author trimmed and body trimmed", () => {
    const [t] = scanTokens("{>>  @claude :   spaced out   <<}") as [CommentToken];
    expect(t.author).toBe("claude");
    expect(t.body).toBe("spaced out");
  });

  test("@ without colon is NOT treated as author", () => {
    const [t] = scanTokens("{>>email me @handle for details<<}") as [CommentToken];
    expect(t.author).toBeNull();
    expect(t.body).toBe("email me @handle for details");
  });

  test("colon inside body after author keeps remainder intact", () => {
    const [t] = scanTokens("{>>@editor: note: this is fine<<}") as [CommentToken];
    expect(t.author).toBe("editor");
    expect(t.body).toBe("note: this is fine");
  });
});

// ── stacked comments (2 and 3 in a row) ───────────────────────────────────────

describe("scanTokens — stacked comments", () => {
  test("highlight followed by TWO comments — count, types, offsets, parse", () => {
    const text = "Attention is the {==scarcest resource==}{>>@editor: hedge it<<}{>>@claude: agree<<} today.";
    const tokens = scanTokens(text);
    expect(tokens).toHaveLength(3);

    expect(tokens[0].type).toBe("highlight");
    expect(tokens[1].type).toBe("comment");
    expect(tokens[2].type).toBe("comment");

    // Adjacent: each token starts exactly where the previous ended.
    expect(tokens[1].from).toBe(tokens[0].to);
    expect(tokens[2].from).toBe(tokens[1].to);

    const c1 = tokens[1] as CommentToken;
    const c2 = tokens[2] as CommentToken;
    expect(c1.author).toBe("editor");
    expect(c1.body).toBe("hedge it");
    expect(c2.author).toBe("claude");
    expect(c2.body).toBe("agree");

    // Unique, document-order ids.
    expect(new Set(tokens.map((t) => t.id)).size).toBe(3);
  });

  test("highlight followed by THREE comments", () => {
    const text =
      "{==deliberate cultivation of boredom==}{>>@luis: love it<<}{>>@editor: keep it<<}{>>@claude: compromise<<} end";
    const tokens = scanTokens(text);
    expect(tokens).toHaveLength(4);
    expect(tokens.map((t) => t.type)).toEqual(["highlight", "comment", "comment", "comment"]);

    const authors = tokens.filter(isComment).map((c) => c.author);
    expect(authors).toEqual(["luis", "editor", "claude"]);

    // None swallows the next: ranges are contiguous and non-overlapping.
    for (let i = 1; i < tokens.length; i++) {
      expect(tokens[i].from).toBe(tokens[i - 1].to);
    }
  });
});

// ── adjacent constructs & delimiter chars in bodies ───────────────────────────

describe("scanTokens — adjacency & embedded delimiters", () => {
  test("adjacent constructs do not over-match", () => {
    const text = "{++a++}{==c==}{--b--}";
    const tokens = scanTokens(text);
    expect(tokens.map((t) => t.type)).toEqual(["insert", "highlight", "delete"]);
    expect(tokens.map((t) => t.raw)).toEqual(["{++a++}", "{==c==}", "{--b--}"]);
  });

  test("non-greedy: earliest close wins, body following text not absorbed", () => {
    // Two separate insertions, not one greedy `{++a++}...{++b++}`.
    const text = "{++a++} and then {++b++}";
    const tokens = scanTokens(text);
    expect(tokens).toHaveLength(2);
    expect((tokens[0] as { inner: string }).inner).toBe("a");
    expect((tokens[1] as { inner: string }).inner).toBe("b");
  });

  test("comment body containing >> does not break", () => {
    const [t] = scanTokens("{>>@a: use the >> operator carefully<<}") as [CommentToken];
    expect(t.author).toBe("a");
    expect(t.body).toBe("use the >> operator carefully");
  });

  test("substitution with arrow-like chars in text", () => {
    const [t] = scanTokens("{~~a > b~>c > d~~}") as [SubstituteToken];
    // First ~> is the separator; the `>` chars elsewhere stay in place.
    expect(t.oldText).toBe("a > b");
    expect(t.newText).toBe("c > d");
  });
});

// ── dangling / half-typed markup ──────────────────────────────────────────────

describe("scanTokens — dangling markup ignored", () => {
  test("unterminated insertion is not matched, no throw", () => {
    expect(scanTokens("text {++ half typed")).toEqual([]);
  });

  test("unterminated comment is not matched", () => {
    expect(scanTokens("a {>>@x: started but never closed")).toEqual([]);
  });

  test("dangling open then a valid construct later", () => {
    const tokens = scanTokens("{++ dangling, but here is {==real==}");
    // The dangling `{++` finds a close `==}` only if `++}` appears — it does not;
    // scanning continues and the highlight is matched.
    expect(tokens).toHaveLength(1);
    expect(tokens[0].type).toBe("highlight");
    expect(tokens[0].raw).toBe("{==real==}");
  });

  test("lone braces produce no tokens", () => {
    expect(scanTokens("just { some } text")).toEqual([]);
  });
});

// ── formatComment ─────────────────────────────────────────────────────────────

describe("formatComment", () => {
  test("with author", () => {
    expect(formatComment("claude", "looks good")).toBe("{>>@claude: looks good<<}");
  });

  test("empty author omits the @prefix", () => {
    expect(formatComment("", "looks good")).toBe("{>>looks good<<}");
  });

  test("whitespace-only author treated as empty", () => {
    expect(formatComment("   ", "note")).toBe("{>>note<<}");
  });

  test("delimiter-shaped and control characters in an author round-trip safely", () => {
    const author = "Luis<<}ops:\nreview";

    const raw = formatComment(author, "hello");
    const [comment] = scanTokens(raw) as [CommentToken];

    expect(scanTokens(raw)).toHaveLength(1);
    expect(comment).toMatchObject({ author, body: "hello", raw });
    expect(validateMarkup(raw)).toEqual([]);
  });

  test("round-trips through scanTokens", () => {
    const raw = formatComment("editor", "a fine point");
    const [t] = scanTokens(raw) as [CommentToken];
    expect(t.raw).toBe(raw);
    expect(t.author).toBe("editor");
    expect(t.body).toBe("a fine point");
  });

  test("neutralizes a close marker hidden in the text", () => {
    const raw = formatComment("x", "do not break <<} this marker");
    const tokens = scanTokens(raw);
    // The literal `<<}` is neutralized, so the comment is a SINGLE token whose
    // raw spans the whole formatted string.
    expect(tokens).toHaveLength(1);
    expect(tokens[0].type).toBe("comment");
    expect(tokens[0].raw).toBe(raw);
    expect(tokens[0].from).toBe(0);
    expect(tokens[0].to).toBe(raw.length);
  });

  test("serializes multiline pasted text deterministically and round-trips every byte", () => {
    const body = "  first line\r\n\r\nsecond \\ path with {>> literal <<}  ";

    const raw = formatComment("Luis", body);

    expect(raw).toBe(
      "{>>@Luis: ~acm1~  first line\\r\\n\\r\\nsecond \\\\ path with \\u007b>> literal <<\\u007d  <<}",
    );
    expect(formatComment("Luis", body)).toBe(raw);
    const [comment] = scanTokens(raw) as [CommentToken];
    expect(comment).toMatchObject({ author: "Luis", body });
    expect(validateMarkup(raw)).toEqual([]);
  });

  test("an existing literal codec-looking prefix remains comment content", () => {
    const body = "~acm1~ordinary text";
    const [comment] = scanTokens(`{>>@Luis: ${body}<<}`) as [CommentToken];

    expect(comment.body).toBe(body);
    const formatted = formatComment("Luis", body);
    expect(formatted).toBe("{>>@Luis: ~acm1~~acm1~ordinary text<<}");
    expect((scanTokens(formatted)[0] as CommentToken).body).toBe(body);
  });
});

// ── insertComment ─────────────────────────────────────────────────────────────

describe("insertComment", () => {
  test("inserts a leading space when preceding char is non-space", () => {
    const out = insertComment("word", 4, "note", "luis");
    expect(out).toBe("word {>>@luis: note<<}");
  });

  test("no extra space when preceding char is whitespace", () => {
    const out = insertComment("word ", 5, "note", "luis");
    expect(out).toBe("word {>>@luis: note<<}");
  });

  test("no leading space at offset 0", () => {
    const out = insertComment("rest", 0, "note", "luis");
    expect(out).toBe("{>>@luis: note<<}rest");
  });

  test("clamps a negative offset to 0", () => {
    const out = insertComment("rest", -5, "note", "");
    expect(out).toBe("{>>note<<}rest");
  });

  test("clamps an over-large offset to length", () => {
    const out = insertComment("abc", 999, "note", "");
    expect(out).toBe("abc {>>note<<}");
  });

  test("inserted comment scans back as one comment token at the anchor", () => {
    const content = "Attention is the scarcest resource";
    const out = insertComment(content, content.length, "claude", "claude");
    const tokens = scanTokens(out);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].type).toBe("comment");
  });
});

// ── applySuggestion — all six cases ───────────────────────────────────────────

describe("applySuggestion", () => {
  test("insertion accept keeps inner", () => {
    expect(applySuggestion("{++x++}", "accept")).toBe("x");
  });
  test("insertion reject drops it", () => {
    expect(applySuggestion("{++x++}", "reject")).toBe("");
  });
  test("deletion accept removes text", () => {
    expect(applySuggestion("{--x--}", "accept")).toBe("");
  });
  test("deletion reject keeps text", () => {
    expect(applySuggestion("{--x--}", "reject")).toBe("x");
  });
  test("substitution accept takes new", () => {
    expect(applySuggestion("{~~a~>b~~}", "accept")).toBe("b");
  });
  test("substitution reject keeps old", () => {
    expect(applySuggestion("{~~a~>b~~}", "reject")).toBe("a");
  });

  test("multi-word substitution from the seed", () => {
    expect(applySuggestion("{~~look at~>attend to~~}", "accept")).toBe("attend to");
    expect(applySuggestion("{~~look at~>attend to~~}", "reject")).toBe("look at");
  });

  test("throws on non-construct raw", () => {
    expect(() => applySuggestion("not markup", "accept")).toThrow();
  });

  test("throws when raw has trailing junk past the construct", () => {
    expect(() => applySuggestion("{++x++} extra", "accept")).toThrow();
  });
});

// ── applySuggestionToken delegates to applySuggestion ─────────────────────────

describe("applySuggestionToken", () => {
  test("matches applySuggestion(token.raw, mode) for every suggestion in the seed-like text", () => {
    const text = "we {~~spend~>budget~~} {++always++} the {--obvious--} thing";
    const suggestions = scanTokens(text).filter(isSuggestion) as SuggestionToken[];
    expect(suggestions).toHaveLength(3);
    for (const t of suggestions) {
      expect(applySuggestionToken(t, "accept")).toBe(applySuggestion(t.raw, "accept"));
      expect(applySuggestionToken(t, "reject")).toBe(applySuggestion(t.raw, "reject"));
    }
  });
});

// ── invariant: text.slice(from, to) === raw, incl. the real seed document ─────

describe("invariant — raw matches the sliced span", () => {
  test("synthetic mixed document", () => {
    const text =
      "A {==hl==}{>>@a: c1<<}{>>@b: c2<<} mid {++ins++} {--del--} {~~o~>n~~} end {>>plain<<}";
    const tokens = scanTokens(text);
    expect(tokens.length).toBeGreaterThan(0);
    for (const t of tokens) {
      expect(text.slice(t.from, t.to)).toBe(t.raw);
    }
    // ids unique.
    expect(new Set(tokens.map((t) => t.id)).size).toBe(tokens.length);
    // non-overlapping, sorted by from.
    for (let i = 1; i < tokens.length; i++) {
      expect(tokens[i].from).toBeGreaterThanOrEqual(tokens[i - 1].to);
    }
  });

  test("the seed review document scans cleanly", () => {
    const path = join(import.meta.dir, "..", "..", "seed", "suggest-assessment.md");
    const content = readFileSync(path, "utf8");
    const tokens = scanTokens(content);

    // Assert the essential constructs are present and every type is valid.
    const types = new Set(tokens.map((t) => t.type));
    const VALID = new Set(["insert", "delete", "substitute", "highlight", "comment"]);
    for (const t of types) expect(VALID.has(t)).toBe(true);
    expect(types.has("comment")).toBe(true);
    expect(types.has("highlight")).toBe(true);
    expect(tokens.filter(isComment).length).toBeGreaterThan(0);

    // Raw-slice invariant holds for every token (the scanner never mis-bounds a
    // construct, even amid the doc's stacked/nested highlights).
    for (const t of tokens) {
      expect(content.slice(t.from, t.to)).toBe(t.raw);
    }

    // ids unique across the whole document.
    expect(new Set(tokens.map((t) => t.id)).size).toBe(tokens.length);

    // Every suggestion's accept/reject yields a plain string (no throw).
    for (const t of tokens.filter(isSuggestion) as SuggestionToken[]) {
      expect(typeof applySuggestionToken(t, "accept")).toBe("string");
      expect(typeof applySuggestionToken(t, "reject")).toBe("string");
    }
  });

  test("token ids are content-derived — stable across unrelated edits (#19)", () => {
    const before = "a {==x==}{>>@l: one<<} b {++mid++} c {>>@m: two<<} d";
    // Remove the FIRST construct pair; every other token's id must survive.
    const after = "a x b {++mid++} c {>>@m: two<<} d";
    const idsBefore = new Map(scanTokens(before).map((t) => [t.raw, t.id]));
    for (const t of scanTokens(after)) {
      expect(t.id).toBe(idsBefore.get(t.raw)!);
    }
    // Byte-identical duplicates still get distinct ids.
    const dup = scanTokens("x {++same++} y {++same++} z");
    expect(dup).toHaveLength(2);
    expect(dup[0].id).not.toBe(dup[1].id);
  });
});

// ── no-swallow / single-block guards (review hardening) ───────────────────────

describe("scanTokens — no-swallow guard", () => {
  test("a stray unclosed open does NOT swallow a later same-type construct", () => {
    // The first `{--` has no close of its own; without the guard it would consume
    // up to the real deletion's close, swallowing the prose between (and, on accept,
    // deleting it). The guard makes it bail so only the real {--remove--} matches.
    const text = "Here a {-- stray marker. Later a real {--remove--} suggestion.";
    const tokens = scanTokens(text);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].type).toBe("delete");
    expect(tokens[0].raw).toBe("{--remove--}");
    expect(text.slice(tokens[0].from, tokens[0].to)).toBe("{--remove--}");
  });

  test("a stray {>> does not swallow a later real comment", () => {
    const text = "Note {>> half-typed and then a {>>@claude: real one<<} after.";
    const tokens = scanTokens(text);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].type).toBe("comment");
    expect((tokens[0] as CommentToken).author).toBe("claude");
    expect((tokens[0] as CommentToken).body).toBe("real one");
  });

  test("a construct body may not cross a blank line (single-block)", () => {
    // Matches the editor's block-bounded lezer parser: a close on the far side of a
    // paragraph break is not a valid close, so the construct is left as plain text.
    const text = "para one {>>@a: note\n\nstill going<<} para two";
    expect(scanTokens(text)).toHaveLength(0);
    // A single newline (same block) is fine.
    const ok = scanTokens("line {>>@a: note\nstill same block<<} end");
    expect(ok).toHaveLength(1);
    expect(ok[0].type).toBe("comment");
  });

  test("arrowless {~~ ~~} is not a substitution token (agrees with the editor)", () => {
    expect(scanTokens("a {~~justold~~} b")).toHaveLength(0);
    const ok = scanTokens("a {~~old~>new~~} b") as SubstituteToken[];
    expect(ok).toHaveLength(1);
    expect(ok[0].type).toBe("substitute");
    expect(ok[0].oldText).toBe("old");
    expect(ok[0].newText).toBe("new");
  });

  test("a lone { (not a construct open) does not abort matching", () => {
    const text = "math {x} aside {++added++} done";
    const tokens = scanTokens(text);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].raw).toBe("{++added++}");
  });
});

// ── nesting-aware highlights (anchors wrapping tracked changes) ───────────────
// The editor's lezer grammar treats `{==`/`==}` as paired delimiters, so a
// highlight can WRAP tracked changes — the GDocs converter and agent suggestions
// both produce `{==a {++b++} c==}{>>…<<}`. scanTokens must agree, or the editor
// renders an anchor the lib can't see and any SUGGEST on it is dead.

describe("scanTokens — highlight wrapping tracked changes", () => {
  const text =
    "The {==span with {++inserted++} and {--deleted--} bits==}{>>@claude: SUGGEST: span with mixed edits<<} is complex.";

  test("emits the anchor highlight AND the contained tracked changes", () => {
    const tokens = scanTokens(text);
    expect(tokens.map((t) => t.type)).toEqual(["highlight", "insert", "delete", "comment"]);
    const [hl, ins, del] = tokens;
    expect(hl.raw).toBe("{==span with {++inserted++} and {--deleted--} bits==}");
    if (hl.type === "highlight")
      expect(hl.inner).toBe("span with {++inserted++} and {--deleted--} bits");
    // Containment: the tracked changes live INSIDE the highlight's range.
    expect(ins.from).toBeGreaterThan(hl.from);
    expect(del.to).toBeLessThan(hl.to);
    // Raw-slice invariant still holds for every token.
    for (const t of tokens) expect(text.slice(t.from, t.to)).toBe(t.raw);
  });

  test("a SUGGEST on such an anchor is applyable (inline + sidebar agree)", () => {
    const sugs = suggestCards(text);
    expect(sugs).toHaveLength(1);
    expect(sugs[0].replacement).toBe("span with mixed edits");
    expect(applicableSuggestionIds(text).has(sugs[0].commentId)).toBe(true);
  });

  test("accept replaces the whole span; reject keeps it verbatim (pending edits intact)", () => {
    const comment = scanTokens(text).find(isComment) as CommentToken;
    expect(applySuggestionEdit(text, comment)).toEqual({
      from: 4,
      to: 102,
      insert: "span with mixed edits",
    });
    expect(rejectSuggestionEdit(text, comment)).toEqual({
      from: 4,
      to: 102,
      insert: "span with {++inserted++} and {--deleted--} bits",
    });
  });

  test("a `==}` inside a nested construct body cannot close the highlight early", () => {
    const tricky = "x {==a {++b==}c++} d==} y";
    const tokens = scanTokens(tricky);
    expect(tokens.map((t) => t.type)).toEqual(["highlight", "insert"]);
    expect(tokens[0].raw).toBe("{==a {++b==}c++} d==}");
    expect((tokens[1] as { inner: string }).inner).toBe("b==}c");
  });

  test("a half-typed nested open is literal text, the highlight still closes", () => {
    const tokens = scanTokens("x {==a {++half b==} y");
    expect(tokens.map((t) => t.type)).toEqual(["highlight"]);
    if (tokens[0].type === "highlight") expect(tokens[0].inner).toBe("a {++half b");
  });

  test("nested {== or {>> keeps the flat stacked-thread model (outer unparsed)", () => {
    // Stacked GDocs thread: inner highlight + comments tokenize; outer is gap noise.
    const stacked = "lead {=={==span==}{>>@a: parent<<}==}{>>@b: reply<<} tail";
    expect(scanTokens(stacked).map((t) => t.type)).toEqual(["highlight", "comment", "comment"]);
  });

  test("a stray {== never swallows a later real anchor", () => {
    const tokens = scanTokens("stray {== text. Later {==real==}{>>@c: x<<} end");
    expect(tokens.map((t) => t.raw)).toEqual(["{==real==}", "{>>@c: x<<}"]);
  });

  test("highlight body still cannot cross a blank line", () => {
    const tokens = scanTokens("{==spans a {++x++} break\n\nand on==} y");
    // The highlight is unparsed (single-block); only the inner insert tokenizes.
    expect(tokens.map((t) => t.type)).toEqual(["insert"]);
  });
});

// ── wrappableSpan — the shared anchor-wrap gate (UI composer + acm suggest) ───

describe("wrappableSpan", () => {
  const doc = "Plain prose with {++an insert++} and {==a span==}{>>@l: note<<} in it.";
  test("clean prose wraps; empty/blank does not", () => {
    expect(wrappableSpan(doc, 0, 11)).toBe(true); // "Plain prose"
    expect(wrappableSpan(doc, 5, 5)).toBe(false); // empty
    expect(wrappableSpan("a  b", 1, 3)).toBe(false); // whitespace-only
  });
  test("a selection CONTAINING a complete tracked change wraps", () => {
    expect(wrappableSpan(doc, 12, 33)).toBe(true); // "with {++an insert++}"
  });
  test("a selection that CUTS a construct does not", () => {
    expect(wrappableSpan(doc, 0, 22)).toBe(false); // ends inside {++an insert++}
  });
  test("contained comments / highlights fall back", () => {
    expect(wrappableSpan(doc, 37, 64)).toBe(false); // the {==span==}{>>note<<} pair
  });
  test("half-typed delimiters and paragraph breaks fall back", () => {
    expect(wrappableSpan("a {++half open here", 0, 12)).toBe(false);
    expect(wrappableSpan("one para\n\ntwo para", 0, 18)).toBe(false);
  });
});

// ── pageBreakLines — standard-document page estimation ────────────────────────

describe("pageBreakLines", () => {
  test("paginates by accepted-prose words, not raw text", () => {
    // 30 words of prose + a comment (not prose) + a deletion (not prose).
    const line = "word ".repeat(30).trim();
    const doc = [line, "", "x {--dropped words here--} {>>@a: a long comment that is not prose<<}", "", line].join("\n");
    const { breaks, pages } = pageBreakLines(doc, 40);
    expect(pages).toBe(2); // 61 prose words at 40/page
    expect(breaks).toHaveLength(1);
    // The 40th prose word falls inside line 5 (words 32-61), ~30% through it.
    expect(breaks[0].line).toBe(5);
    expect(breaks[0].frac).toBeCloseTo((40 - 31) / 30, 5);
  });

  test("multi-line comments/deletions don't leak delimiter fragments into counts", () => {
    const prose = "word ".repeat(20).trim();
    const multiline = prose + " {>>@a: first line of reply\nsecond line of the same reply<<} " + prose;
    // 40 prose words; the comment body (10 words) must NOT count, nor its delimiters.
    const { pages } = pageBreakLines(multiline, 30);
    expect(pages).toBe(2); // 40/30 → 2, not 3 (50 words would still be 2 — use a tighter probe)
    const { pages: exact } = pageBreakLines(multiline, 41);
    expect(exact).toBe(1); // 40 ≤ 41 → one page, proving the body was excluded
  });

  test("an exact page multiple yields no phantom trailing break", () => {
    const doc = "w ".repeat(80).trim(); // exactly 80 words
    const { breaks, pages } = pageBreakLines(doc, 40);
    expect(pages).toBe(2);
    expect(breaks).toHaveLength(1); // one boundary at word 40 — none at word 80
  });

  test("empty/short docs are one page, no breaks", () => {
    expect(pageBreakLines("a few words only")).toEqual({ breaks: [], pages: 1 });
    expect(pageBreakLines("")).toEqual({ breaks: [], pages: 1 });
  });
});

// ── healDocument — in-place repair of converter-era leaks ─────────────────────

describe("healDocument", () => {
  test("recovers a legacy blank-line comment without discarding its body", () => {
    const malformed = "Before {>>@Luis: first line\n\nsecond line<<} after";

    const healed = healDocument(malformed);

    expect(healed).toBe("Before {>>@Luis: ~acm1~first line\\n\\nsecond line<<} after");
    expect(scanTokens(healed).filter(isComment)).toEqual([
      expect.objectContaining({ author: "Luis", body: "first line\n\nsecond line" }),
    ]);
    expect(validateMarkup(healed)).toEqual([]);
    expect(healDocument(healed)).toBe(healed);
  });

  test("a multi-block anchor re-anchors on its final block; earlier paragraphs stay prose", () => {
    const doc = "{==First para of the span.\n\nSecond para. ==}{>>@l: note<<} tail";
    const healed = healDocument(doc);
    expect(healed).toBe("First para of the span.\n\n{==Second para. ==}{>>@l: note<<} tail");
    expect(validateMarkup(healed)).toEqual([]);
  });

  test("the stacked multi-block form converges to a canonical stacked thread", () => {
    // The exact shape from the live doc: {=={==A…\\n\\n> B ==}{>>a<<}==}{>>b<<}
    const doc = "x {=={==A one.\n\n> B two. ==}{>>@l: a<<}==}{>>@l: b<<} y";
    const healed = healDocument(doc);
    expect(healed).toBe("x A one.\n\n> {=={==B two. ==}{>>@l: a<<}==}{>>@l: b<<} y");
    expect(validateMarkup(healed)).toEqual([]);
    // …and it threads as ONE two-message conversation on the final block.
    const comments = scanTokens(healed).filter(isComment);
    expect(groupThreads(comments, healed)).toHaveLength(1);
  });

  test("the relocated open lands AFTER a list/heading line prefix", () => {
    const doc = "{==spans into\n\n- a list item ==}{>>@l: n<<} end";
    const healed = healDocument(doc);
    expect(healed).toBe("spans into\n\n- {==a list item ==}{>>@l: n<<} end");
  });

  test("comments trapped inside a tracked change move out (and thread onto it)", () => {
    const doc = "{++{>>@l: c1<<}{>>@l: c2<<}Jane ++}Doe talks";
    const healed = healDocument(doc);
    expect(healed).toBe("{++Jane ++}{>>@l: c1<<}{>>@l: c2<<}Doe talks");
    expect(validateMarkup(healed)).toEqual([]);
  });

  test("cross-construct interleaves are left alone (healing would corrupt)", () => {
    // Healing the insert here would let it swallow the highlight's close.
    const doc = "{==a {++==}{>>@l: c<<}b++} tail";
    expect(healDocument(doc)).toBe(doc);
  });

});

// ── hardWrap (#10) — markup-safe prose reflow ──────────────────────────────────

describe("hardWrap", () => {
  test("a long paragraph refills to the width; structure lines stay verbatim", () => {
    const text = [
      "# Heading stays",
      "",
      "word ".repeat(40).trim(), // 199 chars of prose
      "",
      "> a blockquote line that is quite long and must not be touched by the wrapper at all",
      "- a list item that is also long enough to exceed the width but must stay verbatim too",
      "```",
      "code line that is long                                              and spacing-sensitive",
      "```",
    ].join("\n");
    const wrapped = hardWrap(text, 40);
    const lines = wrapped.split("\n");
    expect(lines[0]).toBe("# Heading stays");
    // The prose paragraph wrapped to ≤40 cols…
    const prose = lines.filter((l) => l.startsWith("word"));
    expect(prose.length).toBeGreaterThan(1);
    for (const l of prose) expect(l.length).toBeLessThanOrEqual(40);
    // …while quote/list/code survive byte-identical.
    expect(wrapped).toContain("> a blockquote line that is quite long and must not be touched by the wrapper at all");
    expect(wrapped).toContain("- a list item that is also long enough to exceed the width but must stay verbatim too");
    expect(wrapped).toContain("code line that is long                                              and spacing-sensitive");
  });

  test("CriticMarkup constructs are atomic: raws byte-identical, ids stable, adjacency kept", () => {
    const text =
      "Lead-in prose that runs long enough to need wrapping at a narrow width, then " +
      "{==an anchored span==}{>>@l: with a fairly long comment body attached to it<<} and " +
      "a {++tracked insertion++} plus more trailing prose to push past the limit again.";
    const wrapped = hardWrap(text, 48);
    const before = scanTokens(text);
    const after = scanTokens(wrapped);
    expect(after.map((t) => t.raw)).toEqual(before.map((t) => t.raw));
    expect(after.map((t) => t.id)).toEqual(before.map((t) => t.id));
    // The anchor and its comment stay ADJACENT (no space injected between atoms).
    expect(wrapped).toContain("{==an anchored span==}{>>@l:");
  });

  test("idempotent, and word count is invariant", () => {
    const text = "Some prose with {==a span==}{>>@a: note<<} and {++an insert++} that wraps around the chosen width.";
    const once = hardWrap(text, 30);
    expect(hardWrap(once, 30)).toBe(once);
    expect(countWords(once)).toBe(countWords(text));
  });

  test("the seed doc round-trips: same tokens, same word count, idempotent", () => {
    const path = join(import.meta.dir, "..", "..", "seed", "suggest-assessment.md");
    const content = readFileSync(path, "utf8");
    const wrapped = hardWrap(content, 88);
    expect(scanTokens(wrapped).map((t) => t.raw)).toEqual(scanTokens(content).map((t) => t.raw));
    expect(countWords(wrapped)).toBe(countWords(content));
    expect(hardWrap(wrapped, 88)).toBe(wrapped);
  });

  // #122: lines are split before tokens are seen, so a construct's inner line that
  // looks like a block (quote, list, heading, blank) used to cut the construct in two.
  test("a multi-line comment whose next line looks like a quote stays byte-identical", () => {
    const text = "Intro {>>@luis: first  line\n> second<<} end.\n";
    expect(hardWrap(text, 88)).toBe(text);
  });

  test("a comment line that looks like a list item stays inside the comment", () => {
    const text = "Some prose {>>@a: one  two\n- three<<} that runs on past the width for sure, yes.\n";
    const wrapped = hardWrap(text, 30);
    expect(scanTokens(wrapped).map((t) => t.raw)).toEqual(["{>>@a: one  two\n- three<<}"]);
  });

  test("a whole-line insertion block stays a block when prose follows it", () => {
    const text = "{++# H\n\n- x++}\nTail\n";
    expect(hardWrap(text, 88)).toBe(text);
  });

  test("a one-line heading insertion stays its own line when prose follows", () => {
    const text = "{++# H++}\nTail\n";
    expect(hardWrap(text, 88)).toBe(text);
  });

  test("backticks in two separate comments don't pair into a code span", () => {
    const text = "Intro {>>@a: `one<<} and {>>@b: `two  words\n> three<<} end.\n";
    expect(hardWrap(text, 88)).toBe(text);
  });

  test("a comment spanning lines doesn't make the next comment look like code", () => {
    const text = "Intro {>>@a: one\nmiddle\nlongclosing<<} and {>>@b: two  words\n> three<<} end.\n";
    expect(hardWrap(text, 88)).toBe(text);
  });

  test("construct-shaped text inside a code fence is not a construct", () => {
    const text = '```\ns = "{>>open"\n```\nThen <<} closes nothing.\n\n```\ns = "a  b"\n```\n';
    expect(hardWrap(text, 88)).toBe(text);
  });

  test("a comment that starts on a structural line keeps its continuation verbatim", () => {
    const text = "> quoted {>>@a: x\nlong continuation line that would otherwise be refilled<<} tail\n\nNext.\n";
    expect(hardWrap(text, 20).startsWith("> quoted {>>@a: x\nlong continuation line that would otherwise be refilled<<} tail\n")).toBe(true);
  });
});

// ── validateMarkup (#18) — positioned diagnostics for everything that leaks ───

describe("validateMarkup", () => {
  test("clean documents produce ZERO diagnostics (incl. stacked threads + wrapped anchors)", () => {
    const clean = [
      "plain prose, no markup at all",
      "a {==x==}{>>@l: note<<} b {++ins++} c {--del--} d {~~o~>n~~} e",
      "stacked {=={==x==}{>>@a: p<<}==}{>>@b: r<<} thread",
      "wrapped {==a {++b++} and {--c--} d==}{>>@x: SUGGEST: e<<} anchor",
      "gap {==x==} {>>@l: spaced<<} tolerance",
      "a {x} brace and a ~> arrow in prose",
    ];
    for (const c of clean) expect(validateMarkup(c)).toEqual([]);
  });

  test("dangling opens and stray closes are flagged at the delimiter", () => {
    const d1 = validateMarkup("a {++ never closed");
    expect(d1).toHaveLength(1);
    expect(d1[0].kind).toBe("dangling-open");
    expect(d1[0].from).toBe(2);

    const d2 = validateMarkup("orphan ++} here and ==} there");
    expect(d2.map((d) => d.kind)).toEqual(["stray-close", "stray-close"]);
  });

  test("a multi-paragraph highlight leaks: open flagged at the break, close flagged stray", () => {
    const d = validateMarkup("{==spans\n\nparagraphs==} end");
    expect(d.map((x) => x.kind)).toEqual(["dangling-open", "stray-close"]);
    expect(d[0].from).toBe(0); // the {==
  });

  test("nested comment flagged once, aligned with the heal flow", () => {
    const text = "host {>>@a: outer {>>@b: inner<<} more<<} tail";
    const d = validateMarkup(text);
    expect(d).toHaveLength(1);
    expect(d[0].kind).toBe("nested-comment");
    expect(d[0].from).toBe(nestedCommentIssues(text)[0].from);
  });

  test("arrowless substitution: ONE diagnostic, close not double-flagged", () => {
    const d = validateMarkup("a {~~just old~~} b");
    expect(d).toHaveLength(1);
    expect(d[0].kind).toBe("unparsed");
  });

  test("a comment body containing markup delimiters is flagged (it won't parse)", () => {
    const d = validateMarkup("note {>>@a: see {++this++} bit<<} end");
    // The comment open leaks; the inner insert parses on its own; the comment's
    // orphaned <<} is flagged stray.
    expect(d.map((x) => x.kind)).toEqual(["unparsed", "stray-close"]);
  });

});

describe("groupThreads", () => {
  test("adjacent comments form one thread; spaced-out ones stay separate", () => {
    const text = "x {>>@a: one<<}{>>@b: two<<} y {>>@c: far<<} z";
    const comments = scanTokens(text).filter(isComment) as CommentToken[];
    const threads = groupThreads(comments, text);
    expect(threads).toHaveLength(2);
    expect(threads[0].comments.map((c) => c.author)).toEqual(["a", "b"]);
    expect(threads[1].comments.map((c) => c.author)).toEqual(["c"]);
    // Thread span covers the whole adjacent run (replies append at `to`).
    expect(threads[0].from).toBe(comments[0].from);
    expect(threads[0].to).toBe(comments[1].to);
  });

  test("nested-highlight stack groups despite the orphaned ==} between siblings", () => {
    // Google Docs encodes same-anchor replies as NESTED highlights — siblings are
    // separated by the orphaned highlight close `==}`, not whitespace. They must
    // still group into ONE thread (parent first, then the reply).
    const text = "lead {=={==span==}{>>@a: parent<<}==}{>>@b: reply<<} tail";
    const comments = scanTokens(text).filter(isComment) as CommentToken[];
    const threads = groupThreads(comments, text);
    expect(threads).toHaveLength(1);
    expect(threads[0].comments.map((c) => c.author)).toEqual(["a", "b"]);
  });

});

describe("countWords", () => {
  test("plain prose", () => {
    expect(countWords("one two three four")).toBe(4);
  });
  test("comments and deletions don't count; insertions, sub-new, highlights do", () => {
    // prose: "keep this" (2) + insertion "added" (1) + highlight "hot" (1) + sub-new "new" (1) = 5
    const text = "keep this {>>@a: ignore me<<} {--gone--} {++added++} {==hot==} {~~old~>new~~}";
    expect(countWords(text)).toBe(5);
  });
  test("nested stacked-thread highlights don't leak delimiters into the count", () => {
    // "Attention" (1) + reply/comment bodies excluded → just the span words.
    const text = "{=={==Attention is scarce==}{>>@a: hmm<<}==}{>>@b: agree<<}";
    expect(countWords(text)).toBe(3); // Attention is scarce
  });
  test("markdown markers are not counted as words", () => {
    // → "Title bold and em and code here" = 7 words (markers #, **, _, ` stripped)
    expect(countWords("# Title\n\n**bold** and _em_ and `code` here")).toBe(7);
  });
});

describe("resolveAnchorEdit — resolving strips the whole anchor, keeps the span", () => {
  const apply = (text: string, from: number, to: number) => {
    const e = resolveAnchorEdit(text, from, to);
    return text.slice(0, e.from) + e.insert + text.slice(e.to);
  };
  test("simple anchored comment → span kept, highlight + comment gone", () => {
    const text = "see {==this span==}{>>@a: note<<} ok";
    const c = scanTokens(text).filter(isComment) as CommentToken[];
    expect(apply(text, c[0].from, c[0].to)).toBe("see this span ok");
  });
  test("stacked thread → whole nest stripped, no orphaned {==", () => {
    const text = "x {=={==the span==}{>>@a: one<<}==}{>>@b: two<<} y";
    const c = scanTokens(text).filter(isComment) as CommentToken[];
    const t = groupThreads(c, text)[0];
    const out = apply(text, t.from, t.to);
    expect(out).toBe("x the span y");
    expect(out).not.toContain("{=="); // no leaked delimiter
  });
  test("point comment (no highlight anchor) → just removed", () => {
    const text = "hello {>>@a: aside<<} world";
    const c = scanTokens(text).filter(isComment) as CommentToken[];
    expect(apply(text, c[0].from, c[0].to)).toBe("hello  world");
  });
});

describe("nested-comment heal + insert clamp (the comment-in-comment bug)", () => {
  test("insertComment pushes an inside-a-comment anchor to after it", () => {
    const text = "word {>>@a: existing<<} tail";
    const inside = text.indexOf("existing");
    const out = insertComment(text, inside, "new", "b");
    expect(/\{>>[^<]*\{>>/.test(out)).toBe(false); // no nesting created
    expect(out).toContain("{>>@b: new<<}");
    expect(scanTokens(out).filter(isComment)).toHaveLength(2);
  });
  test("healNestedComments flattens a nested comment + rejoins the split word", () => {
    const text = "x {>>@a: keep the YouTube-co{>>@b: aside<<}nflict<<} y";
    // The pulled-out comment is space-separated (standalone card), NOT adjacent
    // (which would wrongly thread it with the host).
    expect(healNestedComments(text)).toBe(
      "x {>>@a: keep the YouTube-conflict<<} {>>@b: aside<<} y",
    );
    expect(nestedCommentIssues(healNestedComments(text))).toHaveLength(0);
  });
  test("healNestedComments recurses (doubly nested) and keeps every comment", () => {
    const text = "{>>@a: A{>>@b: B{>>@c: C<<}D<<}E<<}";
    const healed = healNestedComments(text);
    expect(nestedCommentIssues(healed)).toHaveLength(0);
    expect((healed.match(/\{>>/g) ?? []).length).toBe(3);
  });
  test("a clean document is left unchanged", () => {
    const text = "a {>>@a: one<<}{>>@b: two<<} mid {==hl==}{>>@c: note<<} end";
    expect(healNestedComments(text)).toBe(text);
    expect(nestedCommentIssues(text)).toHaveLength(0);
  });
  test("healOneNestedComment heals only the issue at the given offset", () => {
    // Two independent nested comments; healing the FIRST leaves the second intact.
    const a = "{>>@a: keep YouTube-co{>>@b: aside<<}nflict<<} mid {>>@c: psych{>>@d: ref<<}iatric<<}";
    const firstFrom = a.indexOf("{>>@a");
    const healed = healOneNestedComment(a, firstFrom)!;
    expect(healed).toBe("{>>@a: keep YouTube-conflict<<} {>>@b: aside<<} mid {>>@c: psych{>>@d: ref<<}iatric<<}");
    // The second issue is untouched (still 1 nested issue remaining).
    expect(nestedCommentIssues(healed)).toHaveLength(1);
  });
  test("healOneNestedComment returns null when there's nothing nested at the offset", () => {
    const text = "{>>@a: clean comment<<} tail";
    expect(healOneNestedComment(text, 0)).toBeNull();
    expect(healOneNestedComment(text, 5)).toBeNull(); // not a {>> start
  });
});

describe("groupCards — suggestions + comment threads as one ordered set", () => {
  test("a suggestion claims an adjacent comment as a reply", () => {
    const text = "Body {~~old~>new~~}{>>@a: why?<<} more {==hl==}{>>@b: note<<} end";
    const cards = groupCards(scanTokens(text), text);
    expect(cards).toHaveLength(2);
    // ordered by `from`: the substitution card first, then the highlight-anchored comment.
    expect(cards[0].kind).toBe("suggestion");
    expect(cards[0].comments.map((c) => c.body)).toEqual(["why?"]);
    expect(cards[1].kind).toBe("comment");
    expect(cards[1].comments.map((c) => c.body)).toEqual(["note"]);
  });
  test("a suggestion does NOT claim a comment separated by a real highlight", () => {
    const text = "x {++ins++}{==hl==}{>>@a: about hl<<} y";
    const cards = groupCards(scanTokens(text), text);
    const sug = cards.find((c) => c.kind === "suggestion")!;
    expect(sug.comments).toHaveLength(0); // the comment belongs to the highlight, not the insert
    const com = cards.find((c) => c.kind === "comment")!;
    expect(com.comments.map((c) => c.body)).toEqual(["about hl"]);
  });
  test("a bare suggestion with no comment is still a card", () => {
    const cards = groupCards(scanTokens("a {--gone--} b"), "a {--gone--} b");
    expect(cards).toHaveLength(1);
    expect(cards[0].kind).toBe("suggestion");
    expect(cards[0].comments).toHaveLength(0);
  });
  test("marks only whole-line insertions as standalone rail previews", () => {
    const standalone = "Before\n\n{++## Proposed section\n\n- First item++}\n\nAfter";
    const inline = "Before {++new wording++} after";

    expect(groupCards(scanTokens(standalone), standalone)[0]).toMatchObject({
      kind: "suggestion",
      standalone: true,
    });
    expect(groupCards(scanTokens(inline), inline)[0]).toMatchObject({
      kind: "suggestion",
      standalone: false,
    });
  });
});

describe("structured suggestions (SUGGEST: …)", () => {
  test("suggestionReplacement parses the body, ignores plain comments", () => {
    expect(suggestionReplacement("SUGGEST: the new wording")).toBe("the new wording");
    expect(suggestionReplacement("SUGGEST:no space")).toBe("no space");
    // Only the envelope's ONE separator space is stripped (ADR 0003); whitespace the
    // replacement was written with is part of the proposal (#75).
    expect(suggestionReplacement("SUGGEST:  400+ data")).toBe(" 400+ data");
    expect(suggestionReplacement("SUGGEST[g:7a]:  lead")).toBe(" lead");
    expect(suggestionReplacement("SUGGEST: ")).toBe(""); // suggest deleting the span
    expect(suggestionReplacement("just a normal comment")).toBeNull();
    expect(suggestionReplacement("please suggest an edit")).toBeNull(); // not a directive
  });
  test("applySuggestionEdit replaces the anchored span + the comment with the replacement", () => {
    const text = 'Pay {==implies a sacrifice, a cost you cannot get back==}{>>@claude: SUGGEST: implies a cost you don’t get back<<} here.';
    const sug = scanTokens(text).find((t) => t.type === "comment") as CommentToken;
    const edit = applySuggestionEdit(text, sug)!;
    const out = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
    expect(out).toBe("Pay implies a cost you don’t get back here.");
  });
  test("suggestionThreadEdit flattens a stacked anchor and keeps sibling discussion", () => {
    const text = "x {=={==old span==}{>>@a: SUGGEST: new span<<}==}{>>@b: keep talking<<} y";
    const a = scanTokens(text)
      .filter((t): t is CommentToken => t.type === "comment")
      .find((c) => c.body.includes("new span"))!;
    const acc = applySuggestionEdit(text, a)!;
    const out = text.slice(0, acc.from) + acc.insert + text.slice(acc.to);
    // span edited, stacked wrapper flattened, @b discussion preserved on the new span.
    expect(out).toBe("x {==new span==}{>>@b: keep talking<<} y");
  });
  test("applySuggestionEdit returns null for a non-suggestion or unanchored comment", () => {
    const plain = scanTokens("{==span==}{>>@a: just a note<<}").find((t) => t.type === "comment") as CommentToken;
    expect(applySuggestionEdit("{==span==}{>>@a: just a note<<}", plain)).toBeNull();
    const pt = scanTokens("text {>>@a: SUGGEST: x<<}").find((t) => t.type === "comment") as CommentToken;
    expect(applySuggestionEdit("text {>>@a: SUGGEST: x<<}", pt)).toBeNull(); // no highlight anchor
  });
  test("applySuggestionEdit keeps the replacement's leading space (#75: no 'used by400+')", () => {
    const text = "used by{== adopted by 400+ teams (onboarding==}{>>@claude: SUGGEST:  400+ data scientists (onboarding<<} today";
    const sug = scanTokens(text).find((t) => t.type === "comment") as CommentToken;
    const edit = applySuggestionEdit(text, sug)!;
    expect(text.slice(0, edit.from) + edit.insert + text.slice(edit.to)).toBe(
      "used by 400+ data scientists (onboarding today",
    );
  });
  test("applySuggestionEdit tolerates THREAD_GAP between highlight and comment (a stray space)", () => {
    // The emitter writes them zero-gap, but a stray space must NOT silently dead-click:
    // the anchor lookup uses the same adjacency rule as threading.
    const text = "Pay {==old span==} {>>@a: SUGGEST: new span<<} here.";
    const sug = scanTokens(text).find((t) => t.type === "comment") as CommentToken;
    const edit = applySuggestionEdit(text, sug)!;
    const out = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
    expect(out).toBe("Pay new span here."); // gap is consumed into the replacement
  });
  test("a SUGGEST reply mid-thread inherits the thread's anchor span (accept edits span, keeps the conversation)", () => {
    const text = "Pay {==the old span==}{>>@a: what about rewording?<<}{>>@b: SUGGEST: the new span<<} here.";
    const reply = scanTokens(text)
      .filter((t): t is CommentToken => t.type === "comment")
      .find((c) => c.body.includes("the new span"))!;
    // a reply deep in the thread is still recognised + applyable (inherits the root's anchor)
    expect(applicableSuggestionIds(text).has(reply.id)).toBe(true);
    expect(suggestCards(text).some((s) => s.commentFrom === reply.from && s.hasReplies)).toBe(true);
    const acc = applySuggestionEdit(text, reply)!;
    expect(text.slice(0, acc.from) + acc.insert + text.slice(acc.to)).toBe(
      "Pay {==the new span==}{>>@a: what about rewording?<<} here.",
    );
    const rej = rejectSuggestionEdit(text, reply)!;
    expect(text.slice(0, rej.from) + rej.insert + text.slice(rej.to)).toBe(
      "Pay {==the old span==}{>>@a: what about rewording?<<} here.",
    );
  });
  test("delete (empty replacement) with remaining discussion → point comments, no empty {====}", () => {
    const text = "Cut {==this span==}{>>@a: SUGGEST:<<}{>>@b: agreed<<} now.";
    const sug = scanTokens(text)
      .filter((t): t is CommentToken => t.type === "comment")
      .find((c) => suggestionReplacement(c.body) !== null)!;
    const acc = applySuggestionEdit(text, sug)!;
    expect(text.slice(0, acc.from) + acc.insert + text.slice(acc.to)).toBe("Cut {>>@b: agreed<<} now.");
  });
  test("rejectSuggestionEdit keeps the original span, drops the markup (mirror of accept=new/reject=old)", () => {
    const text = "Pay {==implies a sacrifice==}{>>@claude: SUGGEST: implies a cost<<} here.";
    const sug = scanTokens(text).find((t) => t.type === "comment") as CommentToken;
    const rej = rejectSuggestionEdit(text, sug)!;
    const out = text.slice(0, rej.from) + rej.insert + text.slice(rej.to);
    expect(out).toBe("Pay implies a sacrifice here."); // original span kept, suggestion gone
    // accept and reject hit the SAME range — only the inserted text differs.
    const acc = applySuggestionEdit(text, sug)!;
    expect({ from: rej.from, to: rej.to }).toEqual({ from: acc.from, to: acc.to });
    expect(rej.insert).toBe("implies a sacrifice");
    expect(acc.insert).toBe("implies a cost");
  });
  test("rejectSuggestionEdit returns null for a non-suggestion / unanchored comment", () => {
    const plain = scanTokens("{==s==}{>>@a: note<<}").find((t) => t.type === "comment") as CommentToken;
    expect(rejectSuggestionEdit("{==s==}{>>@a: note<<}", plain)).toBeNull();
    const pt = scanTokens("x {>>@a: SUGGEST: y<<}").find((t) => t.type === "comment") as CommentToken;
    expect(rejectSuggestionEdit("x {>>@a: SUGGEST: y<<}", pt)).toBeNull();
  });
  test("suggestCards surfaces each anchored SUGGEST with its span, replacement, and hasReplies", () => {
    // one bare suggestion + one with a reply thread + a plain anchored comment (ignored).
    const text =
      "A {==s1==}{>>@a: SUGGEST: r1<<} B {==s2==}{>>@b: SUGGEST: r2<<}{>>@c: good idea<<} C {==s3==}{>>@d: note<<}";
    const list = suggestCards(text);
    expect(list.length).toBe(2);
    const [a, b] = list;
    expect(a.replacement).toBe("r1");
    expect(a.hasReplies).toBe(false);
    expect(a.threadCount).toBe(1); // lone suggestion → no badge
    expect(text.slice(a.hlFrom, a.hlTo)).toBe("{==s1==}");
    expect(text.slice(a.commentFrom, a.commentTo)).toBe("{>>@a: SUGGEST: r1<<}");
    expect(b.replacement).toBe("r2");
    expect(b.hasReplies).toBe(true); // @c reply hangs off it — don't hide the thread
    expect(b.threadCount).toBe(2); // SUGGEST + @c reply → "💬 2" badge
  });
  test("applicableSuggestionIds = exactly the SUGGEST: comments whose Apply is real", () => {
    // anchored (real) + zero-gap, anchored with a stray space (real), an unanchored
    // point SUGGEST: (no anchor → excluded), and a plain comment (not a suggestion).
    const text =
      "A {==s1==}{>>@a: SUGGEST: r1<<} B {==s2==} {>>@b: SUGGEST: r2<<} C {>>@c: SUGGEST: r3<<} D {==s4==}{>>@d: plain<<}";
    const ids = applicableSuggestionIds(text);
    const comments = scanTokens(text).filter((t): t is CommentToken => t.type === "comment");
    const byBody = (needle: string) => comments.find((c) => c.body.includes(needle))!;
    expect(ids.has(byBody("r1").id)).toBe(true); // anchored, zero-gap
    expect(ids.has(byBody("r2").id)).toBe(true); // anchored across a space
    expect(ids.has(byBody("r3").id)).toBe(false); // SUGGEST: but no highlight anchor
    expect(ids.has(byBody("plain").id)).toBe(false); // anchored but not a SUGGEST:
    expect(ids.size).toBe(2);
  });
});

describe("suggestionGroupMembers — flatten a group for a 'see the whole set' view", () => {
  const text =
    "A {==network==}{>>@c: SUGGEST[g:bn]: network[^bn]<<} here, " +
    "and {==mind==}{>>@c: SUGGEST[g:bn]: mind[^bn-meta]<<} too, " +
    "plus {==cut==}{>>@c: SUGGEST[g:bn]:<<} gone. " +
    "Other {==thing==}{>>@c: SUGGEST[g:zz]: thing!<<} elsewhere.";
  test("returns every member of the group in document order, old → new", () => {
    const m = suggestionGroupMembers(text, "bn");
    expect(m.map((x) => x.anchorText)).toEqual(["network", "mind", "cut"]);
    expect(m.map((x) => x.replacement)).toEqual(["network[^bn]", "mind[^bn-meta]", ""]);
    expect(m.map((x) => x.isDelete)).toEqual([false, false, true]);
    // ordered by document offset
    expect(m.map((x) => x.from)).toEqual([...m].map((x) => x.from).sort((a, b) => a - b));
  });
  test("filters to the asked group; reads each span from its own highlight (stacked-safe)", () => {
    expect(suggestionGroupMembers(text, "zz").map((x) => x.anchorText)).toEqual(["thing"]);
    const stacked = "x {=={==old span==}{>>@a: SUGGEST[g:s1]: new span<<}==}{>>@b: SUGGEST[g:s1]: two<<} y";
    const m = suggestionGroupMembers(stacked, "s1");
    expect(m[0].anchorText).toBe("old span"); // the inner highlight's true span, not "{==old span==}"
    expect(m.map((x) => x.replacement)).toEqual(["new span", "two"]);
  });
  test("an unknown group id yields no members", () => {
    expect(suggestionGroupMembers(text, "nope")).toHaveLength(0);
  });
});

describe("formatComment — close-marker round-trip is faithful", () => {
  test("a body containing <<} survives format → scan unchanged", () => {
    const raw = formatComment("claude", "use <<} to close");
    const [t] = scanTokens(raw) as [CommentToken];
    expect(t.type).toBe("comment");
    expect(t.author).toBe("claude");
    // The displayed body restores the literal <<} (no stray zero-width space).
    expect(t.body).toBe("use <<} to close");
  });
});

describe("review-item editing", () => {
  test("edits a comment body while preserving its original author", () => {
    const source = "Before {>>@claude: rough note<<} after";
    const comment = scanTokens(source).find(isComment)!;

    const result = commentBodyEdit(comment, "Clearer note with {braces}\nand a second line.");

    expect(result).toEqual({
      ok: true,
      change: {
        from: comment.from,
        to: comment.to,
        insert: formatComment("claude", "Clearer note with {braces}\nand a second line."),
      },
    });
    if (!result.ok) throw new Error("expected editable comment");
    const edited =
      source.slice(0, result.change.from) +
      result.change.insert +
      source.slice(result.change.to);
    expect(scanTokens(edited).find(isComment)).toMatchObject({
      author: "claude",
      body: "Clearer note with {braces}\nand a second line.",
    });
  });

  test("preserves SUGGEST group metadata while editing only its proposed wording", () => {
    const source = "{==old words==}{>>@codex: SUGGEST[g:clarity]: new words<<}";
    const comment = scanTokens(source).find(isComment)!;

    const result = suggestionProposalEdit(source, comment, "much clearer words");

    expect(result).toEqual({
      ok: true,
      change: {
        from: comment.from,
        to: comment.to,
        insert: formatComment("codex", "SUGGEST[g:clarity]: much clearer words"),
      },
    });
  });

  test("edits native insertion and substitution proposals without changing the original side", () => {
    const source = "{++draft++} and {~~old~>draft~~}";
    const suggestions = scanTokens(source).filter(isSuggestion);

    expect(suggestionProposalEdit(source, suggestions[0], "final")).toEqual({
      ok: true,
      change: { from: 0, to: 11, insert: "{++final++}" },
    });
    expect(suggestionProposalEdit(source, suggestions[1], "final")).toEqual({
      ok: true,
      change: {
        from: source.indexOf("{~~"),
        to: source.length,
        insert: "{~~old~>final~~}",
      },
    });
  });

  test("fails safely for an empty comment, a deletion, or markup-breaking proposal text", () => {
    const comment = scanTokens("{>>@claude: note<<}").find(isComment)!;
    const deletion = scanTokens("{--remove me--}").find(isSuggestion)!;
    const insertion = scanTokens("{++draft++}").find(isSuggestion)!;

    expect(commentBodyEdit(comment, "   ")).toEqual({ ok: false, reason: "empty" });
    expect(suggestionProposalEdit("{--remove me--}", deletion, "replacement")).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(suggestionProposalEdit("{++draft++}", insertion, "break ++} markup")).toEqual({
      ok: false,
      reason: "invalid-markup",
    });
  });
});

describe("selection annotation editing", () => {
  test("creates a real SUGGEST card around selected prose", () => {
    const source = "Before selected words after";
    const from = source.indexOf("selected words");
    const to = from + "selected words".length;

    expect(
      selectionAnnotationEdit(source, from, to, "Luis", "clearer words", "suggestion"),
    ).toEqual({
      ok: true,
      change: {
        from,
        to,
        insert: "{==selected words==}{>>@Luis: SUGGEST: clearer words<<}",
      },
    });
  });

  test("refuses an empty or unwrappable suggestion instead of writing a point placeholder", () => {
    const source = "first paragraph\n\nsecond paragraph";

    expect(
      selectionAnnotationEdit(source, 0, source.length, "Luis", "replacement", "suggestion"),
    ).toEqual({ ok: false, reason: "not-wrappable" });
    expect(
      selectionAnnotationEdit("selected", 0, 8, "Luis", "   ", "suggestion"),
    ).toEqual({ ok: false, reason: "empty" });
  });
});

describe("commenting on words that end where another thread starts (#129)", () => {
  const FIRST = "{>>@Sam: First thread.<<}{>>@claude: Reply.<<}";
  const NEW = "{>>@Sam: New comment.<<}";
  /** Comment on `span` in `content`: the text written, and each card's comments. */
  const comment = (content: string, span: string, kind: "comment" | "suggestion" = "comment") => {
    const at = content.indexOf(span);
    const edit = selectionAnnotationEdit(content, at, at + span.length, "Sam", "New comment.", kind);
    if (!edit.ok) throw new Error(edit.reason);
    const { from, to, insert } = edit.change;
    const text = content.slice(0, from) + insert + content.slice(to);
    const cards = groupCards(scanTokens(text), text).map((card) =>
      card.comments.map((c) => c.body),
    );
    return { text, cards };
  };

  test("the new comment is a thread of its own on those words, and the old one keeps its text and order", () => {
    expect(comment(`Bring a warm coat!${FIRST} Thanks.`, "warm coat!")).toEqual({
      text: `Bring a ${FIRST}{==warm coat!==}${NEW} Thanks.`,
      cards: [["First thread.", "Reply."], ["New comment."]],
    });
  });

  test("a suggested edit too, and accepting it leaves the old thread and no extra space", () => {
    const { text, cards } = comment(`Bring a warm coat!${FIRST} Thanks.`, "warm coat!", "suggestion");
    expect(cards).toEqual([["First thread.", "Reply."], ["SUGGEST: New comment."]]);
    const suggested = scanTokens(text).filter((t): t is CommentToken => t.type === "comment").at(-1)!;
    const edit = applySuggestionEdit(text, suggested)!;
    expect(text.slice(0, edit.from) + edit.insert + text.slice(edit.to)).toBe(`Bring a ${FIRST}New comment. Thanks.`);
  });

  test("a thread that already stands apart is left where it is", () => {
    const apart = `Bring a {==coat==}{>>@Sam: Which?<<} {>>@Sam: Or two.<<} today.`;
    expect(comment(apart, "Bring a ").text).toBe(`{==Bring a ==}${NEW}${apart.slice(8)}`);
    // One space is enough to keep two threads apart.
    expect(comment(`Bring a coat ${FIRST} today.`, "coat")).toEqual({
      text: `Bring a {==coat==}${NEW} ${FIRST} today.`,
      cards: [["New comment."], ["First thread.", "Reply."]],
    });
  });

  test("where moving it would join it to something else, the new comment goes last, not on top", () => {
    expect(comment(`Coat{>>@Sam: Which?<<}warm${FIRST}.`, "warm").cards).toEqual([
      ["Which?"],
      ["First thread.", "Reply.", "New comment."],
    ]);
    expect(comment(`Bring {++a warm coat++}${FIRST}.`, "Bring {++a warm coat++}").cards).toEqual([
      ["First thread.", "Reply.", "New comment."],
    ]);
    expect(comment(`Bring {==a ==}coat${FIRST}.`, "coat").cards).toEqual([["First thread.", "Reply.", "New comment."]]);
  });
});
