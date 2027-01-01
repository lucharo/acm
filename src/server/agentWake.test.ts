// Waking the agent (#31): which threads wait on the agent, which writes produce a
// wake line, and what `--wait` counts as already pending.
import { describe, expect, test } from "bun:test";
import { threadsSummary } from "../lib/agentEdits";
import { AgentWake, applySendState, formatWakeLine, readLatest, waitingCounts, wakeSettings } from "./agentWake";

const BASE = "Intro. The {==quick fox==}{>>@claude: too vivid?<<} jumps. A {==lazy dog==} sleeps.\n";
const summary = (doc: string) => threadsSummary(doc, new Set(), "Luis");

describe("formatWakeLine", () => {
  test("a thread event names the event, thread, author and anchor", () => {
    expect(formatWakeLine({ event: "comment", threadId: "ab12", author: "Luis", anchor: "quick fox" })).toBe(
      'acm: comment #ab12 Luis "quick fox"',
    );
  });

  test("a point comment has no anchor and a long anchor is shortened", () => {
    expect(formatWakeLine({ event: "ask", threadId: "ab12", author: "Luis", anchor: null })).toBe(
      "acm: ask #ab12 Luis",
    );
    const long = "word ".repeat(30).trim();
    expect(formatWakeLine({ event: "comment", threadId: "x", author: "Luis", anchor: long })).toBe(
      `acm: comment #x Luis "${long.slice(0, 59)}…"`,
    );
  });

  test("a review event counts what is waiting", () => {
    expect(formatWakeLine({ event: "review", comments: 2, editRequests: 1 })).toBe(
      "acm: review 3 threads waiting (2 comments, 1 edit request) - run acm threads",
    );
    expect(formatWakeLine({ event: "review", comments: 1, editRequests: 0 })).toBe(
      "acm: review 1 thread waiting (1 comment, 0 edit requests) - run acm threads",
    );
  });
});

describe("waitingCounts", () => {
  test("splits threads whose last word is the person's into comments and edit requests", () => {
    const doc =
      "The {==quick fox==}{>>@claude: too vivid?<<}{>>@Luis: yes, cut it<<} jumps. " +
      "A {==lazy dog==}{>>@Luis: please suggest an edit<<} sleeps. " +
      "It {==was late==}{>>@Luis: why?<<}{>>@claude: it was night<<}.";
    expect(waitingCounts(summary(doc))).toEqual({ comments: 1, editRequests: 1 });
  });
});

describe("AgentWake.detect", () => {
  test("threads already waiting when the editor starts make no line", () => {
    const doc = BASE.replace("{==lazy dog==}", "{==lazy dog==}{>>@Luis: hmm<<}");
    const wake = new AgentWake(summary(doc));
    expect(wake.detect(summary(doc), true)).toEqual([]);
  });

  test("a new comment from the person makes a comment line when notify-each is on", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("{==lazy dog==}", "{==lazy dog==}{>>@Luis: which dog?<<}");
    const [thread] = summary(next).filter((t) => t.anchor === "lazy dog");
    expect(wake.detect(summary(next), true)).toEqual([
      { event: "comment", threadId: thread.id, author: "Luis", anchor: "lazy dog" },
    ]);
  });

  test("the same comment makes no line when notify-each is off", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("{==lazy dog==}", "{==lazy dog==}{>>@Luis: which dog?<<}");
    expect(wake.detect(summary(next), false)).toEqual([]);
  });

  test("a reply from the person to the agent's thread counts as new work", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: agreed<<}");
    const [thread] = summary(next).filter((t) => t.anchor === "quick fox");
    expect(wake.detect(summary(next), true)).toEqual([
      { event: "comment", threadId: thread.id, author: "Luis", anchor: "quick fox" },
    ]);
  });

  test("Ask agent makes an ask line when notify-each is on", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    const [thread] = summary(next).filter((t) => t.anchor === "quick fox");
    expect(wake.detect(summary(next), true)).toEqual([
      { event: "ask", threadId: thread.id, author: "Luis", anchor: "quick fox" },
    ]);
  });

  test("an edit request waits for Send when notify-each is off, and Send counts it", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    expect(wake.detect(summary(next), false)).toEqual([]);
    // Not handed over, so the page's Send button still counts it — as an edit request.
    expect(wake.toSend(summary(next))).toEqual({ comments: 0, editRequests: 1 });
    expect(wake.review(summary(next))).toEqual({ event: "review", comments: 0, editRequests: 1 });
  });

  test("Send counts a comment and an edit request written before it, in one line", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}").replace(
      "{==lazy dog==}",
      "{==lazy dog==}{>>@Luis: which dog?<<}",
    );
    expect(wake.detect(summary(next), false)).toEqual([]);
    expect(wake.toSend(summary(next))).toEqual({ comments: 1, editRequests: 1 });
    expect(formatWakeLine(wake.review(summary(next)))).toBe(
      "acm: review 2 threads waiting (1 comment, 1 edit request) - run acm threads",
    );
  });

  test("the agent's own reply makes no line, and a thread reports once", () => {
    const asked = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    const wake = new AgentWake(summary(BASE));
    expect(wake.detect(summary(asked), true)).toHaveLength(1);
    expect(wake.detect(summary(asked), true)).toEqual([]);
    const answered = asked.replace("an edit<<}", "an edit<<}{>>@claude: which part?<<}");
    expect(wake.detect(summary(answered), true)).toEqual([]);
  });
});

describe("roborev round 1 (#34)", () => {
  test("editing the person's latest reply into an edit request still wakes, after it was sent", () => {
    const commented = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: agreed<<}");
    const wake = new AgentWake(summary(BASE));
    wake.review(summary(commented));
    const edited = commented.replace("agreed<<}", "please suggest an edit<<}");
    const [thread] = summary(edited).filter((t) => t.anchor === "quick fox");
    expect(wake.detect(summary(edited), true)).toEqual([
      { event: "ask", threadId: thread.id, author: "Luis", anchor: "quick fox" },
    ]);
    // With notify-each off the edited reply waits for the next Send instead.
    const wakeOff = new AgentWake(summary(BASE));
    wakeOff.review(summary(commented));
    expect(wakeOff.detect(summary(edited), false)).toEqual([]);
    expect(wakeOff.toSend(summary(edited))).toEqual({ comments: 0, editRequests: 1 });
  });

  test("an empty Author setting makes anonymous comments the person's", () => {
    expect(wakeSettings({ settings: { author: "  " } })).toEqual({ humanAuthor: "", notifyEachComment: false });
    expect(wakeSettings({})).toEqual({ humanAuthor: "You", notifyEachComment: false });
    const doc = BASE.replace("too vivid?<<}", "too vivid?<<}{>>agreed<<}");
    expect(threadsSummary(doc, new Set(), "").map((t) => t.awaitingAgent)).toEqual([true]);
  });

  test("Send hands over and counts only what was not sent yet; a second Send is empty", () => {
    const one = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: agreed<<}");
    const wake = new AgentWake(summary(BASE));
    expect(wake.review(summary(one))).toEqual({ event: "review", comments: 1, editRequests: 0 });
    const two = one.replace("{==lazy dog==}", "{==lazy dog==}{>>@Luis: which dog?<<}");
    expect(wake.review(summary(two))).toEqual({ event: "review", comments: 1, editRequests: 0 });
    expect(wake.review(summary(two))).toEqual({ event: "review", comments: 0, editRequests: 0 });
  });

  test("resolve and the same ask on another thread inside one look still wakes (roborev round 3)", () => {
    const askA = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    const wake = new AgentWake(summary(BASE));
    expect(wake.detect(summary(askA), true)).toHaveLength(1);
    const swapped = BASE.replace("{==quick fox==}{>>@claude: too vivid?<<}", "quick fox").replace(
      "{==lazy dog==}",
      "{==lazy dog==}{>>@claude: cut?<<}{>>@Luis: please suggest an edit<<}",
    );
    const [thread] = summary(swapped).filter((t) => t.anchor === "lazy dog");
    expect(wake.detect(summary(swapped), true)).toEqual([
      { event: "ask", threadId: thread.id, author: "Luis", anchor: "lazy dog" },
    ]);
  });

  test("the same edit request on another thread after a resolve still wakes (roborev round 2)", () => {
    const askA = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    const wake = new AgentWake(summary(BASE));
    expect(wake.detect(summary(askA), true)).toHaveLength(1);
    // The person resolves A (thread gone), then asks on a new thread with the same words.
    const resolved = BASE.replace("{==quick fox==}{>>@claude: too vivid?<<}", "quick fox");
    expect(wake.detect(summary(resolved), true)).toEqual([]);
    const askB = resolved.replace("{==lazy dog==}", "{==lazy dog==}{>>@claude: cut?<<}{>>@Luis: please suggest an edit<<}");
    const [thread] = summary(askB).filter((t) => t.anchor === "lazy dog");
    expect(wake.detect(summary(askB), true)).toEqual([
      { event: "ask", threadId: thread.id, author: "Luis", anchor: "lazy dog" },
    ]);
  });

  test("identical opening comments on two spans: resolve one, ask the other, one look (roborev round 4)", () => {
    const two = "A {==first span==}{>>@claude: tighten?<<} and {==second span==}{>>@claude: tighten?<<}.\n";
    const askA = two.replace("tighten?<<} and", "tighten?<<}{>>@Luis: please suggest an edit<<} and");
    const wake = new AgentWake(summary(two));
    expect(wake.detect(summary(askA), true)).toHaveLength(1);
    const swapped = two
      .replace("{==first span==}{>>@claude: tighten?<<}", "first span")
      .replace("tighten?<<}.", "tighten?<<}{>>@Luis: please suggest an edit<<}.");
    const [thread] = summary(swapped).filter((t) => t.anchor === "second span");
    expect(wake.detect(summary(swapped), true)).toEqual([
      { event: "ask", threadId: thread.id, author: "Luis", anchor: "second span" },
    ]);
  });

  test("a line without an author name still reads", () => {
    expect(formatWakeLine({ event: "comment", threadId: "ab", author: "", anchor: "x" })).toBe('acm: comment #ab (no name) "x"');
  });
});

describe("AgentWake.review and pending", () => {
  test("review sends one line for everything waiting and suppresses the per-comment lines", () => {
    const wake = new AgentWake(summary(BASE));
    const next = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: agreed<<}").replace(
      "{==lazy dog==}",
      "{==lazy dog==}{>>@Luis: please suggest an edit<<}",
    );
    expect(wake.review(summary(next))).toEqual({ event: "review", comments: 1, editRequests: 1 });
    expect(wake.detect(summary(next), true)).toEqual([]);
  });

  test("pending holds only waiting threads that were sent, until the agent answers", () => {
    const commented = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: agreed<<}");
    const wake = new AgentWake(summary(BASE));
    wake.detect(summary(commented), false); // notify-each off: not sent
    expect(wake.pending(summary(commented))).toEqual([]);

    wake.review(summary(commented));
    expect(wake.pending(summary(commented)).map((t) => t.anchor)).toEqual(["quick fox"]);

    const answered = commented.replace("agreed<<}", "agreed<<}{>>@claude: cut<<}");
    expect(wake.pending(summary(answered))).toEqual([]);
  });

  test("an Ask agent line is pending without a review when notify-each is on", () => {
    const asked = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    const wake = new AgentWake(summary(BASE));
    wake.detect(summary(asked), true);
    expect(wake.pending(summary(asked)).map((t) => t.anchor)).toEqual(["quick fox"]);
  });

  test("an unsent edit request is not pending, so --wait does not return for it", () => {
    const asked = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}");
    const wake = new AgentWake(summary(BASE));
    wake.detect(summary(asked), false);
    expect(wake.pending(summary(asked))).toEqual([]);
    expect(wake.pendingEvents(summary(asked))).toEqual([]);
    wake.review(summary(asked));
    expect(wake.pending(summary(asked)).map((t) => t.anchor)).toEqual(["quick fox"]);
  });
});

describe("sentKeys and applySendState (acm threads through a live editor)", () => {
  const written = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: agreed<<}").replace(
    "{==lazy dog==}",
    "{==lazy dog==}{>>@Luis: please suggest an edit<<}",
  );

  test("a thread the person has not sent is not the agent's turn", () => {
    const wake = new AgentWake(summary(BASE));
    wake.detect(summary(written), false);
    const marked = applySendState(summary(written), new Set(wake.sentKeys(summary(written))));
    expect(marked.map((t) => [t.anchor, t.awaitingAgent, t.awaitingSend ?? false])).toEqual([
      ["quick fox", false, true],
      ["lazy dog", false, true],
    ]);
  });

  test("after Send every waiting thread is the agent's turn again", () => {
    const wake = new AgentWake(summary(BASE));
    wake.review(summary(written));
    const marked = applySendState(summary(written), new Set(wake.sentKeys(summary(written))));
    expect(marked.map((t) => [t.awaitingAgent, t.awaitingSend ?? false])).toEqual([
      [true, false],
      [true, false],
    ]);
  });

  test("no live editor (null) keeps the file-only rule: everything waiting is the agent's turn", () => {
    expect(applySendState(summary(written), null)).toEqual(summary(written));
  });

  test("a thread the agent has answered is neither its turn nor unsent", () => {
    const answered = written.replace("agreed<<}", "agreed<<}{>>@claude: cut<<}");
    const marked = applySendState(summary(answered), new Set<string>());
    const [fox] = marked.filter((t) => t.anchor === "quick fox");
    expect([fox.awaitingAgent, fox.awaitingSend ?? false]).toEqual([false, false]);
  });

  test("the key is the thread's state, so an edit to an unsent comment stays unsent", () => {
    const wake = new AgentWake(summary(BASE));
    wake.review(summary(written));
    const changed = written.replace("agreed<<}", "agreed, cut it<<}");
    const sent = new Set(wake.sentKeys(summary(changed)));
    const [fox] = applySendState(summary(changed), sent).filter((t) => t.anchor === "quick fox");
    expect(fox.awaitingSend).toBe(true);
  });

  test("resolving one of two identical edit requests leaves the other sent (roborev round 1)", () => {
    // Both requests are byte-identical markup, so their comment ids differ only by
    // an occurrence index: resolving the first renumbers the second.
    const asked = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}").replace(
      "{==lazy dog==}",
      "{==lazy dog==}{>>@Luis: please suggest an edit<<}",
    );
    const wake = new AgentWake(summary(BASE));
    expect(wake.review(summary(asked))).toEqual({ event: "review", comments: 0, editRequests: 2 });

    const resolved = asked.replace("{==quick fox==}{>>@claude: too vivid?<<}{>>@Luis: please suggest an edit<<}", "quick fox");
    const marked = applySendState(summary(resolved), new Set(wake.sentKeys(summary(resolved))));

    expect(marked.map((t) => [t.anchor, t.awaitingAgent, t.awaitingSend ?? false])).toEqual([
      ["lazy dog", true, false],
    ]);
    expect(wake.toSend(summary(resolved))).toEqual({ comments: 0, editRequests: 0 });
  });

  test("resolving one of two sent edit requests leaves the other sent when their opening comments differ", () => {
    // Only the last comment is renumbered here: the second thread keeps its own id.
    const asked =
      "The {==quick fox==}{>>@Luis: too vivid?<<}{>>@Luis: please suggest an edit<<} jumps over the " +
      "{==lazy dog==}{>>@Luis: why lazy?<<}{>>@Luis: please suggest an edit<<}.\n";
    const wake = new AgentWake(summary("The quick fox jumps over the lazy dog.\n"));
    expect(wake.review(summary(asked)).editRequests).toBe(2);

    const resolved = asked.replace("{==quick fox==}{>>@Luis: too vivid?<<}{>>@Luis: please suggest an edit<<}", "quick fox");
    const marked = applySendState(summary(resolved), new Set(wake.sentKeys(summary(resolved))));

    expect(marked.map((t) => [t.anchor, t.awaitingAgent, t.awaitingSend ?? false])).toEqual([["lazy dog", true, false]]);
    expect(wake.toSend(summary(resolved))).toEqual({ comments: 0, editRequests: 0 });
  });

  test("three identical threads sent on their own spans: resolving the first leaves the others sent (roborev round 4)", () => {
    const ask = (span: string) => `{==${span}==}{>>@Luis: shorter?<<}{>>@Luis: please suggest an edit<<}`;
    const asked = `${ask("one")} and ${ask("two")} and ${ask("three")}.\n`;
    const wake = new AgentWake(summary("one and two and three.\n"));
    wake.review(summary(asked));

    const resolved = asked.replace(ask("one"), "one");
    const marked = applySendState(summary(resolved), new Set(wake.sentKeys(summary(resolved))));

    expect(marked.map((t) => [t.anchor, t.awaitingAgent])).toEqual([["two", true], ["three", true]]);
  });

  test("resolving a sent comment never hands over an identical unsent one (roborev round 3)", () => {
    const wake = new AgentWake(summary("One line. Another line.\n"));
    wake.review(summary("One line.{>>@Luis: typo<<} Another line.\n"));
    wake.detect(summary("One line.{>>@Luis: typo<<} Another line.{>>@Luis: typo<<}\n"), false);

    const resolved = summary("One line. Another line.{>>@Luis: typo<<}\n");
    wake.detect(resolved, false);
    const marked = applySendState(resolved, new Set(wake.sentKeys(resolved)));

    expect(marked.map((t) => [t.awaitingAgent, t.awaitingSend ?? false])).toEqual([[false, true]]);
    expect(wake.pending(resolved)).toEqual([]);
  });

  test("an identical comment written above a sent one holds both back until Send (roborev round 5)", () => {
    const wake = new AgentWake(summary("One line. Another line.\n"));
    wake.review(summary("One line. Another line.{>>@Luis: typo<<}\n"));
    const both = summary("One line.{>>@Luis: typo<<} Another line.{>>@Luis: typo<<}\n");
    wake.detect(both, false);
    expect(applySendState(both, new Set(wake.sentKeys(both))).map((t) => t.awaitingAgent)).toEqual([false, false]);

    wake.review(both);
    expect(applySendState(both, new Set(wake.sentKeys(both))).map((t) => t.awaitingAgent)).toEqual([true, true]);
  });

  test("a status read on older content keeps what was sent since", () => {
    const wake = new AgentWake(summary(BASE));
    wake.review(summary(written));
    wake.toSend(summary(BASE));
    wake.sentKeys(summary(BASE));
    expect(wake.pending(summary(written))).toHaveLength(2);
  });

  test("asking again in the same words after an answer waits for the next Send", () => {
    const asked = "The {==quick fox==}{>>@Luis: too vivid?<<}{>>@Luis: please suggest an edit<<} jumps.\n";
    const again = asked.replace("an edit<<}", "an edit<<}{>>@claude: SUGGEST: fox<<}{>>@Luis: please suggest an edit<<}");
    const wake = new AgentWake(summary("The quick fox jumps.\n"));
    wake.review(summary(asked));

    const marked = applySendState(summary(again), new Set(wake.sentKeys(summary(again))));

    expect(marked.map((t) => [t.awaitingAgent, t.awaitingSend ?? false])).toEqual([[false, true]]);
  });

  test("an unsent thread whose words match a sent one stays unsent (roborev round 2)", () => {
    // Two point comments with the same words: only the first is sent. Answering it
    // retires its state; the second must NOT inherit it.
    const two = "One line.{>>@Luis: typo<<} Another line.{>>@Luis: typo<<}\n";
    const wake = new AgentWake(summary("One line. Another line.\n"));
    wake.review(summary("One line.{>>@Luis: typo<<} Another line.\n")); // the person sent only the first
    wake.detect(summary(two), false); // then wrote the second
    const answered = two.replace("One line.{>>@Luis: typo<<}", "One line.{>>@Luis: typo<<}{>>@claude: fixed<<}");
    wake.detect(summary(answered), false);

    const marked = applySendState(summary(answered), new Set(wake.sentKeys(summary(answered))));

    expect(marked.map((t) => [t.awaitingAgent, t.awaitingSend ?? false])).toEqual([
      [false, false], // answered by the agent
      [false, true], // never sent: still the person's
    ]);
  });

  test("two identical unsent requests are both held back, and Send counts both", () => {
    const asked = BASE.replace("too vivid?<<}", "too vivid?<<}{>>@Luis: please suggest an edit<<}").replace(
      "{==lazy dog==}",
      "{==lazy dog==}{>>@Luis: please suggest an edit<<}",
    );
    const wake = new AgentWake(summary(BASE));
    wake.detect(summary(asked), false);
    const marked = applySendState(summary(asked), new Set(wake.sentKeys(summary(asked))));
    expect(marked.map((t) => t.awaitingSend ?? false)).toEqual([true, true]);
    expect(wake.toSend(summary(asked))).toEqual({ comments: 0, editRequests: 2 });
  });
});

describe("readLatest", () => {
  test("a read that a write overtakes is done again, on the newer document", async () => {
    let content = "asked";
    const reads: string[] = [];
    const result = await readLatest(
      () => content,
      async (text) => {
        reads.push(text);
        await Promise.resolve();
        content = "asked, then answered";
        return `read ${text}`;
      },
    );

    expect(reads).toEqual(["asked", "asked, then answered"]);
    expect(result).toBe("read asked, then answered");
  });
});

test("a copy of a sent comment that came and went leaves neither as sent, once it was looked at", () => {
  const wake = new AgentWake([]);
  const one = "The mill.{>>@Luis: Cut?<<}\n\nThe yard.\n";
  const two = one.replace("yard.", "yard.{>>@Luis: Cut?<<}");
  wake.review(summary(one));
  expect(wake.pending(summary(one))).toHaveLength(1);
  wake.look(summary(two));
  expect(wake.pending(summary(two))).toEqual([]);
  wake.look(summary(one));
  expect(wake.pending(summary(one))).toEqual([]);
});
