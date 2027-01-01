import { describe, expect, test } from "bun:test";

import { applyRangedEdits, groupThreads, resolveAnchorEdit, scanTokens, spanCommentEdit, suggestionGroupEdits, suggestionThreadEdit } from "./criticmarkup";
import {
  deleteFromGroup,
  keepGroupTalk,
  groupTalk,
  groupThread,
  groupTitle,
  noteGroupId,
  noteGroupMembers,
  noteGroupResolveEdits,
  noteText,
  threadEditRequested,
  withNoteGroup,
} from "./commentGroups";
import { isComment } from "./types";
import { addAnchoredComment } from "./agentEdits";
import { combinePlans } from "./agentRound";
import { commentDeletion, structuredSuggestionDecision, structuredSuggestionGroupDecisions, threadResolveDecision, undecidedRemovals } from "./decision";

const FACTS =
  "Some {==fact one==}{>>@claude: NOTE[g:facts]: Source A.<<} and " +
  "{==fact two==}{>>@claude: NOTE[g:facts]: Source B.<<}{>>@Luis: thanks<<} and " +
  "{==other==}{>>@claude: plain note<<} end.";

function threadsOf(content: string) {
  return groupThreads(scanTokens(content).filter(isComment), content);
}

describe("note group tags", () => {
  test("reads the group id and the note text, and round-trips an edit", () => {
    expect([noteGroupId("NOTE[g:facts]: Source A."), noteText("NOTE[g:facts]: Source A.")]).toEqual([
      "facts",
      "Source A.",
    ]);
    expect(withNoteGroup("facts", "Source C.")).toBe("NOTE[g:facts]: Source C.");
  });

  test("leaves untagged and SUGGEST bodies alone", () => {
    expect([
      noteGroupId("plain note"),
      noteGroupId("SUGGEST[g:facts]: new"),
      noteText("plain note"),
      withNoteGroup(null, "plain note"),
    ]).toEqual([null, null, "plain note", "plain note"]);
  });
});

describe("what is said about a whole group (#97)", () => {
  const edits =
    "{==plot==}{>>@claude: SUGGEST[g:one-name]: garden<<} and " +
    "{==patch==}{>>@claude: SUGGEST[g:one-name]: garden<<}{>>@claude: NOTE[g:one-name]: Four names.<<}{>>@Luis: only here<<}";

  test("is a tagged note beside one of its edits, and no member of its own", () => {
    expect(groupTalk(threadsOf(edits), "one-name").map((c) => noteText(c.body))).toEqual(["Four names."]);
    expect(noteGroupMembers(edits).size).toBe(0);
  });

  test("in a group of notes, is what follows a note in its thread", () => {
    const notes = FACTS.replace("thanks<<}", "thanks<<}{>>@Luis: NOTE[g:facts]: Are these all public?<<}");
    expect(groupTalk(threadsOf(notes), "facts").map((c) => noteText(c.body))).toEqual(["Are these all public?"]);
  });

  test("goes on in the thread that holds it, else in the group's first", () => {
    const [first, second] = threadsOf(edits);
    expect(groupThread([first, second], "one-name")).toBe(second);
    expect(groupThread([first], "one-name")).toBe(first);
    expect(groupThread([first, second], "other")).toBeNull();
  });

  test("its heading is the group's id in words", () => {
    expect(["one-name", "typos", "--"].map(groupTitle)).toEqual(["One name", "Typos", "--"]);
  });
});

describe("keepGroupTalk (#97)", () => {
  const EDIT = (word: string) => `{==${word}==}{>>@claude: SUGGEST[g:x]: new ${word}<<}`;
  const WHY = "{>>@claude: NOTE[g:x]: why<<}{>>@Luis: NOTE[g:x]: fine<<}";
  const decide = (content: string, phrase: string, discussion: "keep-discussion" | "resolve-thread") => {
    const comment = scanTokens(content).filter(isComment).find((c) => c.body.includes(phrase))!;
    const event = structuredSuggestionDecision(content, comment, "accept", discussion === "resolve-thread" ? "apply-resolve" : "accept", "Luis", "gui")!;
    const [kept] = keepGroupTalk(content, [{ edits: [suggestionThreadEdit(content, comment, "accept", discussion)!], events: [event] }]);
    const after = applyRangedEdits(content, kept.edits);
    const { afterFrom, afterTo } = kept.events[0].target;
    expect(after.slice(afterFrom, afterTo)).toBe(event.resultingText!); // the decision says where its result is
    return after;
  };

  test.each(["keep-discussion", "resolve-thread"] as const)("deciding the edit that holds it alone moves it on (%s)", (discussion) => {
    expect(decide(`One ${EDIT("a")}${WHY} and ${EDIT("b")}.`, "new a", discussion)).toBe(`One new a and ${EDIT("b")}${WHY}.`);
  });

  test("what moved to another paragraph is not recorded as removed, and what really went is", () => {
    const content = `One ${EDIT("a")}${WHY}.\n\nIn between nothing changes.\n\nThen ${EDIT("b")}.`;
    const comment = scanTokens(content).filter(isComment)[0];
    const event = structuredSuggestionDecision(content, comment, "accept", "apply-resolve", "Luis", "gui")!;
    const [kept] = keepGroupTalk(content, [{ edits: [suggestionThreadEdit(content, comment, "accept", "resolve-thread")!], events: [event] }]);
    const after = applyRangedEdits(content, kept.edits);
    const removed = (text: string) => undecidedRemovals(content, text, kept.events, "Luis", "gui").flatMap((e) => e.comments!.map((c) => noteText(c.body)));
    expect(after).toContain(`${EDIT("b")}${WHY}`);
    expect(removed(after)).toEqual([]);
    expect(removed(after.replace(WHY, ""))).toEqual(["why", "fine"]);
  });

  test("what was said on that edit alone stays there", () => {
    const own = "{>>@Luis: only this one<<}";
    expect(decide(`One ${EDIT("a")}${WHY}${own} and ${EDIT("b")}.`, "new a", "keep-discussion")).toBe(
      `One {==new a==}${own} and ${EDIT("b")}${WHY}.`,
    );
  });

  test("with no other edit of the group open it goes as the decision says", () => {
    expect(decide(`One ${EDIT("a")}${WHY}.`, "new a", "resolve-thread")).toBe("One new a.");
  });

  test("another edit of the group in the same thread keeps it", () => {
    const content = `One {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: SUGGEST[g:x]: c<<}${WHY} and ${EDIT("d")}.`;
    expect(decide(content, "SUGGEST[g:x]: b", "keep-discussion")).toBe(`One {==b==}{>>@claude: SUGGEST[g:x]: c<<}${WHY} and ${EDIT("d")}.`);
  });

  test("two decided in one write hand it to a third, or keep it", () => {
    const plan = (content: string, word: string) => {
      const comment = scanTokens(content).filter(isComment).find((c) => c.body.endsWith(`new ${word}`))!;
      return {
        edits: [suggestionThreadEdit(content, comment, "accept", "keep-discussion")!],
        events: [structuredSuggestionDecision(content, comment, "accept", "accept", "Luis", "cli")!],
      };
    };
    const both = (content: string) => combinePlans(content, keepGroupTalk(content, [plan(content, "a"), plan(content, "b")]));
    const three = both(`${EDIT("a")}${WHY} ${EDIT("b")} ${EDIT("c")}.`);
    expect([three.conflicts, three.content]).toEqual([[], `new a new b ${EDIT("c")}${WHY}.`]);
    expect(three.events.map(({ target }) => three.content.slice(target.afterFrom, target.afterTo))).toEqual(["new a", "new b"]);
    const two = both(`${EDIT("a")}${WHY} ${EDIT("b")}.`);
    expect([two.conflicts, two.content]).toEqual([[], `{==new a==}${WHY} new b.`]);
  });

  test("a thread that keeps another of the group's edits takes it, though one there is decided", () => {
    const content = `One ${EDIT("a")}${WHY} and {==b==}{>>@claude: SUGGEST[g:x]: c<<}{>>@claude: SUGGEST[g:x]: d<<}.`;
    const edits = suggestionGroupEdits(content, "x", "accept", "keep-discussion").edits;
    const events = structuredSuggestionGroupDecisions(content, "x", "accept", "accept", "Luis", "gui");
    const [kept] = keepGroupTalk(content, [{ edits, events }]);
    const after = applyRangedEdits(content, kept.edits);
    expect(after).toBe(`One new a and {==c==}{>>@claude: SUGGEST[g:x]: d<<}${WHY}.`);
    expect(kept.events.map(({ target }) => after.slice(target.afterFrom, target.afterTo))).toEqual(["new a", "c"]);
  });

  test("one whose edit is reworded in the same write takes it, and an example in code never does", () => {
    const content = `One ${EDIT("a")}${WHY} and ${EDIT("b")}.`;
    const [first, second] = groupThreads(scanTokens(content).filter(isComment), content);
    const reworded = "{>>@claude: SUGGEST[g:x]: newer b<<}";
    const plan = (edit: { from: number; to: number; insert: string }) => ({ edits: [edit], events: [] });
    const resolved = plan({ from: first.from - "{==a==}".length, to: first.to, insert: "a" });
    const kept = keepGroupTalk(content, [resolved, plan({ from: second.from, to: second.to, insert: reworded })]);
    const all = kept.flatMap(({ edits }) => edits).sort((a, b) => a.from - b.from);
    expect(applyRangedEdits(content, all)).toBe(`One a and {==b==}${reworded}${WHY}.`);

    const example = `\n\n\`\`\`\n${EDIT("c")}\n\`\`\`\n`;
    expect(decide(`One ${EDIT("a")}${WHY}.${example}`, "new a", "resolve-thread")).toBe(`One new a.${example}`);
  });

  test.each([["an edit", EDIT("b")], ["a note", "{==b==}{>>@claude: NOTE[g:x]: check<<}"]])("%s the same write adds to the group takes it when the old ones all go", (_, added) => {
    const content = `One ${EDIT("a")}${WHY} and b.`;
    const [first] = groupThreads(scanTokens(content).filter(isComment), content);
    const at = content.lastIndexOf("b.");
    const plan = (edit: { from: number; to: number; insert: string }) => ({ edits: [edit], events: [] });
    const kept = keepGroupTalk(content, [plan({ from: first.from - "{==a==}".length, to: first.to, insert: "a" }), plan({ from: at, to: at + 1, insert: added })]);
    const all = kept.flatMap(({ edits }) => edits).sort((a, b) => a.from - b.from);
    expect(applyRangedEdits(content, all)).toBe(`One a and ${added}${WHY}.`);
  });

  test("one a new comment moves along takes it, and the new comment stays apart", () => {
    const note = "{>>@claude: NOTE[g:x]: too<<}";
    const content = `One ${EDIT("a")}${WHY} and b${note}.`;
    const [first] = groupThreads(scanTokens(content).filter(isComment), content);
    const at = content.indexOf(`b${note}`);
    const plan = (edit: { from: number; to: number; insert: string; threadEnd?: number }) => ({ edits: [edit], events: [] });
    const comment = spanCommentEdit(content, at, at + 1, "{>>@claude: new<<}");
    const kept = keepGroupTalk(content, [plan({ from: first.from - "{==a==}".length, to: first.to, insert: "a" }), plan(comment)]);
    const all = kept.flatMap(({ edits }) => edits).sort((a, b) => a.from - b.from);
    expect(applyRangedEdits(content, all)).toBe(`One a and ${note}${WHY}{==b==}{>>@claude: new<<}.`);
  });

  test.each([["said before", WHY], ["nothing said yet", ""]])("a reply to the group written with it goes along, %s", (_, why) => {
    const own = "{>>@Luis: only this one<<}";
    const reply = "{>>@claude: NOTE[g:x]: answer<<}";
    const content = `One ${EDIT("a")}${own}${why} and ${EDIT("b")}.`;
    const [thread] = groupThreads(scanTokens(content).filter(isComment), content);
    const comment = thread.comments[0];
    const accept = { edits: [suggestionThreadEdit(content, comment, "accept", "keep-discussion")!], events: [] };
    const kept = keepGroupTalk(content, [{ edits: [{ from: thread.to, to: thread.to, insert: reply }], events: [] }, accept]);
    expect(combinePlans(content, kept)).toMatchObject({ conflicts: [], content: `One {==new a==}${own} and ${EDIT("b")}${why}${reply}.` });
  });

  test("two decided that each hold some of it hand it all to one the same write adds", () => {
    const content = `One ${EDIT("a")}${WHY} and ${EDIT("b")}{>>@Sam: NOTE[g:x]: too<<} and c.`;
    const decided = groupThreads(scanTokens(content).filter(isComment), content).map(({ comments }) => ({
      edits: [suggestionThreadEdit(content, comments[0], "accept", "keep-discussion")!], events: [],
    }));
    const at = content.lastIndexOf("c.");
    const kept = keepGroupTalk(content, [...decided, { edits: [{ from: at, to: at + 1, insert: EDIT("c") }], events: [] }]);
    expect(combinePlans(content, kept).content).toBe(`One new a and new b and ${EDIT("c")}${WHY}{>>@Sam: NOTE[g:x]: too<<}.`);
  });

  test("a new note right after the thread is no reply, and takes what was said", () => {
    const content = `One ${EDIT("a")}${WHY} and c.`;
    const [thread] = groupThreads(scanTokens(content).filter(isComment), content);
    const accept = { edits: [suggestionThreadEdit(content, thread.comments[0], "accept", "keep-discussion")!], events: [] };
    const note = { edits: [{ from: thread.to, to: thread.to + 4, insert: "{== and==}{>>@claude: NOTE[g:x]: and?<<}" }], events: [] };
    expect(combinePlans(content, keepGroupTalk(content, [accept, note])).content).toBe(`One new a{== and==}{>>@claude: NOTE[g:x]: and?<<}${WHY} c.`);
  });

  test("the same reply twice is written once, and the later one is left with nothing to do", () => {
    const content = `One ${EDIT("a")}${WHY} and ${EDIT("b")}.`;
    const [thread] = groupThreads(scanTokens(content).filter(isComment), content);
    const reply = { edits: [{ from: thread.to, to: thread.to, insert: "{>>@claude: NOTE[g:x]: answer<<}" }], events: [] };
    const accept = { edits: [suggestionThreadEdit(content, thread.comments[0], "accept", "keep-discussion")!], events: [] };
    const kept = keepGroupTalk(content, [reply, accept, reply]);
    expect(kept.map(({ edits }) => edits.length)).toEqual([1, 2, 0]);
    expect(combinePlans(content, kept).content).toBe(`One new a and ${EDIT("b")}${WHY}{>>@claude: NOTE[g:x]: answer<<}.`);
  });

  test("an example in the new wording that reads as what was said stays as it is", () => {
    const content = `One ${EDIT("a")}{>>@claude: NOTE[g:x]: why<<} and ${EDIT("b")}.`;
    const [thread] = groupThreads(scanTokens(content).filter(isComment), content);
    const insert = "`{>>@claude: NOTE[g:x]: why<<}`";
    const [kept] = keepGroupTalk(content, [{ edits: [{ from: thread.from - "{==a==}".length, to: thread.to, insert }], events: [] }]);
    expect(applyRangedEdits(content, kept.edits)).toBe(`One ${insert} and ${EDIT("b")}{>>@claude: NOTE[g:x]: why<<}.`);
  });

  test("an example of the group's tag in the new wording keeps nothing", () => {
    const content = `One ${EDIT("a")}${WHY} and ${EDIT("b")}.`;
    const [thread] = groupThreads(scanTokens(content).filter(isComment), content);
    const example = "`{>>@claude: SUGGEST[g:x]: y<<}`";
    const [kept] = keepGroupTalk(content, [{ edits: [{ from: thread.from - "{==a==}".length, to: thread.to, insert: example }], events: [] }]);
    expect(applyRangedEdits(content, kept.edits)).toBe(`One ${example} and ${EDIT("b")}${WHY}.`);
  });

  test("a note in an example in code is no member", () => {
    const note = "{==a==}{>>@claude: NOTE[g:x]: why<<}";
    expect(noteGroupMembers(`One ${note}.\n\n\`\`\`\n${note}\n\`\`\`\n`).get("x")).toHaveLength(1);
  });

  test("resolving a group's first note leaves the answers with the next one", () => {
    const content = "First {==a==}{>>@claude: NOTE[g:x]: one<<}{>>@Luis: NOTE[g:x]: to all<<} {==b==}{>>@claude: NOTE[g:x]: two<<}";
    const second = scanTokens(content).filter(isComment)[2].id;
    const { edits, threads } = noteGroupResolveEdits(content, "x", new Set([second]));
    const events = threads.map((thread) => threadResolveDecision(content, thread, "Luis", "gui"));
    const [kept] = keepGroupTalk(content, [{ edits, events }]);
    expect(kept.events[0].comments?.map((c) => c.body)).toEqual(["NOTE[g:x]: one"]); // the answer did not go
    expect(applyRangedEdits(content, kept.edits)).toBe("First a {==b==}{>>@claude: NOTE[g:x]: two<<}{>>@Luis: NOTE[g:x]: to all<<}");
  });
});

test("what two decided edits leave to one note reads in the order it was said", () => {
  const content =
    "A {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: NOTE[g:x]: The reason.<<} and {==c==}{>>@claude: SUGGEST[g:x]: d<<}{>>@Sam: NOTE[g:x]: Yes.<<} and {==e==}{>>@claude: NOTE[g:x]: This one too.<<}.";
  const { edits } = suggestionGroupEdits(content, "x", "accept", "resolve-thread");
  const [kept] = keepGroupTalk(content, [{ edits, events: [] }]);
  const after = applyRangedEdits(content, kept.edits);
  expect(after.indexOf("The reason.")).toBeGreaterThan(after.indexOf("This one too."));
  expect(after.indexOf("Yes.")).toBeGreaterThan(after.indexOf("The reason."));
});

test("deleting a thread's last edit of a group moves on what it says about the group, and nothing else does", () => {
  const content =
    "A {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: NOTE[g:x]: The reason.<<}{>>@Sam: Only here.<<} and {==c==}{>>@claude: SUGGEST[g:x]: d<<}.";
  const said = scanTokens(content).filter(isComment);
  const after = (i: number) => {
    const { edits, event } = deleteFromGroup(content, commentDeletion(content, said[i], "Sam", "gui"));
    return [applyRangedEdits(content, edits), event.comments?.length];
  };
  expect(after(0)).toEqual(["A {==a==}{>>@Sam: Only here.<<} and {==c==}{>>@claude: SUGGEST[g:x]: d<<}{>>@claude: NOTE[g:x]: The reason.<<}.", 1]);
  expect(after(1)[0]).toBe(content.replace("{>>@claude: NOTE[g:x]: The reason.<<}", ""));
});

test("nor does a highlight stay where only the group was talked about", () => {
  const content = "A {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: NOTE[g:x]: The reason.<<} and {==c==}{>>@claude: SUGGEST[g:x]: d<<}.";
  const { edits } = deleteFromGroup(content, commentDeletion(content, scanTokens(content).filter(isComment)[0], "Sam", "gui"));
  expect(applyRangedEdits(content, edits)).toBe("A a and {==c==}{>>@claude: SUGGEST[g:x]: d<<}{>>@claude: NOTE[g:x]: The reason.<<}.");
});

test("an example in code of an edit of the group takes nothing in", () => {
  const content = "A {==a==}{>>@claude: SUGGEST[g:x]: b<<}{>>@claude: NOTE[g:x]: The reason.<<} and z.";
  const first = scanTokens(content).filter(isComment);
  const plans = [
    { edits: [resolveAnchorEdit(content, first[0].from, first[1].to)], events: [] },
    { edits: [{ from: content.length - 2, to: content.length - 1, insert: "`{>>@claude: SUGGEST[g:x]: b<<}` {>>@Sam: See.<<}" }], events: [] },
  ];
  expect(applyRangedEdits(content, keepGroupTalk(content, plans).flatMap((plan) => plan.edits))).not.toContain("The reason.");
});

describe("noteGroupMembers", () => {
  test("lists each grouped note thread once, in document order, with its span", () => {
    const members = noteGroupMembers(FACTS);

    expect([...members.keys()]).toEqual(["facts"]);
    expect(
      members.get("facts")!.map((m) => ({
        text: m.text,
        anchor: m.anchorText,
        span: FACTS.slice(m.anchorFrom, m.anchorTo),
      })),
    ).toEqual([
      { text: "Source A.", anchor: "fact one", span: "fact one" },
      { text: "Source B.", anchor: "fact two", span: "fact two" },
    ]);
  });
});

describe("notes written by acm comment --group", () => {
  test("join the group the GUI lists", () => {
    let doc = "One claim here. Another claim there.";
    doc = addAnchoredComment(doc, "One claim", "claude", "Source A.", "facts");
    doc = addAnchoredComment(doc, "Another claim", "claude", "Source B.", "facts");

    expect(noteGroupMembers(doc).get("facts")!.map((m) => [m.anchorText, m.text])).toEqual([
      ["One claim", "Source A."],
      ["Another claim", "Source B."],
    ]);
  });
});

describe("noteGroupResolveEdits", () => {
  test("strips every grouped thread with its replies and keeps the rest", () => {
    const { edits, threads, skipped } = noteGroupResolveEdits(FACTS, "facts");

    expect(applyRangedEdits(FACTS, edits)).toBe(
      "Some fact one and fact two and {==other==}{>>@claude: plain note<<} end.",
    );
    expect([threads.length, skipped]).toEqual([2, 0]);
  });

  test("resolves only the ticked notes and leaves the unticked thread open (#25)", () => {
    const sourceA = scanTokens(FACTS).find((t) => isComment(t) && t.body.endsWith("Source A."))!;

    const { edits, threads, skipped } = noteGroupResolveEdits(FACTS, "facts", new Set([sourceA.id]));

    expect(applyRangedEdits(FACTS, edits)).toBe(
      "Some {==fact one==}{>>@claude: NOTE[g:facts]: Source A.<<} and fact two and " +
        "{==other==}{>>@claude: plain note<<} end.",
    );
    expect([threads.length, skipped]).toEqual([1, 0]);
  });

  test("leaves a note beside one of the group's edits: it is about the group, and decided with it", () => {
    const content = "A {==one==}{>>@claude: NOTE[g:g1]: why<<}{>>@a: SUGGEST[g:g1]: first<<}.";

    expect(noteGroupResolveEdits(content, "g1")).toEqual({ edits: [], threads: [], skipped: 0 });
  });

  test("returns no edits for an unknown group", () => {
    expect(noteGroupResolveEdits(FACTS, "nope")).toEqual({ edits: [], threads: [], skipped: 0 });
  });
});

describe("threadEditRequested", () => {
  test("is true while an edit request has no SUGGEST after it", () => {
    const doc = "{==span==}{>>@claude: wordy<<}{>>@Luis: please suggest an edit<<}";
    expect(threadEditRequested(threadsOf(doc)[0])).toBe(true);
  });

  test("clears once an agent answers with a SUGGEST", () => {
    const doc =
      "{==span==}{>>@claude: wordy<<}{>>@Luis: please suggest an edit<<}{>>@claude: SUGGEST: tighter<<}";
    expect(threadEditRequested(threadsOf(doc)[0])).toBe(false);
  });

  test("applying the agent's SUGGEST fulfils the request and keeps the discussion", () => {
    const doc =
      "A {==wordy bit==}{>>@claude: tighten?<<}{>>@You: please suggest an edit<<}{>>@claude: SUGGEST: tight<<} end.";
    const suggest = scanTokens(doc).filter(isComment).at(-1)!;

    const edit = suggestionThreadEdit(doc, suggest, "accept", "keep-discussion")!;
    const after = applyRangedEdits(doc, [edit]);

    expect(after).toBe("A {==tight==}{>>@claude: tighten?<<} end.");
    expect(threadEditRequested(threadsOf(after)[0])).toBe(false);
  });

  test("applying an older SUGGEST keeps a request posted after it", () => {
    const doc =
      "A {==wordy bit==}{>>@claude: SUGGEST: tight<<}{>>@You: please suggest an edit<<} end.";
    const suggest = scanTokens(doc).filter(isComment)[0];

    const after = applyRangedEdits(doc, [suggestionThreadEdit(doc, suggest, "accept", "keep-discussion")!]);

    expect(after).toBe("A {==tight==}{>>@You: please suggest an edit<<} end.");
    expect(threadEditRequested(threadsOf(after)[0])).toBe(true);
  });

  test("rejecting the SUGGEST leaves the request standing for another try", () => {
    const doc =
      "A {==wordy bit==}{>>@claude: tighten?<<}{>>@You: please suggest an edit<<}{>>@claude: SUGGEST: tight<<} end.";
    const suggest = scanTokens(doc).filter(isComment).at(-1)!;

    const after = applyRangedEdits(doc, [suggestionThreadEdit(doc, suggest, "reject", "keep-discussion")!]);

    expect(threadEditRequested(threadsOf(after)[0])).toBe(true);
  });

  test("is false on an ordinary thread", () => {
    expect(threadEditRequested(threadsOf("{==span==}{>>@claude: wordy<<}")[0])).toBe(false);
  });
});
