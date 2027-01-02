// Mod-Alt-Enter presses Send from anywhere on the page (#100): what is typed in an
// open box goes first, and the agent is woken only once that has saved.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import type { Root } from "react-dom/client";

import AgentPill, { type SaveStatus } from "./AgentPill";
import { useOpenDraft } from "../lib/openDrafts";

let registeredDom = false;
let createRoot: typeof import("react-dom/client").createRoot;
let root: Root;
let host: HTMLElement;
let log: string[];
let setSave: (status: SaveStatus) => void;
let sent: { comments: number; editRequests: number };
const realFetch = globalThis.fetch;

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
  log = [];
  sent = { comments: 1, editRequests: 0 };
  globalThis.fetch = (async (url: string) => {
    log.push(`POST ${url}`);
    return { ok: true, json: async () => ({ listening: 1, sent }) };
  }) as unknown as typeof fetch;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.fetch = realFetch;
});

/** The pill beside one open comment box; posting makes the document unsaved. */
function Page({ listening, draft: typed, postable }: { listening: number; draft: string; postable: boolean }) {
  const [save, setSaveStatus] = useState<SaveStatus>("saved");
  const [draft, setDraft] = useState(typed);
  setSave = setSaveStatus;
  useOpenDraft(() => {
    if (!draft) return true;
    if (!postable) return false;
    log.push(`posted ${draft}`);
    setDraft("");
    setSaveStatus("pending");
    return true;
  });
  return (
    <>
      <textarea onKeyDown={(e) => log.push(`box ${e.key}`)} defaultValue={draft} />
      <AgentPill
        status={{ listening, names: [], progress: null, rounds: 0, toSend: { comments: 0, editRequests: 0 } }}
        documentPath="/doc.md"
        notifyEach={false}
        onToggleNotifyEach={() => {}}
        onFeedback={(message) => log.push(message)}
        saveStatus={save}
        flushSave={() => {}}
        onReady={() => {}}
      />
    </>
  );
}
const open = (page: Partial<Parameters<typeof Page>[0]> = {}) =>
  act(() => root.render(<Page listening={1} draft="" postable {...page} />));
const press = (init: KeyboardEventInit = {}) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", {
      key: "Enter", ctrlKey: true, altKey: true, bubbles: true, cancelable: true, ...init,
    });
    host.querySelector("textarea")!.dispatchEvent(event);
  });

describe("the Send shortcut", () => {
  test("posts the open box first, then sends once that has saved; the box never sees the key", async () => {
    open({ draft: "last word" });
    await press();
    expect(log).toEqual(["posted last word"]);

    await act(async () => setSave("saved"));
    expect(log).toEqual(["posted last word", "POST /api/agent/wake", "Sent 1 comment to the agent."]);
  });

  test("a held key sends once", async () => {
    open();
    await press();
    await press({ repeat: true });
    await press({ repeat: true });
    expect(log.filter((line) => line.startsWith("POST"))).toHaveLength(1);
  });

  test("with no agent listening it says so and leaves the text in the box", async () => {
    open({ listening: 0, draft: "last word" });
    await press();
    expect(log).toEqual(["No agent is listening: start one with acm edit <file.md> --notify"]);
  });

  test("text that cannot be posted stops the send", async () => {
    open({ draft: "last word", postable: false });
    await press();
    expect(log).toEqual(["Not sent: the text in the open box could not be posted."]);
  });

  test("with nothing waiting it says so and does not claim to have sent", async () => {
    sent = { comments: 0, editRequests: 0 };
    open();
    await press();
    expect(log.at(-1)).toBe("Nothing new to send to the agent");
    expect(host.textContent).toContain("Nothing to send");
  });

  test("the neighbouring chords stay the box's", async () => {
    open();
    await press({ altKey: false });
    await press({ shiftKey: true });
    await press({ ctrlKey: false });
    expect(log).toEqual(["box Enter", "box Enter", "box Enter"]);
  });
});
