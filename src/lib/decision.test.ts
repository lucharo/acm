import { describe, expect, test } from "bun:test";
import { groupThreads, scanTokens, suggestionGroupEdits } from "./criticmarkup";
import {
  commentDeletion,
  commentResolveDecision,
  inlineSuggestionDecision,
  isDecisionEvent,
  rebaseDecisionEventsAfterChange,
  rebaseDecisionEventsForCommit,
  structuredSuggestionDecision,
  structuredSuggestionGroupDecisions,
  threadResolveDecision,
  undecidedRemovals,
  type DecisionEvent,
} from "./decision";
import type { CommentToken, SuggestionToken } from "./types";

function suggestion(markup: string): SuggestionToken {
  const token = scanTokens(markup)[0];
  if (!token || (token.type !== "insert" && token.type !== "delete" && token.type !== "substitute")) {
    throw new Error("expected one suggestion token");
  }
  return token;
}

function comment(content: string, body: string): CommentToken {
  return scanTokens(content).find(
    (token): token is CommentToken => token.type === "comment" && token.body.includes(body),
  )!;
}

describe("inline suggestion decision events", () => {
  test("a blank GUI author falls back to an inspectable actor", () => {
    const token = suggestion("{++new words++}");

    const event = inlineSuggestionDecision(token, "accept", "   ", "gui");

    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "accept",
      actor: "You",
      source: "gui",
      target: {
        kind: "suggestion",
        id: token.id,
        beforeFrom: 0,
        beforeTo: token.to,
        afterFrom: 0,
        afterTo: 9,
      },
      anchor: "new words",
      originalText: "",
      proposedText: "new words",
      resultingText: "new words",
    });
  });

  test("a blank CLI author falls back to an inspectable actor", () => {
    const token = suggestion("{--old words--}");

    const event = inlineSuggestionDecision(token, "reject", "", "cli");

    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "reject",
      actor: "acm-cli",
      source: "cli",
      target: {
        kind: "suggestion",
        id: token.id,
        beforeFrom: 0,
        beforeTo: token.to,
        afterFrom: 0,
        afterTo: 9,
      },
      anchor: "old words",
      originalText: "old words",
      proposedText: "",
      resultingText: "old words",
    });
  });

  test("accepting an insertion records empty original text and the inserted result", () => {
    const token = suggestion("{++new words++}");

    const event = inlineSuggestionDecision(token, "accept", "Luis", "gui");

    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "accept",
      actor: "Luis",
      source: "gui",
      target: {
        kind: "suggestion",
        id: token.id,
        beforeFrom: 0,
        beforeTo: token.to,
        afterFrom: 0,
        afterTo: 9,
      },
      anchor: "new words",
      originalText: "",
      proposedText: "new words",
      resultingText: "new words",
    });
  });

  test("rejecting a deletion records that the original text remains", () => {
    const token = suggestion("{--old words--}");

    const event = inlineSuggestionDecision(token, "reject", "Luis", "gui");

    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "reject",
      actor: "Luis",
      source: "gui",
      target: {
        kind: "suggestion",
        id: token.id,
        beforeFrom: 0,
        beforeTo: token.to,
        afterFrom: 0,
        afterTo: 9,
      },
      anchor: "old words",
      originalText: "old words",
      proposedText: "",
      resultingText: "old words",
    });
  });

  test("accepting a substitution records both sides and the replacement result", () => {
    const token = suggestion("{~~old words~>new words~~}");

    const event = inlineSuggestionDecision(token, "accept", "Luis", "gui");

    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "accept",
      actor: "Luis",
      source: "gui",
      target: {
        kind: "suggestion",
        id: token.id,
        beforeFrom: 0,
        beforeTo: token.to,
        afterFrom: 0,
        afterTo: 9,
      },
      anchor: "old words",
      originalText: "old words",
      proposedText: "new words",
      resultingText: "new words",
    });
  });
});

describe("structured suggestion decision events", () => {
  test("Apply & resolve records the combined action and complete affected identity", () => {
    const content =
      "Pay {==old words==}{>>@a: context<<}{>>@b: SUGGEST[g:copy]: new words<<}{>>@c: follow-up<<}.";
    const comment = scanTokens(content).find(
      (token): token is CommentToken => token.type === "comment" && token.body.includes("SUGGEST"),
    )!;

    const event = structuredSuggestionDecision(
      content,
      comment,
      "accept",
      "apply-resolve",
      "Luis",
      "gui",
    );

    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "apply-resolve",
      actor: "Luis",
      source: "gui",
      target: {
        kind: "suggestion",
        id: comment.id,
        threadId: expect.any(String),
        groupId: "copy",
        beforeFrom: 4,
        beforeTo: content.length - 1,
        afterFrom: 4,
        afterTo: 13,
      },
      anchor: "old words",
      originalText: "old words",
      proposedText: "new words",
      resultingText: "new words",
      proposer: "b",
      comments: [
        { author: "a", body: "context" },
        { author: "b", body: "SUGGEST[g:copy]: new words" },
        { author: "c", body: "follow-up" },
      ],
    });
  });

  test("Apply records only the comments it took out, not the discussion it keeps", () => {
    const content =
      "Pay {==old==}{>>@a: why?<<}{>>@a: please suggest an edit<<}{>>@b: SUGGEST: new<<}{>>@a: why?<<}{>>@a: please suggest an edit<<}.";
    const event = structuredSuggestionDecision(content, comment(content, "SUGGEST"), "accept", "apply", "Luis", "gui");

    expect(event?.comments).toEqual([
      { author: "a", body: "please suggest an edit" },
      { author: "b", body: "SUGGEST: new" },
    ]);
  });

  test("applying the second of two suggestions that read the same records that one", () => {
    const content = "Pay {==old==}{>>@b: SUGGEST: new<<}{>>@a: please suggest an edit<<}{>>@b: SUGGEST: new<<}.";
    const second = scanTokens(content).filter((t): t is CommentToken => t.type === "comment")[2];

    expect(structuredSuggestionDecision(content, second, "accept", "apply", "Luis", "gui")?.comments).toEqual([
      { author: "a", body: "please suggest an edit" },
      { author: "b", body: "SUGGEST: new" },
    ]);
  });

  test("a conflicting Apply & resolve group emits no ghost event", () => {
    const content =
      "A {==one==}{>>@a: SUGGEST[g:g1]: first<<}{>>@b: SUGGEST[g:g1]: alternative<<}.";

    const events = structuredSuggestionGroupDecisions(
      content,
      "g1",
      "accept",
      "apply-resolve",
      "Luis",
      "gui",
    );

    expect(events).toEqual([]);
  });

  test("identical competing group suggestions consume one planned edit once", () => {
    const content =
      "A {==one==}{>>@a: SUGGEST[g:g1]: same<<}{>>@a: SUGGEST[g:g1]: same<<}.";

    const events = structuredSuggestionGroupDecisions(
      content,
      "g1",
      "accept",
      "apply",
      "Luis",
      "gui",
    );

    expect(events).toHaveLength(1);
    expect(events[0].target).toEqual({
      kind: "suggestion",
      id: expect.any(String),
      threadId: expect.any(String),
      groupId: "g1",
      beforeFrom: 2,
      beforeTo: content.length - 1,
      afterFrom: 5,
      afterTo: 9,
    });
  });

  test("group decision result ranges use final document coordinates", () => {
    const content =
      "A {==one==}{>>@a: SUGGEST[g:g1]: first<<} and {==two==}{>>@b: SUGGEST[g:g1]: second longer<<}.";
    const { edits } = suggestionGroupEdits(content, "g1", "accept");
    let after = content;
    for (const edit of [...edits].reverse()) {
      after = after.slice(0, edit.from) + edit.insert + after.slice(edit.to);
    }

    const events = structuredSuggestionGroupDecisions(
      content,
      "g1",
      "accept",
      "apply",
      "Luis",
      "gui",
    );

    expect(events).toHaveLength(2);
    expect(events.map((event) => after.slice(event.target.afterFrom, event.target.afterTo))).toEqual([
      "first",
      "second longer",
    ]);
  });
});

describe("what is kept of a comment that leaves the document (#108)", () => {
  const resolve = (content: string) => {
    const thread = groupThreads(scanTokens(content).filter((token): token is CommentToken => token.type === "comment"), content)[0];
    return threadResolveDecision(content, thread, "Luis", "gui");
  };

  test("resolving a thread keeps every comment and the text it was about", () => {
    const content = "The {==old mill==}{>>@Claude: Which one?<<}{>>By the river.<<} closed.";

    expect(resolve(content)).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "resolve",
      actor: "Luis",
      source: "gui",
      target: { kind: "thread", id: expect.any(String), threadId: expect.any(String), commentId: expect.any(String), beforeFrom: 4, beforeTo: 62 },
      anchor: "old mill",
      originalText: "{==old mill==}{>>@Claude: Which one?<<}{>>By the river.<<}",
      proposedText: null,
      resultingText: "old mill",
      comments: [{ author: "Claude", body: "Which one?" }, { author: null, body: "By the river." }],
    });
  });

  test("a comment on no highlight keeps the paragraph it stood in, as it reads", () => {
    const content = "First.\n\nThe {~~old~>new~~} mill{>>Which one?<<} {==closed==}{>>When?<<}\nin May.\n\nLast.";

    const { anchor, paragraph } = resolve(content);

    expect({ anchor, paragraph }).toEqual({ anchor: "", paragraph: "The new mill closed\nin May." });
  });

  test("a comment on a line of its own keeps the paragraph above, or the one below at the top", () => {
    expect(resolve("First.\n\nSecond.\n\n{>>Too short?<<}\n\nLast.").paragraph).toBe("Second.");
    expect(resolve("{>>Too short?<<}\n\nFirst.\n\nLast.").paragraph).toBe("First.");
  });

  test("the paragraph is still kept when markup elsewhere is broken", () => {
    expect(resolve("The mill{>>Which one?<<} closed.\n\n{++half").paragraph).toBe("The mill closed.");
    expect(resolve("{++half\n\nThe {~~old~>new~~} mill{>>Which one?<<} closed.").paragraph).toBe("The new mill closed.");
  });

  test("a comment in an empty document keeps no paragraph", () => {
    expect(resolve("{>>Start here<<}")).not.toHaveProperty("paragraph");
  });

  test("resolving one comment keeps that comment", () => {
    const content = "The mill{>>Which one?<<} closed.";
    const event = commentResolveDecision(content, comment(content, "Which"), "Luis", "gui");

    expect([event.action, event.comments, event.paragraph]).toEqual([
      "resolve",
      [{ author: null, body: "Which one?" }],
      "The mill closed.",
    ]);
  });

  test("deleting one reply takes out and records only that reply", () => {
    const content = "The {==old mill==}{>>Which one?<<}{>>By the river.<<} closed.";
    const { edit, event } = commentDeletion(content, comment(content, "river"), "Luis", "gui");

    expect(content.slice(0, edit.from) + edit.insert + content.slice(edit.to)).toBe(
      "The {==old mill==}{>>Which one?<<} closed.",
    );
    expect(event).toEqual({
      id: expect.any(String),
      timestamp: expect.any(String),
      action: "delete",
      actor: "Luis",
      source: "gui",
      target: { kind: "comment", id: expect.any(String), beforeFrom: 34, beforeTo: 53, commentId: expect.any(String), threadId: expect.any(String) },
      anchor: "old mill",
      originalText: "{>>By the river.<<}",
      proposedText: null,
      resultingText: "",
      thread: [expect.any(String), expect.any(String)],
      turns: [1],
      comments: [{ author: null, body: "By the river." }],
    });
    expect(isDecisionEvent(event)).toBe(true);
  });

  test("deleting the last comment on a highlight takes the highlight with it", () => {
    const content = "The {==old mill==}{>>Which one?<<} closed.";
    const { edit, event } = commentDeletion(content, comment(content, "Which"), "Luis", "gui");

    expect(content.slice(0, edit.from) + edit.insert + content.slice(edit.to)).toBe("The old mill closed.");
    expect(event.originalText).toBe("{==old mill==}{>>Which one?<<}");
  });

  test("an event with damaged comments or paragraph is refused", () => {
    const event = resolve("The mill{>>Which one?<<} closed.");

    expect([
      isDecisionEvent(event),
      isDecisionEvent({ ...event, comments: undefined, paragraph: undefined }),
      isDecisionEvent({ ...event, comments: [{ author: null }] }),
      isDecisionEvent({ ...event, comments: "Which one?" }),
      isDecisionEvent({ ...event, paragraph: 4 }),
    ]).toEqual([true, true, false, false, false]);
  });
});

describe("group decisions for a ticked subset (#25)", () => {
  test("record only the ticked members, at their final positions", () => {
    const content =
      "A {==one==}{>>@a: SUGGEST[g:g1]: first<<} B {==two==}{>>@b: SUGGEST[g:g1]: second<<} " +
      "C {==three==}{>>@c: SUGGEST[g:g1]: third longer<<}.";
    const comments = scanTokens(content).filter((t): t is CommentToken => t.type === "comment");
    const unticked = new Set([comments[1].id]);
    const { edits } = suggestionGroupEdits(content, "g1", "accept", "keep-discussion", unticked);
    let after = content;
    for (const edit of [...edits].reverse()) {
      after = after.slice(0, edit.from) + edit.insert + after.slice(edit.to);
    }

    const events = structuredSuggestionGroupDecisions(
      content,
      "g1",
      "accept",
      "apply",
      "Luis",
      "gui",
      unticked,
    );

    expect(events.map((event) => event.target.id)).toEqual([comments[0].id, comments[2].id]);
    expect(events.map((event) => after.slice(event.target.afterFrom, event.target.afterTo))).toEqual([
      "first",
      "third longer",
    ]);
  });

  test("of two identical competing members, the event names the ticked one", () => {
    const content = "A {==one==}{>>@a: SUGGEST[g:g1]: same<<}{>>@a: SUGGEST[g:g1]: same<<}.";
    const comments = scanTokens(content).filter((t): t is CommentToken => t.type === "comment");
    const unticked = new Set([comments[0].id]);

    const events = structuredSuggestionGroupDecisions(content, "g1", "accept", "apply", "Luis", "gui", unticked);

    expect(events.map((event) => event.target.id)).toEqual([comments[1].id]);
  });
});

describe("decision range rebasing", () => {
  test("later local typing and a server merge move the persisted result range", () => {
    const base = "Header\n{~~old~>new~~}\nnew\n";
    const token = suggestion("{~~old~>new~~}");
    const event = {
      ...inlineSuggestionDecision(token, "accept", "Luis", "gui"),
      target: {
        ...inlineSuggestionDecision(token, "accept", "Luis", "gui").target,
        beforeFrom: "Header\n".length,
        beforeTo: "Header\n".length + token.to,
        afterFrom: "Header\n".length,
        afterTo: "Header\nnew".length,
      },
      proposer: "Claude",
    };
    const immediate = "Header\nnew\nnew\n";
    const mine = "Local note\n" + immediate;
    const theirs = "Agent note\n" + base;
    const committed = "Agent note\n" + mine;
    const [locallyRebased] = rebaseDecisionEventsAfterChange([event], immediate, mine);

    const [rebased] = rebaseDecisionEventsForCommit(
      [locallyRebased],
      { base, mine, theirs, committed },
    );

    const expectedFrom = committed.indexOf("new");
    expect(rebased.target.afterFrom).toBe(expectedFrom);
    expect(rebased.target.afterTo).toBe(expectedFrom + 3);
    expect(committed.slice(rebased.target.afterFrom, rebased.target.afterTo)).toBe("new");
  });
});

describe("comments that leave without a decision (#108)", () => {
  const gone = (before: string, after: string, decided: DecisionEvent[] = []) =>
    undecidedRemovals(before, after, decided, "External edit", "cli").map((e) => [e.anchor || e.paragraph, e.comments?.map((c) => c.body)]);
  const THREAD = "The {==old mill==}{>>@Luis: Which one?<<}{>>@Claude: By the river.<<} closed.";

  test("a rewrite that drops a thread keeps the whole thread and what it was on", () => {
    expect(gone(`Intro.\n\n${THREAD}`, "Intro.\n\nThe mill by the river closed.")).toEqual([
      ["old mill", ["Which one?", "By the river."]],
    ]);
    const [event] = undecidedRemovals(THREAD, "The mill closed.", [], "External edit", "cli");
    expect([event.action, event.actor, isDecisionEvent(event)]).toEqual(["delete", "External edit", true]);
  });

  test("a comment on no text keeps its paragraph, and each thread is its own event", () => {
    expect(gone(`The mill{>>@Luis: Which one?<<} closed.\n\n${THREAD}`, "Gone.")).toEqual([
      ["The mill closed.", ["Which one?"]],
      ["old mill", ["Which one?", "By the river."]],
    ]);
  });

  test("only the comments that went are kept, not the rest of their thread", () => {
    expect(gone(THREAD, "The {==old mill==}{>>@Luis: Which one?<<} closed.")).toEqual([["old mill", ["By the river."]]]);
  });

  test("nothing is lost when a comment is reworded to what a later one says", () => {
    const text = (first: string) => `The {==mill==}{>>@Luis: ${first}<<} closed.\n\nIt opened in {==May==}{>>@Luis: Why?<<}.`;
    expect(undecidedRemovals(text("Cut?"), text("Why?"), [], "External edit", "cli")).toEqual([]);
    // That one goes in the same write: it alone is lost.
    const later = text("Why?").replace("{==May==}{>>@Luis: Why?<<}", "May");
    expect(undecidedRemovals(text("Cut?"), later, [], "External edit", "cli").map((event) => event.anchor)).toEqual(["May"]);
  });

  test("nothing is lost when a comment is moved, reworded in place, or its text is edited", () => {
    expect(gone(`${THREAD}\n\nEnd.`, `End.\n\n${THREAD}`)).toEqual([]);
    expect(gone(THREAD, THREAD.replace("Which one?", "Which mill?"))).toEqual([]);
    expect(gone(THREAD, THREAD.replace("old mill==", "older mill=="))).toEqual([]);
  });

  test("a new comment elsewhere, or another person's in its place, does not hide a lost one", () => {
    expect(gone(`${THREAD}\n\nSame.\n\nEnd.`, "The mill closed.\n\nSame.\n\nEnd{>>@Luis: Why?<<}.")).toEqual([
      ["old mill", ["Which one?", "By the river."]],
    ]);
    expect(gone("The mill{>>@Luis: Which one?<<}.", "The mill{>>@Claude: Cut this?<<}.")).toEqual([["The mill.", ["Which one?"]]]);
  });

  test("a comment added in a passage that was cut down is not the one that went with it", () => {
    const before = `The {==mill==}{>>@Luis: Which one?<<} closed in May. ${"It had two wheels and a pond. ".repeat(30)}End.`;
    expect(gone(before, "The mill closed in {==May==}{>>@Luis: When?<<}. End.")).toEqual([["mill", ["Which one?"]]]);
    const cut = `The mill closed.\n\n${"It had two wheels and a pond. ".repeat(30)}{>>@Luis: Cut this.<<}\n\nEnd.`;
    expect(gone(cut, "The mill closed{>>@Luis: In May?<<}.\n\nEnd.").map(([, said]) => said)).toEqual([["Cut this."]]);
  });

  test("of two threads that end with the same words, the one that went is kept whole", () => {
    const first = "The {==mill==}{>>@Luis: Fix typo<<}{>>@Claude: Done.<<} closed.";
    const second = "It {==reopened==}{>>@Luis: Reword<<}{>>@Claude: Done.<<} in May.";
    expect(gone(`${first}\n\n${second}`, `The mill closed.\n\n${second}`)).toEqual([["mill", ["Fix typo", "Done."]]]);
    expect(gone(`${first}\n\n${second}`, `${first}\n\nIt reopened.`)).toEqual([["reopened", ["Reword", "Done."]]]);
  });

  test("of two threads in one rewritten line that say the same, the one whose text went is the one kept", () => {
    const ask = "{>>@Luis: please suggest an edit<<}";
    const line = `The {==mill==}${ask} closed in {==May==}${ask}.`;
    expect(gone(line, `In the end the {==mill==}${ask} shut.`)).toEqual([["May", ["please suggest an edit"]]]);
    expect(gone(line, `In {==May==}${ask} it all shut.`)).toEqual([["mill", ["please suggest an edit"]]]);
    // One goes and another with the same words is added, in the same write.
    const [mill, may] = [`The {==mill==}${ask} closed.`, `It reopened in {==May==}${ask}.`];
    expect(gone(`${mill}\n\nIt reopened in May.`, `The mill closed.\n\n${may}`)).toEqual([["mill", ["please suggest an edit"]]]);
    // Within one line it reads as one comment that moved.
    expect(gone(`The {==mill==}${ask} closed in May.`, `The mill closed in {==May==}${ask}.`)).toEqual([]);
  });

  test("a write that resolves one thread and drops another that says the same keeps the dropped one", () => {
    const ask = "{>>@Luis: please suggest an edit<<}";
    const text = `The {==mill==}${ask} closed.\n\nIt {==reopened==}${ask} in May.`;
    const comments = scanTokens(text).filter((t): t is CommentToken => t.type === "comment");
    const resolved = threadResolveDecision(text, groupThreads(comments, text)[1], "Luis", "gui");
    expect(gone(text, "The mill closed.\n\nIt reopened in May.", [resolved])).toEqual([["mill", ["please suggest an edit"]]]);
    // Another write had taken out the resolved one by then.
    expect(gone(`The {==mill==}${ask} closed.\n\nIt reopened in May.`, "The mill closed.\n\nIt reopened in May.", [resolved])).toEqual([
      ["mill", ["please suggest an edit"]],
    ]);
    // Or its whole paragraph.
    expect(gone(`The {==mill==}${ask} closed.`, "The mill closed.", [resolved])).toEqual([["mill", ["please suggest an edit"]]]);
  });

  test("what the write's own decisions recorded is not recorded twice", () => {
    const comments = scanTokens(THREAD).filter((t): t is CommentToken => t.type === "comment");
    const thread = groupThreads(comments, THREAD)[0];
    const decided = threadResolveDecision(THREAD, thread, "Luis", "gui");
    expect(gone(THREAD, "The old mill closed.", [decided])).toEqual([]);
    // Nor when its words were changed in the same write, before it was resolved.
    expect(gone(THREAD.replace("old mill", "mill"), "The old mill closed.", [decided])).toEqual([]);
  });
});
