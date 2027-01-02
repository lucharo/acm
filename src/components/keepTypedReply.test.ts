// A reply being typed in the narrow layout's sheet, drawn in happy-dom: it is still
// there when the document changes under it, when another card is opened and when the
// page is loaded again.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act, createElement, useLayoutEffect, useRef, useState } from "react";
import type { Root } from "react-dom/client";
import { followIds } from "../lib/activeCard";
import type { FollowIds } from "../lib/activeCard";
import { groupCards, scanTokens } from "../lib/criticmarkup";
import type { SidebarCard } from "../lib/types";
import { followUnposted, keepUnposted, readUnposted, rewordingKey, strandedUnposted, unpostedFor } from "../lib/unposted";

const PATH = "/docs/allotment.md";
const DOC = "We go {==no-dig==}{>>@Sam: is it?<<} in March. {==Plot 9==}{>>@Priya: which?<<} did it.";

let createRoot: typeof import("react-dom/client").createRoot;
let Sheet: typeof import("./MobileCommentSheet").default;
let Sidebar: typeof import("./CommentSidebar").default;
let postOpenDrafts: typeof import("../lib/openDrafts").postOpenDrafts;
beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import("react-dom/client"));
  Sheet = (await import("./MobileCommentSheet")).default;
  Sidebar = (await import("./CommentSidebar")).default;
  ({ postOpenDrafts } = await import("../lib/openDrafts"));
});
afterAll(() => GlobalRegistrator.unregister());

let root: Root;
let host: HTMLElement;
const replies: string[] = [];
const cardsOf = (doc: string): SidebarCard[] => groupCards(scanTokens(doc), doc);

function load() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}
beforeEach(() => {
  localStorage.clear();
  replies.length = 0;
  load();
});
afterEach(() => act(() => root.unmount()));

const nothing = () => undefined;
const sheet = (active: SidebarCard | null, more: Partial<Parameters<typeof Sheet>[0]> = {}) =>
      createElement(Sheet, {
        documentPath: PATH,
        active,
        groups: [],
        onGroupEdit: nothing,
        onGroupResolveNotes: nothing,
        onReplyToGroup: nothing,
        groupMember: () => null,
        isThere: () => true,
        activeSeen: false,
        unseenCount: 2,
        resolvedCount: 0,
        onShowResolved: nothing,
        onPutAwayDeletion: nothing,
        author: "You",
        richPreview: true,
        nextOpen: null,
        onClose: nothing,
        onGoTo: nothing,
        onReply: (_card, text) => void replies.push(text),
        // (as App does: posting here opens the next card at once)
        onReplyAndSeen: (_card, text) => {
          replies.push(text);
          show(cardsOf(DOC)[1]);
        },
        onResolveThread: nothing,
        onEditComment: () => true,
        onEditSuggestion: () => true,
        onSuggestEdit: nothing,
        onToggleSeen: nothing,
        onApplySuggestion: nothing,
        onApplyAndResolveSuggestion: nothing,
        onRejectSuggestionEdit: nothing,
        applicableSuggestionIds: new Set<string>(),
        onAcceptSuggestion: nothing,
        onRejectSuggestion: nothing,
        ...more,
      });
const show = (active: SidebarCard | null, more: Parameters<typeof sheet>[1] = {}) => act(() => root.render(sheet(active, more)));
const sidebarProps = {
  view: null,
  richPreview: false,
  activeId: null,
  seenIds: new Set<string>(),
  showSeen: false,
  unseenCount: 1,
  repositionKey: 0,
  replyTarget: null,
  applicableSuggestionIds: new Set<string>(),
  groupOf: new Map(),
  groupNotesOf: new Map(),
  groupMembersOf: new Map(),
  onFocusThread: nothing,
  composerOpen: false,
  composerDraft: "",
  composerAnchored: false,
};
const box = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply"]')!;
const type = (text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (label: string) =>
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());

test("a reply being typed stays while the document changes and while another card is open", () => {
  const [sam, priya] = cardsOf(DOC);
  show(sam);
  type("half a reply");
  show(cardsOf(DOC.replace("in March", "in April"))[0]);
  expect(box().value).toBe("half a reply");

  show(priya);
  expect(box().value).toBe("");
  show(sam);
  expect(box().value).toBe("half a reply");
});

test("a reply being typed is there again after the page is loaded again", () => {
  const [sam] = cardsOf(DOC);
  show(sam);
  type("half a reply");
  act(() => root.unmount());
  load();
  show(sam);
  expect(box().value).toBe("half a reply");
});

test("a posted reply leaves nothing behind", () => {
  const [sam] = cardsOf(DOC);
  show(sam);
  type("a whole reply");
  press("Reply");
  expect(replies).toEqual(["a whole reply"]);
  act(() => root.unmount());
  load();
  show(sam);
  expect(box().value).toBe("");
});

test("a reply posted and marked seen from the keyboard, which opens the next card, leaves nothing behind", () => {
  const [sam] = cardsOf(DOC);
  show(sam);
  type("a whole reply");
  act(() => {
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  });
  expect(replies).toEqual(["a whole reply"]);
  show(sam);
  expect(box().value).toBe("");
});

test("a reply turned into a suggested edit comes back as one", () => {
  const [sam, priya] = cardsOf(DOC);
  show(sam);
  type("dig less");
  press("Suggest edit");
  show(priya);
  show(sam);
  expect(host.textContent).toContain("Cancel suggestion");
});

// The document changing under an open box, in App's order: the cards are drawn, what is
// kept moves, and then the boxes do.
function UnderApp({ surface, doc }: { surface: "sheet" | "margin"; doc: string }) {
  const boxes = useRef<((follow: FollowIds) => void) | null>(null);
  const before = useRef(doc);
  const [openId, setOpenId] = useState<string | null>(() => cardsOf(doc).at(-1)!.id);
  useLayoutEffect(() => {
    const was = before.current;
    before.current = doc;
    if (was === doc) return;
    followUnposted(PATH, was, doc);
    boxes.current?.(followIds(was, doc));
    setOpenId(followIds(was, doc).comment);
  }, [doc]);
  const open = cardsOf(doc).find((c) => c.id === openId || c.comments.some((t) => t.id === openId)) ?? null;
  return surface === "sheet"
    ? sheet(open, { followOpenBoxes: boxes })
    : createElement(Sidebar, { ...sidebarProps, documentPath: PATH, cards: cardsOf(doc), followOpenBoxes: boxes } as unknown as Parameters<typeof Sidebar>[0]);
}
const write = (text: string) =>
  act(() => {
    const area = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
const SAM = "{==Plot 9==}{>>@Sam: which?<<}";
const ANN = "{==plot 14==}{>>@Ann: why?<<}";

describe.each(["sheet", "margin"] as const)("the %s's open reply, when the document changes under it", (surface) => {
  const draw = (doc: string) => act(() => root.render(createElement(UnderApp, { surface, doc })));
  const openLast = () => surface === "margin" && act(() => [...host.querySelectorAll("button")].filter((b) => b.textContent === "Reply").at(-1)!.click());

  test("closes when a copy of its comment is written, and its words are set aside: either could be the one", () => {
    const before = `We asked ${SAM} twice.`;
    const after = `Then ${SAM} came.\n\n${before}`;
    draw(before);
    openLast();
    write("half a reply");
    draw(after);
    expect(cardsOf(after).map((c) => unpostedFor(PATH, c.id))).toEqual([null, null]);
    expect(strandedUnposted(readUnposted(PATH), new Set(cardsOf(after).map((c) => c.id))).map((u) => u.text)).toEqual(["half a reply"]);
  });

  test("stays when a comment is written above its thread's first one", () => {
    const before = `We asked ${SAM} twice.`;
    const after = before.replace("{>>@Sam", "{>>@Ann: first<<}{>>@Sam");
    draw(before);
    openLast();
    write("half a reply");
    draw(after);
    expect(host.querySelector("textarea")!.value).toBe("half a reply");
    expect(unpostedFor(PATH, cardsOf(after)[0].id)?.text).toBe("half a reply");
  });

  test("is not mixed with one to a comment whose copy now stands above it", () => {
    const before = `${ANN}\n\n${SAM} twice.`;
    const after = `${ANN}\n\n{==Plot 9==}{>>@Ann: why?<<}{>>@Sam: which?<<} twice.`;
    keepUnposted(PATH, { key: cardsOf(before)[0].id, text: "to Ann", mode: "reply", quote: "", spot: null });
    draw(before);
    openLast();
    write("to Sam");
    draw(after);
    const [ann, sam] = cardsOf(after);
    expect(unpostedFor(PATH, sam.id)?.text).toBe("to Sam");
    expect(strandedUnposted(readUnposted(PATH), new Set([ann.id, sam.id])).map((u) => u.text)).toEqual(["to Ann"]);
    expect(host.querySelector("textarea")!.value).toBe("to Sam");
  });

  test("leaves the other reply alone when two threads become one", () => {
    const before = `${SAM} and ${ANN}`;
    const after = "{==Plot 9==}{>>@Sam: which?<<}{>>@Ann: why?<<}";
    const [sam, ann] = cardsOf(before);
    keepUnposted(PATH, { key: sam.id, text: "to Sam", mode: "reply", quote: "", spot: null });
    draw(before);
    openLast();
    write("to Ann");
    draw(after);
    expect(unpostedFor(PATH, sam.id)?.text).toBe("to Sam");
    expect(host.querySelector("textarea")!.value).toBe("to Sam");
    expect(strandedUnposted(readUnposted(PATH), new Set([sam.id, ann.id])).map((u) => u.text)).toEqual(["to Ann"]);
  });
});

test("Suggest edit pressed on a card with a kept reply keeps the words as a suggestion, from another card's box too", () => {
  const doc = `{==a==}{>>@Ann: one<<} and {==b==}{>>@Sam: two<<}`;
  const [ann] = cardsOf(doc);
  const press = (label: string, at: number) => act(() => [...host.querySelectorAll("button")].filter((b) => b.textContent === label)[at].click());
  act(() => root.render(createElement(UnderApp, { surface: "margin", doc })));
  press("Reply", 0);
  write("new words");
  press("Reply", 0); // (the other card's: this one's has given way to its box)
  press("Suggest edit", 0);
  expect(unpostedFor(PATH, ann.id)).toMatchObject({ text: "new words", mode: "suggestion" });
});

test("Suggest edit picked in the sheet, with nothing typed yet, stays picked when something is written elsewhere, and not for another card", () => {
  const label = () => host.querySelector("textarea")!.getAttribute("aria-label");
  const draw = (doc: string) => act(() => root.render(createElement(UnderApp, { surface: "sheet", doc })));
  draw(DOC);
  const plain = label();
  press("Suggest edit");
  const picked = label();
  expect(picked).not.toBe(plain);
  draw(`${DOC} {==Later==}{>>@claude: new<<}.`);
  expect(label()).toBe(picked);
  show(cardsOf(DOC)[0]);
  press("Suggest edit");
  show(cardsOf(DOC)[1]);
  expect(label()).toBe(plain);
});

test("a comment being reworded in the sheet keeps its words when its editor is opened again", () => {
  const [sam] = cardsOf(DOC);
  const editor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment"]')!;
  show(sam);
  press("Edit comment");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), "is it, really?");
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
  press("Edit comment");
  expect(editor().value).toBe("is it, really?");
  expect(unpostedFor(PATH, rewordingKey(sam.comments[0].id))?.text).toBe("is it, really?");
});

test("Send posts a rewording that came back after a reload, and leaves an untouched comment alone", () => {
  const [sam, priya] = cardsOf(DOC);
  keepUnposted(PATH, { key: rewordingKey(sam.comments[0].id), text: "is it, really?", mode: "reply", quote: "", spot: null });
  const edits: string[] = [];
  const onEditComment = (_comment: unknown, text: string) => edits.push(text) > 0;
  show(sam, { onEditComment });
  act(() => void postOpenDrafts());
  expect(edits).toEqual(["is it, really?"]);
  show(priya, { onEditComment });
  press("Edit comment");
  act(() => void postOpenDrafts());
  expect(edits).toHaveLength(1);
});

test("after a reload the rewording typed last is the one open, beside the text and in the sheet", () => {
  const doc = "{==a==}{>>@Sam: one<<}{>>@Ann: two<<} end";
  const [sam, ann] = cardsOf(doc)[0].comments;
  keepUnposted(PATH, { key: rewordingKey(sam.id), text: "one, reworded", mode: "reply", quote: "", spot: null }, 1);
  keepUnposted(PATH, { key: rewordingKey(ann.id), text: "two, reworded", mode: "reply", quote: "", spot: null }, 2);
  for (const surface of ["sheet", "margin"] as const) {
    act(() => root.render(createElement(UnderApp, { surface, doc, key: surface })));
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment"]')!.value).toBe("two, reworded");
  }
});

test("of two comments being reworded in a thread, the one whose editor is open stays open when the document changes", () => {
  const doc = "{==a==}{>>@Sam: one<<}{>>@Ann: two<<} end";
  const [sam, ann] = cardsOf(doc)[0].comments;
  for (const [id, text] of [[sam.id, "one, reworded"], [ann.id, "two, reworded"]])
    keepUnposted(PATH, { key: rewordingKey(id), text, mode: "reply", quote: "", spot: null });
  const draw = (text: string) => act(() => root.render(createElement(UnderApp, { surface: "sheet", doc: text })));
  const editor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment"]')!;
  draw(doc);
  press("Edit comment"); // (the sheet opened on the first one's: that closes, and the second one's opens)
  act(() => [...host.querySelectorAll("button")].filter((b) => b.textContent === "Edit comment").at(-1)!.click());
  expect(editor().value).toBe("two, reworded");
  draw(`{++New.++} ${doc}`);
  expect(editor().value).toBe("two, reworded");
  draw(`{++New.++} ${doc.replace("{>>@Sam", "{>>@Kim: zero<<}{>>@Sam")}`); // (the thread takes the new first one's id)
  expect(editor().value).toBe("two, reworded");
  draw(`{++New.++} ${doc.replace("{>>@Sam", "{>>@Kim: zero<<}{>>@Sam").replace("{>>@Ann: two<<}", "")}`);
  expect(editor()).toBeNull(); // (never Sam's in its place)
});
