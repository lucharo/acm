// The header's agent pill (#31): whether an agent is listening, how much is
// waiting on it, and what the person is told after Send.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import AgentPill, {
  AgentSettings,
  agentPillLabels,
  askFeedback,
  notifyCommand,
  progressLabels,
  saveStatusOf,
  sendDecision,
  sendFeedback,
} from "./AgentPill";
import type { AgentProgress, AgentStatus } from "../lib/types";

const status = (listening: number, comments: number, editRequests: number): AgentStatus => ({
  listening,
  toSend: { comments, editRequests },
  progress: null,
  rounds: 0,
  names: [],
});

describe("agentPillLabels", () => {
  test("before the first status read it claims nothing", () => {
    expect(agentPillLabels(null)).toEqual({
      listening: false,
      status: "Agent",
      send: "Nothing to send",
      canSend: false,
      sendTitle: "No agent is listening: start one with acm edit <file.md> --notify",
    });
  });

  test("no listener: Send is off and says how to start one, even with work waiting", () => {
    expect(agentPillLabels(status(0, 2, 1))).toEqual({
      listening: false,
      status: "No agent listening",
      send: "Send 3 to agent",
      canSend: false,
      sendTitle: "No agent is listening: start one with acm edit <file.md> --notify",
    });
  });

  test("an agent listening with work waiting: Send is on", () => {
    expect(agentPillLabels(status(1, 1, 0))).toEqual({
      listening: true,
      status: "Agent listening",
      send: "Send 1 to agent",
      canSend: true,
      sendTitle: "Send the comments waiting on the agent as one message",
    });
  });

  test("one listener, nothing waiting", () => {
    expect(agentPillLabels(status(1, 0, 0))).toEqual({
      listening: true,
      status: "Agent listening",
      send: "Nothing to send",
      canSend: false,
      sendTitle: "Nothing new to send to the agent",
    });
  });

  test("several listeners are counted", () => {
    expect(agentPillLabels(status(2, 1, 0)).status).toBe("2 agents listening");
  });
});

describe("sendFeedback", () => {
  test("names what went to a listening agent", () => {
    expect(sendFeedback({ listening: 1, sent: { comments: 2, editRequests: 1 } })).toEqual({
      message: "Sent 2 comments and 1 edit request to the agent.",
      kind: "info",
    });
  });

  test("says when nobody is listening and that the work will still arrive", () => {
    expect(sendFeedback({ listening: 0, sent: { comments: 1, editRequests: 0 } })).toEqual({
      message: "No agent is listening. 1 comment will reach the next agent that listens to this editor (acm edit --notify or --wait).",
      kind: "error",
    });
  });
});

describe("askFeedback", () => {
  test("with notify-each off (the default), the edit request goes with the next Send", () => {
    expect(askFeedback(status(1, 0, 0), false)).toEqual({
      message: "Added an edit request to the thread. It goes to the agent when you press Send.",
      kind: "info",
    });
    expect(askFeedback(status(0, 0, 0), false)).toEqual({
      message:
        "Added an edit request to the thread. No agent is listening; press Send when you are done and the next one that listens will get it.",
      kind: "error",
    });
  });

  test("with notify-each on, it says the listening agent is notified", () => {
    expect(askFeedback(status(1, 0, 0), true)).toEqual({
      message: "Added an edit request to the thread; the listening agent will be notified once it saves.",
      kind: "info",
    });
    expect(askFeedback(status(0, 0, 0), true)).toEqual({
      message: "Added an edit request to the thread. No agent is listening; the next one that listens to this editor will get it.",
      kind: "error",
    });
  });
});

describe("Send and the pending save (roborev round 2)", () => {
  test("Send goes only once the edits are on disk, and is cancelled when the save fails", () => {
    expect(
      ["saved", "unsaved", "saving", "offline", "conflict", "audit-error", "audit-recovery"].map((s) =>
        sendDecision(saveStatusOf(s, false)),
      ),
    ).toEqual(["send", "wait", "wait", "cancel", "cancel", "send", "send"]);
  });

  test("an audit state with edits still unsaved does not count as saved (roborev round 3)", () => {
    expect(["audit-error", "audit-recovery", "saved"].map((s) => sendDecision(saveStatusOf(s, true)))).toEqual([
      "cancel",
      "cancel",
      "wait",
    ]);
  });
});

describe("AgentPill markup", () => {
  test("shows the status and an enabled Send with the waiting count", () => {
    const html = renderToStaticMarkup(
      <AgentPill
        status={status(1, 2, 1)}
        documentPath="/doc.md"
        notifyEach={false}
        onToggleNotifyEach={() => {}}
        onFeedback={() => {}}
        saveStatus="saved"
        flushSave={() => {}}
        onReady={() => {}}
      />,
    );
    expect(html).toContain("Agent listening");
    expect(html).toMatch(/<button[^>]*>Send 3 to agent<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Send 3 to agent/);
  });

  test("disables Send when nothing is waiting", () => {
    const html = renderToStaticMarkup(
      <AgentPill
        status={status(1, 0, 0)}
        documentPath="/doc.md"
        notifyEach={false}
        onToggleNotifyEach={() => {}}
        onFeedback={() => {}}
        saveStatus="saved"
        flushSave={() => {}}
        onReady={() => {}}
      />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Nothing to send<\/button>/);
  });
});

describe("the agent popover's notify setting", () => {
  const settings = (listening: boolean, notifyEach: boolean, documentPath: string | null = "/notes/essay.md") =>
    renderToStaticMarkup(
      <AgentSettings
        listening={listening}
        documentPath={documentPath}
        notifyEach={notifyEach}
        onToggleNotifyEach={() => {}}
      />,
    );

  test("no listener: leads with the command for this document and greys out the toggle, keeping its value", () => {
    const html = settings(false, true);
    const instruction = html.indexOf("No agent is listening. Ask your agent to run:");
    expect(instruction).toBeGreaterThanOrEqual(0);
    expect(html).toContain("<code");
    expect(html).toContain(">acm edit /notes/essay.md --notify</code>");
    expect(html.indexOf("Notify agent on each comment")).toBeGreaterThan(instruction);
    expect(html).toMatch(/<input type="checkbox" disabled="" checked=""/);
    expect(html).not.toContain("Off: comments and edit requests wait until you press Send.");
  });

  test("an agent listening: the toggle is on offer and the short explanation shows", () => {
    const html = settings(true, false);
    expect(html).not.toContain("No agent is listening");
    expect(html).toMatch(/<input type="checkbox"(?![^>]*disabled)[^>]*\/>/);
    // The popover no longer claims Ask agent to edit always notifies: it waits for Send too.
    expect(html).toContain("Off: comments and edit requests wait until you press Send.");
    expect(html).not.toContain("always notifies");
  });

  test("the command quotes a path the shell would split, and falls back to a placeholder", () => {
    expect(notifyCommand("/My Notes/it's.md")).toBe("acm edit '/My Notes/it'\\''s.md' --notify");
    expect(notifyCommand(null)).toBe("acm edit <file.md> --notify");
    expect(settings(false, false, null)).toContain(">acm edit &lt;file.md&gt; --notify</code>");
  });
});

describe("how far the agent is with what was sent (#119)", () => {
  const since = "2027-01-01T12:00:00.000Z";
  const working: AgentProgress = { state: "working", sent: 13, answered: 5, by: "claude", note: null, since };
  const minutesLater = (n: number) => new Date(Date.parse(since) + n * 60_000);
  const at = new Date(since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const pill = (progress: AgentProgress, unsent: number) =>
    renderToStaticMarkup(
      <AgentPill
        status={{ ...status(1, unsent, 0), progress }}
        documentPath="/doc.md"
        notifyEach={false}
        onToggleNotifyEach={() => {}}
        onFeedback={() => {}}
        saveStatus="saved"
        flushSave={() => {}}
        onReady={() => {}}
      />,
    );

  test("counts the answers, and after ten quiet minutes says since when", () => {
    expect(progressLabels(working, minutesLater(9)).label).toBe("claude is working · 5 of 13");
    expect(progressLabels(working, minutesLater(10)).label).toBe(`claude · 5 of 13 · no news since ${at}`);
  });

  test("an agent that only said it is working has no count", () => {
    expect(progressLabels({ ...working, sent: 0, answered: 0, by: null }, minutesLater(0))).toMatchObject({
      label: "Agent is working",
      short: "Working",
    });
  });

  test("when it is the person's turn it stays so, however long ago", () => {
    expect(progressLabels({ ...working, state: "ready", answered: 13 }, minutesLater(600)).label).toBe(
      "Ready for you · 13 answered",
    );
  });

  test("the progress has the whole pill until something new is written", () => {
    expect(pill({ ...working, state: "ready", answered: 13 }, 0)).not.toContain("to send");
    const html = pill({ ...working, state: "ready", answered: 13 }, 2);
    expect(html).toContain("Ready for you");
    expect(html).toContain("Send 2 to agent");
  });
});
