// A reply typed on a phone waits on its own card, also when the sheet goes and comes back.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { act, useState } from "react";

import { groupCards, scanTokens } from "../lib/criticmarkup";
import MobileCommentSheet from "./MobileCommentSheet";

let registeredDom = false;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});

const TEXT = "{==a==}{>>@claude: one<<} and {==b==}{>>@claude: two<<}";
const CARDS = groupCards(scanTokens(TEXT), TEXT);
const noop = () => {};

test("each reply stays with its card through switching and closing, and sending one clears only that one", async () => {
  const { createRoot } = await import("react-dom/client");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const sent: string[] = [];
  let show!: (card: number | null) => void;
  function Page() {
    const [shown, setShown] = useState<number | null>(0);
    const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
    show = setShown;
    if (shown === null) return null;
    return (
      <MobileCommentSheet
        active={CARDS[shown]}
        activeSeen
        unseenCount={0}
        author="Sam"
        richPreview
        nextOpen={null}
        drafts={drafts}
        onDraftsChange={setDrafts}
        onClose={noop}
        onGoTo={noop}
        onReply={(card, text) => sent.push(`${card.comments[0].body}: ${text}`)}
        onReplyAndSeen={noop}
        onResolveThread={noop}
        onEditComment={() => true}
        onEditSuggestion={() => true}
        onSuggestEdit={noop}
        onToggleSeen={noop}
        onApplySuggestion={noop}
        onApplyAndResolveSuggestion={noop}
        onRejectSuggestionEdit={noop}
        applicableSuggestionIds={new Set()}
        onAcceptSuggestion={noop}
        onRejectSuggestion={noop}
      />
    );
  }
  const box = () => host.querySelector("textarea")!;
  const go = (card: number | null) => act(() => show(card));
  const type = (text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });

  act(() => root.render(<Page />));
  type("first");
  go(1);
  expect(box().value).toBe("");
  type("second");
  go(null);
  go(0);
  expect(box().value).toBe("first");

  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Reply")!.click());
  expect(sent).toEqual(["one: first"]);
  expect(box().value).toBe("");
  go(1);
  expect(box().value).toBe("second");
  act(() => root.unmount());
  host.remove();
});
