import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import { groupCards, scanTokens } from "../lib/criticmarkup";
import { groupTalk } from "../lib/commentGroups";
import MobileCommentSheet from "./MobileCommentSheet";

// The phone's sheet for a comment that belongs to two groups (#97).

let registeredDom = false;
let root: Root;
let host: HTMLElement;
let done: unknown[][];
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
  const { createRoot } = await import("react-dom/client");
  done = [];
  const say = (what: string) => (...args: unknown[]) => void done.push([what, ...args]);
  const noop = () => {};
  const active = groupCards(scanTokens(text), text)[0];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() =>
    root.render(
      <MobileCommentSheet
        active={active}
        groups={["names", "dates"].map((id) => ({ info: { id, edits: 2, notes: 0 }, talk: groupTalk([active], id) }))}
        onGroupEdit={say("edit")}
        onGroupResolveNotes={noop}
        onReplyToGroup={say("reply to group")}
        activeSeen={false}
        unseenCount={1}
        author="Sam"
        richPreview
        nextOpen={null}
        onClose={noop}
        onGoTo={noop}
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

test("a reply goes to the group it was opened from", () => {
  const reply = [...group("Dates").querySelectorAll("button")].find((button) => button.textContent!.startsWith("Reply"))!;
  act(() => reply.click());
  const box = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Yes to both");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  press(host, "Reply");
  expect(done).toEqual([["reply to group", "dates", "Yes to both", false]]);
});
