// The editor as the agent's listener (#31): wake lines for new comments and the
// end-of-review button, the event stream `acm edit --notify` attaches to, the
// `--wait` read that returns at once when work is already pending, and the
// listening count the page shows.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type AcmServer } from "../../server";
import { writeGuide } from "./guide";
import { readRounds, type RoundEntry } from "./reviewRounds";

/** The header the acm CLI sends; a stream without it is refused. */
const AGENT = { "X-ACM-Agent": "1" };
const DOC = "# Title\n\nThe conference hall was beaming full of people. It was loud.\n";
const live: AcmServer[] = [];
let previousConfigHome: string | undefined;
let configHome: string;

beforeAll(() => {
  previousConfigHome = process.env.XDG_CONFIG_HOME;
});
beforeEach(() => {
  configHome = mkdtempSync(join(tmpdir(), "acm-wake-xdg-"));
  process.env.XDG_CONFIG_HOME = configHome;
});
afterAll(() => {
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfigHome;
});
afterEach(() => {
  while (live.length) live.pop()!.stop();
});

function settings(values: Record<string, unknown>) {
  mkdirSync(join(configHome, "acm"), { recursive: true });
  writeFileSync(join(configHome, "acm", "settings.json"), JSON.stringify({ settings: values }));
}

async function boot(onWakeLine?: (line: string) => void, extra: { agentKeepAliveMs?: number } = {}) {
  const docPath = join(mkdtempSync(join(tmpdir(), "acm-wake-")), "doc.md");
  await Bun.write(docPath, DOC);
  const acm = startServer({ docPath, port: 0, staticDir: "./dist", onWakeLine, ...extra });
  live.push(acm);
  const base = `http://127.0.0.1:${acm.server.port}`;
  const comment = (author: string, text: string, anchor = "conference hall") =>
    fetch(`${base}/api/comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentPath: docPath, author, text, anchor }),
    });
  const sendReview = (documentPath = docPath) =>
    fetch(`${base}/api/agent/wake`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentPath }),
    });
  const status = async () => (await fetch(`${base}/api/agent`)).json();
  return { acm, base, docPath, comment, sendReview, status };
}

/** Collect lines until `count` arrive; fails after 4 s instead of hanging. */
function collector() {
  const lines: string[] = [];
  const waiters: (() => void)[] = [];
  return {
    lines,
    push(line: string) {
      lines.push(line);
      waiters.splice(0).forEach((w) => w());
    },
    async until(count: number) {
      const deadline = Date.now() + 4000;
      while (lines.length < count) {
        if (Date.now() > deadline) throw new Error(`waited for ${count} lines, got ${JSON.stringify(lines)}`);
        await new Promise<void>((done) => {
          waiters.push(done);
          setTimeout(done, 50);
        });
      }
      return lines;
    },
  };
}

async function readLines(res: Response, count: number): Promise<string[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 4000;
  while (text.split("\n").filter(Boolean).length < count) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(Math.max(0, deadline - Date.now())).then(() => "timeout" as const),
    ]);
    if (chunk === "timeout") throw new Error(`stream gave ${JSON.stringify(text)}`);
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  reader.releaseLock();
  return text.split("\n").filter(Boolean);
}

describe("wake lines from the editor (#31)", () => {
  test("a comment from the person prints a comment line when notify-each is on", async () => {
    settings({ author: "Luis", notifyEachComment: true });
    const out = collector();
    const { comment } = await boot(out.push);

    expect((await comment("Luis", "Too wordy?")).status).toBe(200);

    const [line] = await out.until(1);
    expect(line).toMatch(/^acm: comment #\S+ Luis "conference hall"$/);
  });

  test("with notify-each off a comment AND an edit request stay quiet until Send", async () => {
    settings({ author: "Luis" });
    const out = collector();
    const { comment, sendReview } = await boot(out.push);
    await comment("Luis", "Too wordy?");
    await comment("Luis", "please suggest an edit", "It was loud");
    await Bun.sleep(1500); // past the detection debounce: nothing has reached the agent
    expect(out.lines).toEqual([]);

    const res = await sendReview();

    // One line, counting both: the edit request waited with the comment.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ listening: 1, sent: { comments: 1, editRequests: 1 } });
    expect(out.lines).toEqual(["acm: review 2 threads waiting (1 comment, 1 edit request) - run acm threads"]);
  });

  test("with notify-each on an edit request still wakes the agent at once", async () => {
    settings({ author: "Luis", notifyEachComment: true });
    const out = collector();
    const { comment } = await boot(out.push);

    await comment("Luis", "please suggest an edit", "It was loud");

    const [line] = await out.until(1);
    expect(line).toMatch(/^acm: ask #\S+ Luis "It was loud"$/);
  });

  test("a comment from the agent itself prints nothing", async () => {
    settings({ author: "Luis", notifyEachComment: true });
    const out = collector();
    const { comment } = await boot(out.push);
    await comment("claude", "A note from the agent");
    await Bun.sleep(1500);
    expect(out.lines).toEqual([]);
  });

  test("Send to agent for another document is refused", async () => {
    settings({ author: "Luis" });
    const { sendReview } = await boot();
    const res = await sendReview("/elsewhere/other.md");
    expect(res.status).toBe(409);
  });
});

describe("the event stream acm edit --notify attaches to", () => {
  test("streams each wake line and counts as a listener while open", async () => {
    settings({ author: "Luis", notifyEachComment: true });
    const { base, comment, status } = await boot();
    expect((await status()).listening).toBe(0);

    const controller = new AbortController();
    const stream = await fetch(`${base}/api/agent/events`, { headers: AGENT, signal: controller.signal });
    expect(stream.status).toBe(200);
    expect((await status()).listening).toBe(1);

    await comment("Luis", "Too wordy?");
    const lines = await readLines(stream, 1);
    expect(lines[0]).toMatch(/^acm: comment #\S+ Luis "conference hall"$/);

    controller.abort();
    const deadline = Date.now() + 2000;
    while ((await status()).listening !== 0 && Date.now() < deadline) await Bun.sleep(50);
    expect((await status()).listening).toBe(0);
  });

  test("opens with the work sent while nobody listened", async () => {
    settings({ author: "Luis" });
    const { base, comment, sendReview } = await boot();
    await comment("Luis", "Too wordy?");
    await sendReview();

    const controller = new AbortController();
    const stream = await fetch(`${base}/api/agent/events`, { headers: AGENT, signal: controller.signal });
    const lines = await readLines(stream, 1);
    controller.abort();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^acm: pending #\S+ Luis "conference hall"$/);
  });

  test("status counts what Send would hand over, and nothing once it is sent", async () => {
    settings({ author: "Luis" });
    const { comment, sendReview, status } = await boot();
    await comment("Luis", "Too wordy?");
    expect(await status()).toEqual({
      listening: 0,
      toSend: { comments: 1, editRequests: 0 },
      names: [],
      progress: null,
      rounds: 0,
      notifyEachComment: false,
      sentKeys: [],
    });

    await sendReview();

    const sent = await status();
    expect(sent.toSend).toEqual({ comments: 0, editRequests: 0 });
    expect(sent.rounds).toBe(1);
    // What `acm threads` reads to tell a handed-over thread from one still being written.
    expect(sent.sentKeys).toHaveLength(1);
  });

  test("an Ask agent waits for Send with the comments, and Send counts it", async () => {
    settings({ author: "Luis" });
    const { comment, sendReview, status } = await boot(() => {});
    await comment("Luis", "please suggest an edit");
    await Bun.sleep(1200); // past the detection debounce
    const waiting = await status();
    expect(waiting.toSend).toEqual({ comments: 0, editRequests: 1 });
    expect(waiting.sentKeys).toEqual([]);

    expect(await (await sendReview()).json()).toEqual({
      listening: 1,
      sent: { comments: 0, editRequests: 1 },
    });
    expect((await status()).sentKeys).toHaveLength(1);
  });

  test("the status names each listening agent once, and an unnamed one stays unnamed", async () => {
    const { base, status } = await boot();
    const open: Response[] = [];
    const listen = async (name?: string) => {
      const controller = new AbortController();
      const headers = name === undefined ? AGENT : { ...AGENT, "X-ACM-Agent-Name": name };
      // Held until the end: a response nobody holds is collected, and its listener with it.
      open.push(await fetch(`${base}/api/agent/events`, { headers, signal: controller.signal }));
      return () => controller.abort();
    };
    const stopZoe = await listen(encodeURIComponent("Zoë\nreview"));
    const stops = [await listen("claude"), await listen("claude"), await listen(), await listen("%E0%A4%A")];

    expect(await status()).toMatchObject({ listening: 5, names: ["Zoë review", "claude"] });

    stopZoe();
    const deadline = Date.now() + 4000;
    while ((await status()).listening !== 4 && Date.now() < deadline) await Bun.sleep(50);
    expect((await status()).names).toEqual(["claude"]);
    expect(open).toHaveLength(5);
    for (const stop of stops) stop();
  });

  test("the page hears listener and waiting changes over its socket", async () => {
    settings({ author: "Luis" });
    const { base, comment } = await boot();
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    const messages: { type: string; listening?: number; toSend?: unknown; names?: string[]; progress?: unknown; rounds?: number }[] = [];
    ws.onmessage = (ev) => messages.push(JSON.parse(String(ev.data)));
    await new Promise((done) => (ws.onopen = done));

    await comment("Luis", "Too wordy?");
    const deadline = Date.now() + 4000;
    while (!messages.some((m) => m.type === "agent") && Date.now() < deadline) await Bun.sleep(50);
    ws.close();

    expect(messages.filter((m) => m.type === "agent").at(-1)).toEqual({
      type: "agent",
      listening: 0,
      toSend: { comments: 1, editRequests: 0 },
      names: [],
      progress: null,
      rounds: 0,
    });
  });
});

describe("listener hardening (#34 review)", () => {
  test("a stream without the CLI's header is refused, so a cross-site no-cors GET cannot pose as an agent", async () => {
    settings({ author: "Luis" });
    const { base, status } = await boot();
    const res = await fetch(`${base}/api/agent/events`, { headers: {} , signal: AbortSignal.timeout(2000) });
    expect(res.status).toBe(403);
    expect((await status()).listening).toBe(0);
  });

  test("a quiet stream gets a keep-alive line, so the client's read never times out", async () => {
    settings({ author: "Luis" });
    const { base } = await boot(undefined, { agentKeepAliveMs: 100 });
    const controller = new AbortController();
    const res = await fetch(`${base}/api/agent/events`, { headers: AGENT, signal: controller.signal });
    const reader = res.body!.getReader();
    const chunks: string[] = [];
    const deadline = Date.now() + 2000;
    while (chunks.join("").split("\n").length < 4 && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(new TextDecoder().decode(value));
    }
    controller.abort();
    expect(chunks.join("")).toBe("\n\n\n");
  });
});

describe("settings changes", () => {
  test("changing the Author setting republishes what Send would hand over (roborev round 6)", async () => {
    settings({ author: "You" });
    const { base, comment } = await boot();
    await comment("Luis", "Too wordy?"); // not the person's yet: Author is You
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    const messages: { type: string; toSend?: unknown }[] = [];
    ws.onmessage = (ev) => messages.push(JSON.parse(String(ev.data)));
    await new Promise((done) => (ws.onopen = done));
    await Bun.sleep(900); // past the detection debounce, so only the settings change can push

    await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: { author: "Luis" } }),
    });
    const deadline = Date.now() + 3000;
    const latest = () => messages.filter((m) => m.type === "agent").at(-1);
    while (JSON.stringify(latest()?.toSend) !== JSON.stringify({ comments: 1, editRequests: 0 }) && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    ws.close();

    expect(latest()?.toSend).toEqual({ comments: 1, editRequests: 0 });
  });
});

describe("the wait read acm edit --wait makes", () => {
  test("returns at once when sent work is already pending", async () => {
    settings({ author: "Luis" });
    const { base, comment, sendReview } = await boot();
    await comment("Luis", "Too wordy?");
    await sendReview();

    const res = await fetch(`${base}/api/agent/events?wait=1`, { headers: AGENT, signal: AbortSignal.timeout(3000) });

    expect(await res.text()).toMatch(/^acm: pending #\S+ Luis "conference hall"\n$/);
  });

  test("Send counts the wait listener it woke, though the wait then ends", async () => {
    settings({ author: "Luis" });
    const { base, comment, sendReview, status } = await boot();
    await comment("Luis", "Too wordy?");
    const body = fetch(`${base}/api/agent/events?wait=1`, { headers: AGENT, signal: AbortSignal.timeout(4000) }).then((r) => r.text());
    const deadline = Date.now() + 2000;
    while ((await status()).listening !== 1 && Date.now() < deadline) await Bun.sleep(20);

    const res = await sendReview();

    expect(await res.json()).toEqual({ listening: 1, sent: { comments: 1, editRequests: 0 } });
    await body;
  });

  test("otherwise holds until the next wake line, then ends", async () => {
    settings({ author: "Luis" });
    const { base, comment, sendReview } = await boot();
    await comment("Luis", "Too wordy?"); // waiting, but not sent: not pending yet

    const body = fetch(`${base}/api/agent/events?wait=1`, { headers: AGENT, signal: AbortSignal.timeout(4000) }).then((r) => r.text());
    const early = await Promise.race([body.then(() => "ended"), Bun.sleep(400).then(() => "held")]);
    expect(early).toBe("held");

    await sendReview();
    const lines = (await body).split("\n").filter(Boolean); // blank lines are keep-alives
    expect(lines).toEqual(["acm: review 1 thread waiting (1 comment, 0 edit requests) - run acm threads"]);
  });
});

describe("the review rounds the editor records (#109)", () => {
  async function rounds(docPath: string, count: number): Promise<RoundEntry["event"][]> {
    const deadline = Date.now() + 8000;
    let events: RoundEntry["event"][] = [];
    while (events.length < count && Date.now() < deadline) {
      await Bun.sleep(50);
      events = (await readRounds(docPath)).map((entry) => entry.event);
    }
    return events;
  }

  test("Send starts a round and the agent's answer ends it; an empty Send is none", async () => {
    settings({ author: "Luis" });
    const { base, docPath, comment, sendReview } = await boot();
    await sendReview();
    await comment("Luis", "Too wordy?");
    await sendReview();
    expect(await rounds(docPath, 1)).toEqual(["sent"]);

    const asked = await Bun.file(docPath).text();
    const answered = asked.replace("Too wordy?<<}", "Too wordy?<<}{>>@claude: Shorter now.<<}");
    const { version, serverEpoch } = await (await fetch(`${base}/api/doc`)).json();
    const saved = await fetch(`${base}/api/doc`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentPath: docPath, content: answered, baseVersion: version, serverEpoch }),
    });
    expect(saved.status).toBe(200);

    expect(await rounds(docPath, 2)).toEqual(["sent", "answered"]);
  }, 20_000);

  test("an answer and the next Send in the same moment still end the round before", async () => {
    settings({ author: "Luis" });
    const { base, docPath, comment, sendReview } = await boot();
    await comment("Luis", "Too wordy?");
    await sendReview();
    const { content, version, serverEpoch } = await (await fetch(`${base}/api/doc`)).json();
    const next = content.replace("{==conference hall==}{>>@Luis: Too wordy?<<}", "hall") + "\n{>>@Luis: How loud?<<}\n";
    await fetch(`${base}/api/doc`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentPath: docPath, content: next, baseVersion: version, serverEpoch }),
    });
    await sendReview();

    expect(await rounds(docPath, 3)).toEqual(["sent", "answered", "sent"]);
  }, 20_000);

  test("with notify-each on, a comment is a hand-over of its own", async () => {
    settings({ author: "Luis", notifyEachComment: true });
    const { docPath, comment } = await boot();
    await comment("Luis", "Too wordy?");
    expect(await rounds(docPath, 1)).toEqual(["sent"]);
  }, 20_000);
});

test("the page hears each answer to what was sent, and the last one makes it the person's turn (#119)", async () => {
  settings({ author: "Luis" });
  const { base, docPath, comment, sendReview, status } = await boot();
  await comment("Luis", "Too wordy?");
  await comment("Luis", "How loud?", "It was loud");
  await sendReview();
  const heard: string[] = [];
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
  ws.onmessage = (ev) => {
    const { type, progress } = JSON.parse(String(ev.data));
    if (type === "agent" && progress) heard.push(`${progress.state} ${progress.answered} of ${progress.sent}`);
  };
  await new Promise((done) => (ws.onopen = done));
  expect((await status()).progress).toMatchObject({ state: "working", sent: 2, answered: 0 });

  for (const [asked, answer] of [["Too wordy?", "Shorter now."], ["How loud?", "Eighty decibels."]]) {
    const { content, version, serverEpoch } = await (await fetch(`${base}/api/doc`)).json();
    const saved = await fetch(`${base}/api/doc`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentPath: docPath, content: content.replace(`${asked}<<}`, `${asked}<<}{>>@claude: ${answer}<<}`), baseVersion: version, serverEpoch }),
    });
    expect(saved.status).toBe(200);
    const count = heard.length;
    const deadline = Date.now() + 5000;
    while (heard.length === count && Date.now() < deadline) await Bun.sleep(50);
  }
  ws.close();
  expect(heard.slice(-2)).toEqual(["working 1 of 2", "ready 2 of 2"]);

  const seen = () => fetch(`${base}/api/agent/status`, { method: "DELETE" });
  await seen();
  expect((await status()).progress).toBeNull();

  await comment("Luis", "One more thing", "was beaming");
  await sendReview();
  await seen();
  expect((await status()).progress).toMatchObject({ state: "working" });
}, 20_000);

describe("the guided review an open page is offered (#96)", () => {
  test("a page reads it, and hears of a new one", async () => {
    const { acm, base, docPath } = await boot();
    const read = async () => ((await (await fetch(`${base}/api/guide`)).json()) as { guide: unknown }).guide;
    expect(await read()).toBeNull();
    const guide = { author: "claude", id: "g1", steps: [{ targets: [{ id: "a", on: "mill", before: "The ", after: " closed", alike: 1, places: ["The "], by: "claude", kind: "comment", beside: [] }], group: null, ask: "Say which" }] };
    const pushed = new Promise((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${acm.server.port}/ws`);
      ws.onmessage = (event) => {
        const message = JSON.parse(event.data as string) as { type: string };
        if (message.type === "guide") done(message);
      };
      ws.onopen = async () => {
        await writeGuide(docPath, guide);
        await fetch(`${base}/api/guide`, { method: "POST" });
      };
    });
    expect(await pushed).toEqual({ type: "guide", guide });
    expect(await read()).toEqual(guide);
  });
});
