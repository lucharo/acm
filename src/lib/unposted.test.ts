import { beforeEach, describe, expect, test } from "bun:test";
import { groupCards, scanTokens } from "./criticmarkup";
import {
  NEW_COMMENT,
  cardWords,
  dropUnposted,
  followUnposted,
  groupReplyKey,
  keepUnposted,
  lastTypedInto,
  onUnpostedChange,
  openUnposted,
  passGroupReply,
  readUnposted,
  respotUnposted,
  rewordingKey,
  spotOf,
  strandedUnposted,
  unpostedFor,
  unpostedStorageKey,
} from "./unposted";

const PATH = "/docs/allotment.md";
let store: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
beforeEach(() => {
  const kept = new Map<string, string>();
  store = {
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => void kept.set(k, v),
    removeItem: (k) => void kept.delete(k),
    key: (i) => [...kept.keys()][i] ?? null,
    get length() {
      return kept.size;
    },
  };
});
const keep = (key: string, text: string | null, at = 1, spot: string | null = null) =>
  keepUnposted(PATH, { key, text, mode: "reply", quote: "Plot 9", spot }, at, store);

describe("words not posted yet", () => {
  test("each box keeps its own, per document, and an emptied box keeps none", () => {
    keep("a", "half a reply");
    keep("b", "another", 2);
    expect(readUnposted(PATH, store).map((u) => u.text)).toEqual(["another", "half a reply"]);
    expect(readUnposted("/docs/other.md", store)).toEqual([]);

    keep("a", "  ", 3);
    expect(unpostedFor(PATH, "a", store)).toBeNull();
    dropUnposted(PATH, "b", store);
    expect(readUnposted(PATH, store)).toEqual([]);
  });

  test("unreadable storage reads as nothing kept", () => {
    store.setItem(unpostedStorageKey(store, PATH, "a"), "{not json");
    expect(readUnposted(PATH, store)).toEqual([]);
  });

  test("a full store does not stop the typing", () => {
    store.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(() => keep("a", "half a reply")).not.toThrow();
  });

  test("what a full store would not take is kept while the page is open, over the older words it holds", () => {
    keep("a", "half");
    let full = true;
    const saves = store.setItem;
    store.setItem = (k, v) => {
      if (full) throw new Error("QuotaExceededError");
      saves(k, v);
    };
    keep("a", "half a reply", 2);
    expect(unpostedFor(PATH, "a", store)?.text).toBe("half a reply");
    full = false;
    keep("a", "half a reply, and more", 3);
    expect(store.getItem(unpostedStorageKey(store, PATH, "a"))).toContain("half a reply, and more");
  });

  test("with storage switched off, each change is still told to who listens", () => {
    const heard: number[] = [];
    const off = onUnpostedChange(() => heard.push(readUnposted("/off.md", null).length));
    keepUnposted("/off.md", { key: "a", text: "half", mode: "reply", quote: "", spot: null }, 1, null);
    dropUnposted("/off.md", "a", null);
    off();
    expect(heard).toEqual([1, 0]);
  });

  test("words go back to their comment after the text before it changed while it was open", () => {
    const text = "In March.\n\nPlot 9{>>@Sam: which?<<} did.";
    const [sam] = scanTokens(text);
    keep(sam.id, "the east one", 1, spotOf(text, [sam], sam.id));
    const edited = text.replace("Plot 9", "The ninth plot");
    respotUnposted(PATH, edited, scanTokens(edited), store);
    openUnposted(PATH, edited, store);
    expect(unpostedFor(PATH, sam.id, store)?.text).toBe("the east one");
  });

  test("words are stranded once their comment has gone, whether a reply or a rewording", () => {
    keep("here", "reply");
    keep("gone", "reply to what went");
    keep(rewordingKey("here"), "reworded");
    keep(rewordingKey("gone"), "reworded what went");
    const texts = strandedUnposted(readUnposted(PATH, store), new Set(["here"])).map((u) => u.text);
    expect(texts.sort()).toEqual(["reply to what went", "reworded what went"]);
  });

  test("a new comment being typed is not stranded; after a reload it is, and the next one does not write over it", () => {
    keep(NEW_COMMENT, "first thought", 5);
    expect(strandedUnposted(readUnposted(PATH, store), new Set())).toEqual([]);

    openUnposted(PATH, "", store);
    keep(NEW_COMMENT, "second thought", 6);
    expect(strandedUnposted(readUnposted(PATH, store), new Set()).map((u) => u.text)).toEqual(["first thought"]);
  });

  test("a reload goes back to the card typed on last that is still there", () => {
    keep("old", "x", 1);
    keep(rewordingKey("newer"), "y", 2);
    keep("newest", "z", 3);
    expect(lastTypedInto(readUnposted(PATH, store), new Set(["old", "newer"]))).toBe("newer");
    expect(lastTypedInto(readUnposted(PATH, store), new Set())).toBeNull();
  });

  test("words whose comment went stay apart when a copy of it takes over its id", () => {
    const one = "{==a==}{>>@Sam: why?<<}";
    const before = `first ${one} then ${one} end`;
    const after = `other ${one} words`;
    const id = scanTokens(before).filter((t) => t.type === "comment")[0].id;
    expect(scanTokens(after).some((t) => t.id === id)).toBe(true);
    keep(id, "because");
    followUnposted(PATH, before, after, store);
    expect(unpostedFor(PATH, id, store)).toBeNull();
    const ids = new Set(scanTokens(after).map((t) => t.id));
    expect(strandedUnposted(readUnposted(PATH, store), ids).map((u) => u.text)).toEqual(["because"]);
  });

  test("opened again, words go back only to a comment that is certainly theirs", () => {
    const text = "1 {--only--} 2 {--copied--} 3 {--copied--} 4 {--was copied--}";
    const ids = scanTokens(text).map((t) => t.id);
    const spot = (id: string) => spotOf(text, scanTokens(text), id);
    keep(ids[0], "a", 1, spot(ids[0]));
    keep(ids[1], "b", 2, spot(ids[1]));
    keep(ids[3], "c", 3, "other words ");
    openUnposted(PATH, text, store);
    expect(unpostedFor(PATH, ids[0], store)?.text).toBe("a");
    expect(strandedUnposted(readUnposted(PATH, store), new Set(ids)).map((u) => u.text)).toEqual(["c", "b"]);
  });

  test("a reply goes with its thread when a comment is written above the thread's first one", () => {
    const before = "x {==a==}{>>@Sam: why?<<}{>>@Ann: hm<<} y";
    const after = before.replace("{>>@Sam", "{>>@Priya: first<<}{>>@Sam");
    const [sam] = scanTokens(before).filter((t) => t.type === "comment");
    const [priya, samNow] = scanTokens(after).filter((t) => t.type === "comment");
    const back = { live: () => followUnposted(PATH, before, after, store), reopened: () => openUnposted(PATH, after, store) };
    for (const go of Object.values(back)) {
      const spot = spotOf(before, scanTokens(before), sam.id);
      keep(sam.id, "because", 1, spot);
      keep(rewordingKey(sam.id), "why not?", 1, spot);
      go();
      expect(unpostedFor(PATH, priya.id, store)?.text).toBe("because");
      expect(unpostedFor(PATH, rewordingKey(samNow.id), store)?.text).toBe("why not?");
      for (const u of readUnposted(PATH, store)) dropUnposted(PATH, u.key, store);
    }
  });

  test("words a full store refused join what another tab kept there meanwhile", () => {
    keep("gone", "posted since", 1);
    const put = store.setItem;
    store.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    dropUnposted(PATH, "gone", store);
    keep("mine", "here", 2);
    store.setItem = put;
    const other = { getItem: (k: string) => store.getItem(k), setItem: (k: string, v: string) => store.setItem(k, v), removeItem: (k: string) => store.removeItem(k), key: (i: number) => store.key(i), get length() { return store.length; } };
    keepUnposted(PATH, { key: "theirs", text: "there", mode: "reply", quote: "", spot: null }, 3, other);
    keep("mine", "here too", 4);
    expect(readUnposted(PATH, other).map((u) => u.text)).toEqual(["here too", "there"]);
  });

  test("words whose comment goes while the store is full are still there after a reload, and move once there is room", () => {
    const before = "x {==a==}{>>@Sam: why?<<} y";
    const [sam] = scanTokens(before).filter((t) => t.type === "comment");
    const spot = spotOf(before, scanTokens(before), sam.id);
    const put = store.setItem;
    const reloaded = () => Object.create(store); // (a page that holds nothing of its own yet)
    const words = (from: typeof store) => strandedUnposted(readUnposted(PATH, from), new Set()).map((u) => u.text);
    keep(sam.id, "because", 1, spot);
    store.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    keep(sam.id, "because it rained", 2, spot);
    followUnposted(PATH, before, "x a y", store);
    expect(words(store)).toEqual(["because it rained"]);
    expect(words(reloaded())).toEqual(["because"]);
    dropUnposted(PATH, "another", store);
    expect(words(reloaded())).toEqual(["because"]);
    store.setItem = put;
    keep("b", "later", 3);
    expect(words(reloaded())).toEqual(["later", "because it rained"]);
  });

  test("a new comment typed while the store takes no more entries leaves the one of before in it", () => {
    keep("new", "typed before the reload", 1);
    const put = store.setItem.bind(store);
    store.setItem = (name: string, value: string) => {
      if (store.getItem(name) === null) throw new DOMException("full", "QuotaExceededError");
      put(name, value);
    };
    openUnposted(PATH, "x", store);
    keep("new", "short", 2);
    const words = (from: typeof store) => readUnposted(PATH, from).map((u) => u.text);
    expect(words(store)).toEqual(["short", "typed before the reload"]);
    expect(words(Object.create(store))).toEqual(["typed before the reload"]);
    store.setItem = put;
    dropUnposted(PATH, "another", store);
    expect(words(Object.create(store))).toEqual(["short", "typed before the reload"]);
  });

  test("words another tab keeps for a comment this one has not heard of yet wait for it", () => {
    const first = "x y";
    const second = "x y z";
    const third = "x {==y==}{>>@Sam: why?<<} z";
    const [sam] = scanTokens(third).filter((t) => t.type === "comment");
    keep(sam.id, "because", 1, spotOf(third, scanTokens(third), sam.id));
    followUnposted(PATH, first, second, store);
    followUnposted(PATH, second, third, store);
    expect(unpostedFor(PATH, sam.id, store)?.text).toBe("because");
  });

  test("words do not come back on another text with the same short id", () => {
    const before = "x {--Aa--} y";
    const after = "x {--B@--} y";
    const [was] = scanTokens(before);
    keep(was.id, "no, keep it", 1, spotOf(before, [was], was.id));
    openUnposted(PATH, after, store);
    expect(readUnposted(PATH, store).map((u) => [u.text, u.key === was.id])).toEqual([["no, keep it", false]]);
  });

  test("a second tab that hears of a change later leaves words alone that are in their new place already", () => {
    const before = "x {==a==}{>>@Sam: why?<<} y";
    const after = before.replace("{>>@Sam", "{>>@Priya: first<<}{>>@Sam");
    const [priya] = scanTokens(after).filter((t) => t.type === "comment");
    keep(priya.id, "typed in the other tab", 1, spotOf(after, scanTokens(after), priya.id));
    followUnposted(PATH, before, after, store);
    expect(unpostedFor(PATH, priya.id, store)?.text).toBe("typed in the other tab");
  });

  test("keeping one box's words touches no other box's entry", () => {
    keep("theirs", "another tab's", 1);
    const touched: string[] = [];
    const { setItem, removeItem } = store;
    store.setItem = (k, v) => (touched.push(k), setItem(k, v));
    store.removeItem = (k) => (touched.push(k), removeItem(k));
    keep("mine", "here", 2);
    dropUnposted(PATH, "mine", store);
    expect(new Set(touched)).toEqual(new Set([unpostedStorageKey(store, PATH, "mine")]));
  });

  test("a suggestion reworded to nothing is kept; one that reads as posted is not", () => {
    keep(rewordingKey("s"), "");
    expect(unpostedFor(PATH, rewordingKey("s"), store)?.text).toBe("");
    keep(rewordingKey("s"), null);
    expect(unpostedFor(PATH, rewordingKey("s"), store)).toBeNull();
  });

  test("two threads that became one: its own reply stays in the box, the other is set aside", () => {
    const before = "{==a==}{>>@Sam: why?<<} and {==b==}{>>@Ann: hm<<}";
    const after = "{==a==}{>>@Sam: why?<<}{>>@Ann: hm<<}";
    const [sam, ann] = scanTokens(before).filter((t) => t.type === "comment");
    keep(sam.id, "to Sam", 1);
    keep(ann.id, "to Ann", 2);
    followUnposted(PATH, before, after, store);
    expect(unpostedFor(PATH, sam.id, store)?.text).toBe("to Sam");
    expect(strandedUnposted(readUnposted(PATH, store), new Set([sam.id, ann.id])).map((u) => u.text)).toEqual(["to Ann"]);
  });
});

test("a reply to a whole group stays with the group, whatever comes or goes around it", () => {
  const a = "{==a==}{>>@claude: SUGGEST[g:names]: b<<}";
  const before = `One ${a} and {==c==}{>>@claude: SUGGEST[g:names]: d<<}.`;
  const key = groupReplyKey("names");
  keepUnposted("/d.md", { key, text: "to all", mode: "reply", quote: "Names", spot: null }, 1, store);
  followUnposted("/d.md", before, `New {>>@Ann: hi<<}. ${before}`, store);
  openUnposted("/d.md", before, store);
  expect(unpostedFor("/d.md", key, store)?.text).toBe("to all");
  expect(strandedUnposted(readUnposted("/d.md", store), new Set([key]))).toEqual([]);
  expect(strandedUnposted(readUnposted("/d.md", store), new Set()).map((u) => u.text)).toEqual(["to all"]);

  // Down to one edit it is a reply to that one, after what was begun there.
  keepUnposted("/d.md", { key: "c1", text: "to this one", mode: "reply", quote: "b", spot: null }, 2, store);
  expect(passGroupReply("/d.md", key, { key: "c1", quote: "b", spot: null }, store)?.text).toBe("to this one\n\nto all");
  expect(readUnposted("/d.md", store).map((u) => u.key)).toEqual(["c1"]);
});

test("a box is recognised by what its comment says, without the marks an agent's comment is written with", () => {
  const words = (text: string) => cardWords(groupCards(scanTokens(text), text)[0]);
  expect(words("{>>@claude: NOTE[g:names]: One name for it.<<}")).toBe("One name for it.");
  expect(words("{==a==}{>>@claude: SUGGEST[g:names]: the garden<<}")).toBe("the garden");
});
