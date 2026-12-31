import { describe, expect, test } from "bun:test";

import { groupCards, scanTokens } from "./criticmarkup";
import {
  canMarkSeen,
  isCardSeen,
  seenAfterDecision,
  withCardSeen,
  withCardUnseen,
  legacySeenQuarantinePatch,
  mergeConfigPatch,
  seenLocalStorageKey,
  seenPatchForDocument,
  seenStateForDocument,
} from "./seenState";

describe("per-document seen state", () => {
  test("identical comment identities remain independent across documents", () => {
    const key = "maya\u0000Same comment";
    const config = {
      seenByDocument: {
        "/docs/first.md": [key],
        "/docs/second.md": [],
      },
    };

    expect(seenStateForDocument(config, "/docs/first.md")).toEqual({
      keys: [key],
      source: "document",
    });
    expect(seenStateForDocument(config, "/docs/second.md")).toEqual({
      keys: [],
      source: "document",
    });
  });

  test("an explicit document slice keeps seen keys while their comments are temporarily absent", () => {
    const key = "maya\u0000Restored by undo";

    expect(
      seenStateForDocument(
        { seenByDocument: { "/docs/first.md": [key] } },
        "/docs/first.md",
        new Set(),
      ),
    ).toEqual({ keys: [key], source: "document" });
  });

  test("unscoped legacy seen state is quarantined instead of hiding matching comments", () => {
    const current = "maya\u0000Current";
    const other = "maya\u0000Other";
    const config = { seen: [current, other] };

    expect(
      seenStateForDocument(
        config,
        "/docs/current.md",
        new Set([current]),
      ),
    ).toEqual({ keys: [], source: "legacy" });
    expect(legacySeenQuarantinePatch(config)).toEqual({
      seen: [],
      seenLegacyQuarantine: [current, other],
    });
  });

  test("an empty legacy array does not trigger document migration", () => {
    expect(seenStateForDocument({ seen: [] }, "/docs/current.md")).toEqual({
      keys: [],
      source: "none",
    });
  });

  test("narrow patches preserve another document's seen state", () => {
    expect(
      mergeConfigPatch(
        { seenByDocument: { "/docs/first.md": ["first"] }, settings: { theme: "dark" } },
        { seenByDocument: { "/docs/second.md": ["second"] } },
      ),
    ).toEqual({
      seenByDocument: {
        "/docs/first.md": ["first"],
        "/docs/second.md": ["second"],
      },
      settings: { theme: "dark" },
    });
  });

  test("local cache keys cannot collide across documents", () => {
    expect(seenLocalStorageKey("/docs/first.md")).toBe(
      "acm-seen:%2Fdocs%2Ffirst.md",
    );
    expect(seenLocalStorageKey("/docs/second.md")).not.toBe(
      seenLocalStorageKey("/docs/first.md"),
    );
  });
});

describe("seen state of a suggestion card", () => {
  const cardsOf = (text: string) => groupCards(scanTokens(text), text);
  const seenBySam = (text: string, seen: Set<string>) => cardsOf(text).map((card) => isCardSeen(card, seen, "Sam"));
  const REPLIED = "Walk {++at dawn++}{>>@Sam: too vague?<<} here.";
  const marked = (text = REPLIED) => withCardSeen(new Set(), cardsOf(text)[0], true);

  test("needs a comment by the person: their name setting, or no name when it is empty", () => {
    const can = (text: string, author: string) => canMarkSeen(cardsOf(text)[0], author);
    expect(can("{++a++}", "Sam")).toBe(false);
    expect(can("{++a++}{>>@claude: why<<}", "Sam")).toBe(false);
    expect(can("{++a++}{>>@claude: why<<}{>>@Sam: ok<<}", " Sam ")).toBe(true);
    expect(can("{++a++}{>>no name<<}", "")).toBe(true);
    expect(can("{==a==}{>>@claude: a comment thread<<}", "Sam")).toBe(true);
  });

  test("marks and unmarks", () => {
    const seen = marked();
    expect(seenBySam(REPLIED, new Set())).toEqual([false]);
    expect(seenBySam(REPLIED, seen)).toEqual([true]);
    expect(withCardSeen(seen, cardsOf(REPLIED)[0], false)).toEqual(new Set());
  });

  test("a new comment by someone else makes it unseen again", () => {
    expect(seenBySam("Walk {++at dawn++}{>>@Sam: too vague?<<}{>>@claude: how about six?<<} here.", marked())).toEqual([false]);
  });

  test("rewriting the suggestion under the same reply makes it unseen again, for every kind of change", () => {
    const reply = "{>>@Sam: too vague?<<}";
    for (const [before, after] of [
      ["{++at dawn++}", "{++at six++}"],
      ["{--at dawn--}", "{--dawn--}"],
      ["{~~at dawn~>early~~}", "{~~at dawn~>at six~~}"],
      ["{++at dawn++}", "{~~late~>at dawn~~}"],
    ]) {
      const seen = marked(before + reply);
      expect(seenBySam(before + reply, seen)).toEqual([true]);
      expect(seenBySam(after + reply, seen)).toEqual([false]);
    }
  });

  test("moving elsewhere in the document, or CRLF line endings, keep it seen", () => {
    const block = "{++one\ntwo++}{>>@Sam: ok\nthen<<}";
    expect(cardsOf(block)[0].kind).toBe("suggestion");
    const seen = marked(block);
    expect(seenBySam(`New first line.\r\n\r\n${block.replaceAll("\n", "\r\n")}`, seen)).toEqual([true]);
  });

  test("a reply to an addition of several paragraphs leaves it one suggestion, seen with its reply", () => {
    const cards = cardsOf("Intro\n\n{++First.\n\nSecond.++}{>>@Sam: ok<<}\n\nNext");
    expect(cards.map((c) => [c.kind, c.comments.length])).toEqual([["suggestion", 1]]);
    expect(isCardSeen(cards[0], withCardSeen(new Set(), cards[0], true), "Sam")).toBe(true);
  });

  test("the same short reply on two suggestions marks only the one that was marked, and a rewrite cannot borrow the other's state", () => {
    const seen = marked("{++a++}{>>@Sam: ok<<}");
    expect(seenBySam("{++a++}{>>@Sam: ok<<} and {++b++}{>>@Sam: ok<<}", seen)).toEqual([true, false]);
    const both = withCardSeen(seen, cardsOf("{++b++}{>>@Sam: no<<}")[0], true);
    expect(seenBySam("{++b++}{>>@Sam: ok<<}", both)).toEqual([false]);
  });

  const decide = (before: string, after: string, seen: Set<string>, index = 0) => {
    const card = cardsOf(before).filter((c) => c.kind === "suggestion")[index];
    return seenAfterDecision(seen, card, "Sam", before, after);
  };

  test("deciding a seen suggestion leaves its comments seen; deciding an unseen one does not", () => {
    const accepted = "Walk at dawn{>>@Sam: too vague?<<} here.";
    expect(seenBySam(accepted, marked())).toEqual([false]);
    expect(seenBySam(accepted, decide(REPLIED, accepted, marked()))).toEqual([true]);
    expect(decide(REPLIED, accepted, new Set())).toEqual(new Set());
  });

  test("an accept that was undone does not make the thread seen when the suggestion is unmarked and accepted again", () => {
    const accepted = "Walk at dawn{>>@Sam: too vague?<<} here.";
    const unmarked = withCardSeen(decide(REPLIED, accepted, marked()), cardsOf(REPLIED)[0], false);
    expect(seenBySam(accepted, decide(REPLIED, accepted, unmarked))).toEqual([false]);
  });

  test("redoing an accept after unmarking the restored suggestion leaves the thread unseen, and other threads as they were", () => {
    const accepted = "Walk at dawn{>>@Sam: too vague?<<} here.";
    const restored = decide(REPLIED, accepted, marked());
    const cards = cardsOf(REPLIED);
    expect(seenBySam(accepted, withCardUnseen(restored, cards[0], cards))).toEqual([false]);

    const withTwin = `${REPLIED}\n\n{==x==}{>>@Sam: too vague?<<}`;
    const both = cardsOf(withTwin);
    expect(seenBySam(withTwin, withCardUnseen(restored, both[0], both))).toEqual([false, true]);
  });

  test("the same redo leaves the thread unseen when its reply had gone to the suggestion next to it", () => {
    const before = "{++first++}{>>@Sam: one<<}{--second--}{>>@Sam: two<<}";
    const after = "{++first++}{>>@Sam: one<<}{>>@Sam: two<<}";
    const cards = cardsOf(before);
    const both = withCardSeen(withCardSeen(new Set(), cards[0], true), cards[1], true);
    const unmarked = withCardUnseen(decide(before, after, both, 1), cards[1], cards);
    expect(seenBySam(before, unmarked)).toEqual([true, false]);
    expect(seenBySam(after, unmarked)).toEqual([false]);
  });

  test("comments that end up on the suggestion next to the decided one keep their state there", () => {
    const before = "1. {++first++}{>>@Sam: one<<}{--second--}{>>@Sam: two<<}\n9. x";
    const after = "1. {++first++}{>>@Sam: one<<}{>>@Sam: two<<}\n10. x"; // and a list renumbered
    const [first, second] = cardsOf(before);
    const both = withCardSeen(withCardSeen(new Set(), first, true), second, true);
    expect(seenBySam(after, decide(before, after, both, 1))).toEqual([true]);
    expect(seenBySam(after, decide(before, after, withCardSeen(both, second, false), 1))).toEqual([false]);
    expect(seenBySam(after, decide(before, after, withCardSeen(both, first, false), 1))).toEqual([false]);
  });

  test("a seen comment that lands beside the same words on an unseen suggestion does not make that one seen", () => {
    const before = "{++first++}{>>@Sam: ok<<}{--second--}{>>@Sam: ok<<}";
    const after = "{++first++}{>>@Sam: ok<<}{>>@Sam: ok<<}";
    const onlySecond = withCardSeen(new Set(), cardsOf(before)[1], true);
    expect(seenBySam(after, decide(before, after, onlySecond, 1))).toEqual([false]);
  });
});
