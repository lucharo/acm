import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import { groupCards, scanTokens } from "../lib/criticmarkup";
import { groupIdsOf, groupTalk } from "../lib/commentGroups";
import { readUnposted } from "../lib/unposted";
import MobileCommentSheet from "./MobileCommentSheet";

// The phone's sheet for a comment that belongs to two groups (#97).

let registeredDom = false;
let root: Root;
let host: HTMLElement;
let done: unknown[][];
/** The sheet over `content`, on its card number `at`, in the groups `ids`. */
let show: (content: string, at: number | null, ids: string[]) => void;
const text = "One {==a==}{>>@claude: SUGGEST[g:names]: b<<}{>>@claude: SUGGEST[g:dates]: c<<}{>>@claude: NOTE[g:dates]: both calendars<<}.";

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});
beforeEach(async () => {
  localStorage.clear();
  const { createRoot } = await import("react-dom/client");
  done = [];
  const say = (what: string) => (...args: unknown[]) => void done.push([what, ...args]);
  const noop = () => {};
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  show = (content, at, ids) => {
    const cards = groupCards(scanTokens(content), content);
    const active = at === null ? null : cards[at];
    act(() =>
      root.render(
      <MobileCommentSheet
        active={active}
        documentPath="/docs/draft.md"
        groups={active ? ids.map((id) => ({ info: { id, edits: 2, notes: 0 }, talk: groupTalk([active], id) })) : []}
        onGroupEdit={say("edit")}
        onGroupResolveNotes={noop}
        onReplyToGroup={say("reply to group")}
        groupMember={(id) => cards.find((c) => groupIdsOf(c.comments).includes(id)) ?? null}
        isThere={(id) => cards.some((c) => c.id === id)}
        activeSeen={false}
        unseenCount={1}
        resolvedCount={0}
        onShowResolved={noop}
        onPutAwayDeletion={noop}
        author="Sam"
        richPreview
        nextOpen={null}
        onClose={noop}
        onGoTo={(card) => say("go to")(card.id)}
        onReply={say("reply")}
        onReplyAndSeen={noop}
        onResolveThread={noop}
        onEditComment={() => true}
        onEditSuggestion={() => true}
        onSuggestEdit={noop}
        onToggleSeen={noop}
        onApplySuggestion={noop}
        onApplyAndResolveSuggestion={noop}
        onRejectSuggestionEdit={noop}
        applicableSuggestionIds={new Set<string>()}
        onAcceptSuggestion={noop}
        onRejectSuggestion={noop}
      />,
      ),
    );
  };
  show(text, 0, ["names", "dates"]);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const group = (name: string) => host.querySelector<HTMLElement>(`section[aria-label='The whole group ${name}']`)!;
const press = (inside: HTMLElement, label: string) =>
  act(() => [...inside.querySelectorAll("button")].find((button) => button.textContent === label)!.click());

test("shows each group with what is said about it, and its buttons decide that one", () => {
  expect(group("Names").textContent).not.toContain("both calendars");
  expect(group("Dates").textContent).toContain("both calendars");
  press(group("Names"), "Apply all 2");
  press(group("Dates"), "Reject all");
  expect(done).toEqual([["edit", "names", "accept"], ["edit", "dates", "reject"]]);
});

function writeToDates() {
  const reply = [...group("Dates").querySelectorAll("button")].find((button) => button.textContent!.startsWith("Reply"))!;
  act(() => reply.click());
  const box = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Yes to both");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("a reply to a group outlives the edit it was begun from", () => {
  const more = `${text} Then {==d==}{>>@claude: SUGGEST[g:dates]: e<<} and {==f==}{>>@claude: SUGGEST[g:dates]: g<<}.`;
  show(more, 0, ["names", "dates"]);
  writeToDates();
  const left = more.slice(more.indexOf("Then"));
  show(left, null, []); // deciding an edit closes its card
  const member = groupCards(scanTokens(left), left)[0].id;
  expect(done).toEqual([["go to", member]]);
  show(left, 0, ["dates"]);
  press(host, "Reply");
  expect(done.slice(1)).toEqual([["reply to group", "dates", "Yes to both", false]]);
});

test("also when resolving that edit opens a card of something else", () => {
  const more = `${text} Then {==d==}{>>@claude: SUGGEST[g:dates]: e<<} and {==f==}{>>@claude: SUGGEST[g:dates]: g<<}.`;
  show(more, 0, ["names", "dates"]);
  writeToDates();
  const left = `One {==a==}{>>@claude: plain<<}. ${more.slice(more.indexOf("Then"))}`;
  show(left, 0, []);
  const member = groupCards(scanTokens(left), left)[1].id;
  expect(done).toEqual([["go to", member]]);
  show(left, 1, ["dates"]);
  expect(host.querySelector("textarea")!.value).toBe("Yes to both");
});

test("down to one edit, it is a reply to that one; and another card does not get it", () => {
  writeToDates();
  const one = "One {==d==}{>>@claude: SUGGEST[g:dates]: e<<}.";
  show(one, null, []);
  show(one, 0, []);
  press(host, "Reply");
  expect(done.at(-1)!.slice(0, 1)).toEqual(["reply"]);
  expect(done.at(-1)![2]).toBe("Yes to both");

  show(text, 0, ["names", "dates"]);
  writeToDates();
  const other = `${text}\n\nFar {==away==}{>>@claude: plain<<}.`;
  show(other, 1, []);
  expect(host.querySelector("textarea")!.value).toBe("");
});

test("a reply goes to the group it was opened from", () => {
  writeToDates();
  press(host, "Reply");
  expect(done).toEqual([["reply to group", "dates", "Yes to both", false]]);
});

test("marking that edit seen, which goes on to another card, keeps it; so does going on yourself, for when you are back", () => {
  const more = `${text} Then {==x==}{>>@claude: plain<<} and {==d==}{>>@claude: SUGGEST[g:dates]: e<<}.`;
  show(more, 0, ["names", "dates"]);
  writeToDates();
  press(host, "Mark done");
  show(more, 1, []);
  expect(done).toEqual([["go to", groupCards(scanTokens(more), more)[0].id]]);
  show(more, 0, ["names", "dates"]);
  expect(host.querySelector("textarea")!.value).toBe("Yes to both");
  show(more, 1, []);
  expect(host.querySelector("textarea")!.value).toBe("");
  show(more, 0, ["names", "dates"]);
  expect(host.querySelector("textarea")!.value).toBe("Yes to both");
  press(host, "Reply");
  expect(done.at(-1)).toEqual(["reply to group", "dates", "Yes to both", false]);
  expect(readUnposted("/docs/draft.md")).toEqual([]);
});

test("a reply to a group turned into a suggested edit is one from then on", () => {
  const more = `${text} Then {==x==}{>>@claude: plain<<}.`;
  show(more, 0, ["names", "dates"]);
  writeToDates();
  press(host, "Suggest edit");
  show(more, 1, []);
  show(more, 0, ["names", "dates"]);
  expect(host.querySelector("textarea")!.getAttribute("aria-label")).toBe("Suggested replacement");
  expect(host.querySelector("textarea")!.value).toBe("Yes to both");
  press(host, "Create suggestion");
  expect(readUnposted("/docs/draft.md")).toEqual([]);
});
