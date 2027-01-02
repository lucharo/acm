import { describe, expect, test } from "bun:test";
import {
  guardedSpans,
  AmbiguityError,
  findThread,
  appendEdit,
  appendToThread,
  addComment,
  addSuggestion,
  addAnchoredComment,
  addSuggestionsAt,
  resolveSuggestion,
  resolveThread,
  threadsSummary,
  resolveSuggestionGroup,
} from "./agentEdits";
import {
  groupThreads,
  groupCards,
  scanTokens,
  suggestionReplacement,
  suggestionGroupId,
  suggestCards,
} from "./criticmarkup";
import type { CommentToken } from "./types";
import { withCardSeen } from "./seenState";

const DOC =
  "Intro. The {==quick brown fox==}{>>@luis: too vivid?<<} jumps. " +
  "A plain sentence about attention and focus here. " +
  "The {==lazy dog==}{>>@luis: define?<<}{>>@maya: agree<<} sleeps. " +
  "And {==a tired claim==}{>>@claude: SUGGEST: a sharper claim<<} ends it.";

describe("findThread — unique match or throw", () => {
  test("finds the one thread containing the phrase", () => {
    const th = findThread(DOC, "too vivid");
    expect(th.comments[0].body).toContain("too vivid");
  });
  test("throws when zero match", () => {
    expect(() => findThread(DOC, "nonexistent phrase")).toThrow(AmbiguityError);
  });
  test("throws when more than one matches", () => {
    // "define" is unique, but a phrase in two threads would throw — craft one:
    const d = "x {==a==}{>>@l: shared word<<} y {==b==}{>>@m: shared word<<} z";
    expect(() => findThread(d, "shared word")).toThrow(AmbiguityError);
  });
});

describe("a reply where a whole group is spoken of (#97)", () => {
  const content = "One {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: NOTE[g:x]: why<<}.";

  test("is about the group too, unless it is not just one comment", () => {
    expect(appendEdit(content, "why", "{>>@claude: yes<<}")!.insert).toBe("{>>@claude: NOTE[g:x]: yes<<}");
    const prose = " as in `{>>@claude: yes<<}` here";
    expect(appendEdit(content, "why", prose)!.insert).toBe(prose);
  });
});

describe("appendToThread — idempotent reply append", () => {
  test("appends at the thread end, threading the reply", () => {
    const marker = "{>>@claude: yes — tightened<<}";
    const { content, skipped } = appendToThread(DOC, "too vivid", marker);
    expect(skipped).toBe(false);
    // the new comment sits immediately after the matched thread's last comment
    expect(content).toContain("{>>@luis: too vivid?<<}{>>@claude: yes — tightened<<}");
  });
  test("re-running with the same marker is a no-op (idempotent)", () => {
    const marker = "{>>@claude: yes<<}";
    const once = appendToThread(DOC, "too vivid", marker).content;
    const twice = appendToThread(once, "too vivid", marker);
    expect(twice.skipped).toBe(true);
    expect(twice.content).toBe(once);
  });
});

describe("addComment / addSuggestion", () => {
  test("addComment threads a reply by author", () => {
    const out = addComment(DOC, "define?", "claude", "the gap between intent and action");
    expect(out).toContain("{>>@claude: the gap between intent and action<<}");
    // joined onto the @luis/@maya thread (after @maya)
    expect(out).toContain("{>>@maya: agree<<}{>>@claude: the gap between intent and action<<}");
  });
  test("addSuggestion wraps a unique prose span as an anchored SUGGEST", () => {
    const out = addSuggestion(DOC, "attention and focus", "claude", "attention");
    expect(out).toContain("{==attention and focus==}{>>@claude: SUGGEST: attention<<}");
  });
  test("addSuggestion refuses an ambiguous / in-markup span", () => {
    expect(() => addSuggestion(DOC, "The ", "claude", "x")).toThrow(AmbiguityError); // appears twice
    expect(() => addSuggestion(DOC, "quick brown fox", "claude", "x")).toThrow(AmbiguityError); // inside a highlight
  });
  test("addSuggestion wraps a span CONTAINING a complete tracked change", () => {
    const doc = "Intro. Writing it was {++genuinely++} hard and rewarding. End.";
    const out = addSuggestion(doc, "was {++genuinely++} hard", "claude", "was hard");
    expect(out).toContain("{==was {++genuinely++} hard==}{>>@claude: SUGGEST: was hard<<}");
    // …and the result is a live, applyable suggestion.
    const [t] = threadsSummary(out);
    expect(t.applicable).toBe(true);
  });
  test("addSuggestion still refuses a span that CUTS a tracked change", () => {
    const doc = "Writing it was {++genuinely++} hard.";
    expect(() => addSuggestion(doc, "was {++genuinely", "claude", "x")).toThrow(AmbiguityError);
  });
});

describe("addAnchoredComment — a new comment on bare prose (#42)", () => {
  test("wraps the unique prose span and attaches the comment after it", () => {
    const out = addAnchoredComment(DOC, "attention and focus", "claude", "which one?");
    expect(out).toBe(
      DOC.replace("attention and focus", "{==attention and focus==}{>>@claude: which one?<<}"),
    );
  });
  test("with a group, tags the body NOTE[g:<id>]: (#77)", () => {
    const out = addAnchoredComment(DOC, "attention and focus", "claude", "which one?", "pass1");
    expect(out).toBe(
      DOC.replace(
        "attention and focus",
        "{==attention and focus==}{>>@claude: NOTE[g:pass1]: which one?<<}",
      ),
    );
  });
  test("rejects a group id with a space or a closing bracket", () => {
    expect(() => addAnchoredComment(DOC, "attention and focus", "claude", "x", "a b")).toThrow("invalid group id");
    expect(() => addAnchoredComment(DOC, "attention and focus", "claude", "x", "a]")).toThrow("invalid group id");
  });
  test("refuses a span that occurs twice or sits inside an existing anchor", () => {
    expect(() => addAnchoredComment(DOC, "The ", "claude", "x")).toThrow(AmbiguityError);
    expect(() => addAnchoredComment(DOC, "quick brown fox", "claude", "x")).toThrow(AmbiguityError);
  });
});

describe("agent comments right before another thread (#129)", () => {
  const doc = "Bring a warm coat!{>>@Sam: First.<<} Thanks.";
  const threads = (text: string) =>
    groupThreads(scanTokens(text).filter((t): t is CommentToken => t.type === "comment"), text).map((t) => t.comments.map((c) => c.body));

  test("comment, suggest and a batch of suggestions each leave that thread its own", () => {
    expect(threads(addAnchoredComment(doc, "warm coat!", "claude", "Which?"))).toEqual([["First."], ["Which?"]]);
    expect(threads(addSuggestion(doc, "warm coat!", "claude", "scarf"))).toEqual([["First."], ["SUGGEST: scarf"]]);
    const { content } = addSuggestionsAt(
      doc,
      [
        { from: 8, to: 13, replacement: "thick" },
        { from: 13, to: 18, replacement: "scarf" },
      ],
      "claude",
      "g",
    );
    expect(threads(content)).toEqual([["First."], ["SUGGEST[g:g]: thick"], ["SUGGEST[g:g]: scarf"]]);
  });
});

describe("addSuggestionsAt — SUGGEST cards at exact offsets (#29)", () => {
  test("wraps each span as a grouped SUGGEST card, leaving the rest byte-identical", () => {
    const doc = "We recieve teh parcel.";
    const out = addSuggestionsAt(
      doc,
      [
        { from: 3, to: 10, replacement: "receive" },
        { from: 11, to: 14, replacement: "the" },
      ],
      "claude",
      "spelling",
    );
    expect(out.content).toBe(
      "We {==recieve==}{>>@claude: SUGGEST[g:spelling]: receive<<} " +
        "{==teh==}{>>@claude: SUGGEST[g:spelling]: the<<} parcel.",
    );
    expect(out.skipped).toEqual([]);
  });
  test("skips a span inside existing markup and reports it", () => {
    const doc = "A {==recieve==}{>>@luis: hm<<} and recieve.";
    const out = addSuggestionsAt(
      doc,
      [
        { from: 5, to: 12, replacement: "receive" },
        { from: 35, to: 42, replacement: "receive" },
      ],
      "claude",
      "spelling",
    );
    expect(out.content).toBe(
      "A {==recieve==}{>>@luis: hm<<} and {==recieve==}{>>@claude: SUGGEST[g:spelling]: receive<<}.",
    );
    expect(out.skipped).toEqual([{ from: 5, to: 12, replacement: "receive" }]);
  });
  test("the cards resolve as one group: accept-all applies every fix", () => {
    const doc = "We recieve teh parcel.";
    const { content } = addSuggestionsAt(
      doc,
      [
        { from: 3, to: 10, replacement: "receive" },
        { from: 11, to: 14, replacement: "the" },
      ],
      "claude",
      "spelling",
    );
    expect(resolveSuggestionGroup(content, "spelling", "accept").content).toBe("We receive the parcel.");
  });
});

describe("suggestion groups (#21)", () => {
  // Two related edits, tagged with one group id, in different paragraphs.
  const GDOC =
    "Move the clause: {==delete this here==}{>>@claude: SUGGEST[g:7a]: <<} and then.\n\n" +
    "Land it there: {==old wording==}{>>@claude: SUGGEST[g:7a]: old wording, plus the moved clause<<} done.\n\n" +
    "Unrelated: {==solo span==}{>>@claude: SUGGEST: solo replacement<<} stays.";

  test("the [g:id] tag parses: replacement excludes it, group id extracted", () => {
    expect(suggestionReplacement("SUGGEST[g:7a]: new words")).toBe("new words");
    expect(suggestionGroupId("SUGGEST[g:7a]: new words")).toBe("7a");
    expect(suggestionGroupId("SUGGEST: untagged")).toBeNull();
    expect(suggestionGroupId("a plain comment")).toBeNull();
  });

  test("suggestCards carries groupId + groupSize", () => {
    const sugs = suggestCards(GDOC);
    expect(sugs).toHaveLength(3);
    const grouped = sugs.filter((s) => s.groupId === "7a");
    expect(grouped).toHaveLength(2);
    for (const s of grouped) expect(s.groupSize).toBe(2);
    expect(sugs.find((s) => s.groupId === null)!.groupSize).toBe(1);
  });

  test("accept-all applies every member in one batch; the solo suggestion is untouched", () => {
    const { content, applied, skipped } = resolveSuggestionGroup(GDOC, "7a", "accept");
    expect(applied).toBe(2);
    expect(skipped).toBe(0);
    expect(content).toContain("Move the clause:  and then."); // empty replacement = delete
    expect(content).toContain("Land it there: old wording, plus the moved clause done.");
    expect(content).toContain("{==solo span==}{>>@claude: SUGGEST: solo replacement<<}");
  });

  test("reject-all keeps every original span, drops the group's SUGGEST comments", () => {
    const { content } = resolveSuggestionGroup(GDOC, "7a", "reject");
    expect(content).toContain("Move the clause: delete this here and then.");
    expect(content).toContain("Land it there: old wording done.");
    expect(content).not.toContain("[g:7a]");
  });

  test("two members on ONE thread are contradictory — first wins, second stays pending", () => {
    const doc =
      "x {==span==}{>>@a: SUGGEST[g:z]: first<<}{>>@b: SUGGEST[g:z]: second<<} y";
    const { content, applied, skipped } = resolveSuggestionGroup(doc, "z", "accept");
    expect(applied).toBe(1);
    expect(skipped).toBe(1);
    // The first member's accept keeps the remaining discussion (thread rebuild),
    // so the second suggestion SURVIVES, now anchored on the edited span.
    expect(content).toBe("x {==first==}{>>@b: SUGGEST[g:z]: second<<} y");
  });

  test("unknown / empty group throws", () => {
    expect(() => resolveSuggestionGroup(GDOC, "nope", "accept")).toThrow(AmbiguityError);
  });

  test("addSuggestion --group writes the tagged form", () => {
    const out = addSuggestion("plain prose here", "prose", "claude", "wording", "7a");
    expect(out).toContain("{==prose==}{>>@claude: SUGGEST[g:7a]: wording<<}");
  });
});

describe("resolveSuggestion accept/reject", () => {
  test("accept keeps the proposed wording", () => {
    const out = resolveSuggestion(DOC, "a sharper claim", "accept");
    expect(out).toContain("And a sharper claim ends it.");
    expect(out).not.toContain("SUGGEST");
  });
  test("reject keeps the original span", () => {
    const out = resolveSuggestion(DOC, "a sharper claim", "reject");
    expect(out).toContain("And a tired claim ends it.");
    expect(out).not.toContain("SUGGEST");
  });
  test("an empty-replacement suggestion can be accepted by its anchor phrase", () => {
    const doc =
      "Keep this, but remove {==the redundant trailing clause==}{>>@claude: SUGGEST: <<}.";
    const out = resolveSuggestion(doc, "redundant trailing clause", "accept");
    expect(out).toBe("Keep this, but remove .");
  });
  test("an empty-replacement reply suggestion can be accepted or rejected by its thread anchor", () => {
    const doc =
      "Keep {==the discussed clause==}{>>@luis: Does this belong?<<}{>>@claude: SUGGEST: <<} here.";

    expect(resolveSuggestion(doc, "discussed clause", "accept")).toBe(
      "Keep {>>@luis: Does this belong?<<} here.",
    );
    expect(resolveSuggestion(doc, "discussed clause", "reject")).toBe(
      "Keep {==the discussed clause==}{>>@luis: Does this belong?<<} here.",
    );
  });
});

describe("resolveThread", () => {
  test("strips the anchor + comments, keeps the span prose", () => {
    const out = resolveThread(DOC, "define?");
    expect(out).toContain("The lazy dog sleeps.");
    expect(out).not.toContain("@maya");
  });
});

describe("a thread named by its #id", () => {
  // Two threads that say the same thing: no phrase can tell them apart.
  const TWINS =
    "Sown in {==February==}{>>@luis: which year?<<}, picked in {==April==}{>>@luis: which year?<<}.";
  const april = () => `#${threadsSummary(TWINS)[1].id}`;

  test("reply and resolve act on that thread alone", () => {
    expect(addComment(TWINS, april(), "claude", "2024")).toBe(
      "Sown in {==February==}{>>@luis: which year?<<}, picked in {==April==}{>>@luis: which year?<<}{>>@claude: 2024<<}.",
    );
    expect(resolveThread(TWINS, april())).toBe("Sown in {==February==}{>>@luis: which year?<<}, picked in April.");
  });

  test("a phrase that matches both is refused, naming their ids", () => {
    const [a, b] = threadsSummary(TWINS).map((t) => `#${t.id}`);
    expect(() => addComment(TWINS, "which year?", "claude", "2024")).toThrow(
      `matched 2 threads (need exactly 1): ${a}, ${b}. Use the #id in place of the text`,
    );
  });

  test("accept takes the card's own id, or the id of the thread it answers", () => {
    const doc = "A {==wet==}{>>@luis: dull<<}{>>@claude: SUGGEST: sodden<<} bed, a {==wet==}{>>@claude: SUGGEST: sodden<<} path.";
    const [bed, path] = threadsSummary(doc).map((t) => `#${t.id}`);
    expect(resolveSuggestion(doc, path, "accept")).toBe(
      "A {==wet==}{>>@luis: dull<<}{>>@claude: SUGGEST: sodden<<} bed, a sodden path.",
    );
    expect(resolveSuggestion(doc, bed, "accept")).toBe(
      "A {==sodden==}{>>@luis: dull<<} bed, a {==wet==}{>>@claude: SUGGEST: sodden<<} path.",
    );
  });

  test("two different comments never share an id, even when their hashes collide", () => {
    const doc = "A {==x==}{>>@luis: Ab<<} b {==y==}{>>@luis: BA<<}.";
    const [, second] = threadsSummary(doc).map((t) => `#${t.id}`);
    expect(resolveThread(doc, second)).toBe("A {==x==}{>>@luis: Ab<<} b y.");
  });

  test("text that looks like an id but names no thread is still matched as text", () => {
    const doc = "A {==claim==}{>>@luis: see #120<<}.";
    expect(addComment(doc, "#120", "claude", "done")).toBe("A {==claim==}{>>@luis: see #120<<}{>>@claude: done<<}.");
  });
});

describe("threadsSummary", () => {
  test("carries every comment in full, however long", () => {
    const long = "word ".repeat(60).trim();
    const doc = `A {==claim==}{>>@luis: ${long}<<}{>>@claude: on it<<}.`;
    expect(threadsSummary(doc)[0].comments).toEqual([
      { author: "luis", body: long },
      { author: "claude", body: "on it" },
    ]);
  });

  test("summarises anchor, authors, count, applicability", () => {
    const s = threadsSummary(DOC);
    const dog = s.find((t) => t.anchor === "lazy dog")!;
    expect(dog.authors).toEqual(["luis", "maya"]);
    expect(dog.count).toBe(2);
    expect(dog.applicable).toBe(false);
    const sug = s.find((t) => t.anchor === "a tired claim")!;
    expect(sug.applicable).toBe(true); // carries an applyable SUGGEST
  });

  test("anchor uses the same gap-tolerant rule as applicability (stray space)", () => {
    // A space between span and comment must not yield `anchor: null` on a thread
    // that IS applyable — the two fields previously used different adjacency rules.
    const doc = "The {==argument is methodical==} {>>@claude: SUGGEST: argument is systematic<<} here.";
    const [t] = threadsSummary(doc);
    expect(t.applicable).toBe(true);
    expect(t.anchor).toBe("argument is methodical");
  });

  test("anchor resolves when the span wraps tracked changes", () => {
    const doc = "A {==span with {++new++} bits==}{>>@claude: SUGGEST: cleaner span<<} here.";
    const [t] = threadsSummary(doc);
    expect(t.applicable).toBe(true);
    expect(t.anchor).toBe("span with {++new++} bits");
  });

  test("seen requires EVERY comment's key in the set (GUI rule); default is unseen", () => {
    const key = (author: string, body: string) => `${author}\u0000${body}`;
    // Only the first of the lazy-dog thread's two comments is seen → thread unseen;
    // the fully-covered fox thread → seen. No set at all → everything unseen.
    const seenKeys = new Set([key("luis", "define?"), key("luis", "too vivid?")]);
    const s = threadsSummary(DOC, seenKeys);
    expect(s.find((t) => t.anchor === "quick brown fox")!.seen).toBe(true);
    expect(s.find((t) => t.anchor === "lazy dog")!.seen).toBe(false);
    expect(threadsSummary(DOC).every((t) => t.seen === false)).toBe(true);
  });

  test("flags a thread whose edit request has no SUGGEST answer yet (#76)", () => {
    const doc =
      "A {==wordy bit==}{>>@claude: tighten?<<}{>>@You: please suggest an edit<<} and " +
      "{==done bit==}{>>@claude: tighten?<<}{>>@You: please suggest an edit<<}{>>@claude: SUGGEST: done<<}.";
    expect(threadsSummary(doc).map((t) => t.editRequested)).toEqual([true, false]);
  });

  test("awaitingAgent: the person (the editor's author name) has the last word (#31)", () => {
    const doc =
      "A {==one==}{>>@claude: tighten?<<}{>>@Luis: yes<<} b {==two==}{>>@Luis: why?<<}{>>@claude: because<<} " +
      "c {==three==}{>>@claude: note<<}.";
    expect(threadsSummary(doc, new Set(), "Luis").map((t) => [t.anchor, t.lastAuthor, t.awaitingAgent])).toEqual([
      ["one", "Luis", true],
      ["two", "claude", false],
      ["three", "claude", false],
    ]);
    // The default person is the editor's default author name, "You".
    expect(threadsSummary("A {==x==}{>>@You: hm<<}.").map((t) => t.awaitingAgent)).toEqual([true]);
  });

  test("a thread on an inline suggestion has a seen state only once the person commented there (GUI parity)", () => {
    const doc = (comments: string) => `It was {++genuinely++}${comments} hard.`;
    const state = (text: string, seen = new Set<string>()) =>
      threadsSummary(text, seen, "Luis").map((t) => [t.onSuggestion, t.seen, t.awaitingAgent]);
    const replied = doc("{>>@claude: warmer<<}{>>@Luis: is this right?<<}");
    const seen = withCardSeen(new Set(), groupCards(scanTokens(replied), replied)[0], true);

    expect(state(doc("{>>@claude: warmer<<}"))).toEqual([[true, null, false]]);
    expect(state(replied)).toEqual([[true, false, true]]);
    // Seen by the person, and still the agent's turn.
    expect(state(replied, seen)).toEqual([[true, true, true]]);
  });

  test("feedback the GUI keeps on a card of its own keeps the thread unseen (GUI parity)", () => {
    const doc = "{++a++}{>>@Luis: ok<<}{====}{>>@claude: new feedback<<}";
    const [suggestion, feedback] = groupCards(scanTokens(doc), doc);
    const seen = withCardSeen(new Set(), suggestion, true);
    expect(threadsSummary(doc, seen, "Luis").map((t) => t.seen)).toEqual([false]);
    expect(threadsSummary(doc, withCardSeen(seen, feedback, true), "Luis").map((t) => t.seen)).toEqual([true]);
  });
});

describe("guardedSpans", () => {
  test.each([
    ["first\nmiddle\nlast{++new++}", "{--first\nmiddle\nlast--}{++new++}"],
    ["{++new++}first\nmiddle\nlast", "{++new++}{--first\nmiddle\nlast--}"],
  ])("text wrapped as half of a replacement is guarded whole: %j", (base, content) => {
    const middle = base.indexOf("middle");

    expect(guardedSpans(base, content).some((span) => span.from < middle && middle < span.to)).toBe(true);
  });
});
