// A reply being typed in the narrow layout's sheet, drawn in happy-dom: it is still
// there when the document changes under it, when another card is opened and when the
// page is loaded again.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { followCard, followToken } from "../lib/activeCard";
import type { FollowIds } from "../lib/activeCard";
import { groupCards, scanTokens } from "../lib/criticmarkup";
import type { SidebarCard } from "../lib/types";
import { followUnposted, rewordingKey, unpostedFor } from "../lib/unposted";

const PATH = "/docs/allotment.md";
const DOC = "We go {==no-dig==}{>>@Sam: is it?<<} in March. {==Plot 9==}{>>@Priya: which?<<} did it.";

let createRoot: typeof import("react-dom/client").createRoot;
let Sheet: typeof import("./MobileCommentSheet").default;
let Sidebar: typeof import("./CommentSidebar").default;
beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import("react-dom/client"));
  Sheet = (await import("./MobileCommentSheet")).default;
  Sidebar = (await import("./CommentSidebar")).default;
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
const show = (active: SidebarCard | null) =>
  act(() =>
    root.render(
      createElement(Sheet, {
        documentPath: PATH,
        active,
        activeSeen: false,
        unseenCount: 2,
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
      }),
    ),
  );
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

test("a reply being typed stays when a comment is written above its thread's first one", () => {
  const [sam] = cardsOf(DOC);
  show(sam);
  type("half a reply");
  const after = DOC.replace("{>>@Sam", "{>>@Ann: first<<}{>>@Sam");
  expect(cardsOf(after)[0].id).not.toBe(sam.id);
  show(cardsOf(after)[0]); // (the sheet draws before the kept words have followed)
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

test("the margin's open reply stays with its comment when a copy of it is written above", () => {
  const one = "{==Plot 9==}{>>@Sam: which?<<}";
  const before = `We asked ${one} twice.`;
  const after = `Then ${one} came.\n\n${before}`;
  const followOpenBoxes: { current: ((follow: FollowIds) => void) | null } = { current: null };
  const draw = (doc: string) =>
    root.render(
      createElement(Sidebar, {
        ...sidebarProps,
        documentPath: PATH,
        cards: cardsOf(doc),
        followOpenBoxes,
      } as unknown as Parameters<typeof Sidebar>[0]),
    );
  act(() => draw(before));
  press("Reply");
  const write = (text: string) =>
    act(() => {
      const area = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  write("half a reply");
  act(() => {
    followUnposted(PATH, before, after);
    followOpenBoxes.current!({
      card: (id) => id && followCard(before, after, id),
      comment: (id) => id && followToken(before, after, id),
    });
    draw(after);
  });
  write("half a reply, and more");
  const [copy, original] = cardsOf(after);
  expect(unpostedFor(PATH, original.id)?.text).toBe("half a reply, and more");
  expect(unpostedFor(PATH, copy.id)).toBeNull();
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
