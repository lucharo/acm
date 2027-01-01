// The box of a guided review (#96): which buttons an item gets and what its keys do. Where it
// stands in the page is the editor's part, and is not tested here.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { applicableSuggestionIds, groupCards, scanTokens } from "../lib/criticmarkup";
import { guideStep, guideStops } from "../lib/guide";
import { keepUnposted, readUnposted } from "../lib/unposted";
import { ItemCard, stopKind } from "./GuidedReview";

const DOC =
  "The {==mill==}{>>@claude: Which one?<<} closed {==in May==}{>>@claude: SUGGEST: in June<<}{>>@claude: The sign says June.<<}.\n\n" +
  "A {==garden==}{>>@claude: SUGGEST[g:x]: yard<<}{>>@claude: NOTE[g:x]: One name.<<} and a {==plot==}{>>@claude: SUGGEST[g:x]: <<}.\n";

let registeredDom = false;
let createRoot: typeof import("react-dom/client").createRoot;
let root: Root;
let host: HTMLElement;
let calls: unknown[];
let begin: boolean; // no reply is begun in the item's own card
let page: HTMLElement; // where the document is written

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.document === "undefined") {
    GlobalRegistrator.register();
    registeredDom = true;
  }
  ({ createRoot } = await import("react-dom/client"));
});
afterAll(() => {
  if (registeredDom) GlobalRegistrator.unregister();
});
beforeEach(() => {
  localStorage.clear();
  begin = true;
  calls = [];
  host = document.body.appendChild(document.createElement("div"));
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  page.remove();
});

const call = (name: string) => (value?: unknown) => void calls.push(value === undefined ? name : [name, value]);

function show(at: number, settled = false, loose = false) {
  const cards = groupCards(scanTokens(DOC), DOC);
  const first = scanTokens(DOC).find((t) => t.type === "comment" && t.body.startsWith("SUGGEST[g:x]"))!;
  const steps = ["Which one", "in June", `#${first.id}`].map((phrase) => guideStep(DOC, phrase, `About ${phrase}`, "Sam"));
  const stops = guideStops({ author: "claude", id: "", steps }, DOC, cards, "Sam").map((stop) => (settled ? { ...stop, ids: [], cards: [], state: "settled" as const } : stop));
  act(() =>
    root.render(
      <ItemCard
        documentPath="/docs/draft.md" stops={stops} at={at} kind={stopKind(stops[at], loose ? new Set() : applicableSuggestionIds(DOC))}
        onGo={call("go")} onLeave={call("leave")} onSkip={call("skip")} onApply={call("apply")}
        onReject={call("reject")} onDone={call("done")} onReply={call("reply")} onBegin={() => begin} onWriting={(now) => now && calls.push("writing")} page={page}
      />,
    ),
  );
}
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent).filter(Boolean);
const key = (el: Element, name: string) =>
  act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));

describe("the box of a guided review", () => {
  test.each([
    [0, ["Done", "Reply", "Skip"], "Which one?"],
    [1, ["Apply", "Reject", "Reply", "Skip"], "The sign says June."],
    [2, ["Apply all 2", "Reject all", "Reply", "Skip"], "One name.yardA cut"],
  ])("item %d offers what it can be answered with, and says what was said", (at, offered, said) => {
    show(at);
    expect(buttons()).toEqual(offered);
    expect(host.textContent).toContain(said);
  });

  test("a suggestion that can't be applied shows its wording", () => {
    show(1, false, true);
    expect(host.textContent).toContain("Suggested: in June");
    expect(buttons()).toEqual(["Done", "Reply", "Skip"]);
  });

  test("a group with an edit that can't be applied is settled with Done, and shows its wording", () => {
    show(2, false, true);
    expect(buttons()).toEqual(["Done", "Reply", "Skip"]);
    expect(host.textContent).toContain("These can't be applied together");
    expect(host.textContent).toContain("yardA cut");
  });

  test("the arrows go back and on, Escape leaves, and a reply box keeps its keys", () => {
    show(1);
    const item = host.querySelector("[data-guided-item]")!;
    for (const name of ["ArrowLeft", "ArrowRight", "Escape"]) key(item, name);
    expect(calls).toEqual([["go", 0], ["go", 2], "leave"]);
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Reply")!.click());
    const box = host.querySelector("textarea")!;
    key(box, "ArrowRight");
    key(box, "Escape");
    expect(calls).toHaveLength(3);
    expect(host.querySelector("textarea")).toBeNull();
  });

  test("a reply being written is not left behind by a key without asking", () => {
    show(1);
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Reply")!.click());
    const box = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Not yet");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const asked = window.confirm;
    window.confirm = () => false;
    for (const name of ["ArrowRight", "Escape"]) key(host.querySelector("button")!, name);
    window.confirm = asked;
    expect(calls).toEqual(["writing"]);
    show(1, true); // the agent settled it meanwhile
    expect(host.querySelector("textarea")!.value).toBe("Not yet");
    expect(host.textContent).toContain("settled while you were writing");
    expect(buttons()).toEqual(["Cancel"]);
    expect(readUnposted("/docs/draft.md").map((u) => u.text)).toEqual(["Not yet"]);
    keepUnposted("/docs/draft.md", { key: "another", text: "Not yet", mode: "reply", quote: "", spot: null });
    window.confirm = () => true;
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click());
    window.confirm = asked;
    expect(readUnposted("/docs/draft.md").map((u) => u.key)).toEqual(["another"]);
  });

  test("with a reply begun in the item's own card, Reply opens no second box, until that one is done", () => {
    const card = document.body.appendChild(document.createElement("div"));
    card.dataset.reviewCard = groupCards(scanTokens(DOC), DOC)[0].id;
    card.append(Object.assign(document.createElement("textarea"), { value: "Half" }));
    begin = false;
    show(0);
    const reply = () => act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Reply")!.click());
    reply();
    expect(host.querySelector("textarea")).toBeNull();
    card.remove();
    begin = true;
    show(0);
    reply();
    act(() => {
      const box = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Whole");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readUnposted("/docs/draft.md").map((u) => u.text)).toEqual(["Whole"]);
  });

  test("a suggested edit begun in the item's card is not taken for a reply", () => {
    const id = groupCards(scanTokens(DOC), DOC)[0].id;
    keepUnposted("/docs/draft.md", { key: id, text: "the mill", mode: "suggestion", quote: "", spot: null });
    show(0);
    expect(host.querySelector("textarea")).toBeNull();
    expect(readUnposted("/docs/draft.md")[0].mode).toBe("suggestion");
  });

  test.each([0, 2])("a reply begun on item %d is there again after a reload, and gone once posted", (at) => {
    show(at);
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Reply")!.click());
    act(() => {
      const box = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Half a");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => root.unmount());
    root = createRoot(host);
    show(at);
    expect(host.querySelector("textarea")!.value).toBe("Half a");
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Reply")!.click());
    expect(calls.at(-1)).toEqual(["reply", "Half a"]);
    expect(readUnposted("/docs/draft.md")).toEqual([]);
  });

  test("Escape leaves from the text too, unless it was used there", () => {
    show(1);
    const use = (e: Event) => e.preventDefault();
    page.addEventListener("keydown", use);
    key(page, "Escape");
    page.removeEventListener("keydown", use);
    key(document.body, "Escape");
    expect(calls).toEqual([]);
    key(page, "Escape");
    expect(calls).toEqual(["leave"]);
  });
});
