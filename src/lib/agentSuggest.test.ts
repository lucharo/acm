// `acm suggest --after | --edit | --direct` (lib/agentSuggest) and the decisions on
// inline markup (lib/agentEdits), as document in, document out.
import { describe, expect, test } from "bun:test";
import { addSuggestion, resolveSuggestion, threadsSummary, writeProblems } from "./agentEdits";
import { additionEdit, directEdit, gluedAdditionWarning, rewordEdits } from "./agentSuggest";
import { applyRangedEdits } from "./criticmarkup";

const add = (doc: string, span: string, text: string, group?: string) =>
  applyRangedEdits(doc, [additionEdit(doc, span, "claude", text, group)]);
const reword = (doc: string, phrase: string, wording: string) =>
  applyRangedEdits(doc, rewordEdits(doc, phrase, "claude", wording).edits);
const direct = (doc: string, span: string, text: string) => applyRangedEdits(doc, [directEdit(doc, span, text)]);

describe("adding text", () => {
  test.each([
    ["in a sentence", "The bed drains.\n", "drains", " slowly", "The bed drains{++ slowly++}.\n"],
    [
      "after a commented word, clear of its comment",
      "The {==bed==}{>>@luis: which?<<} drains.\n",
      "bed",
      " by the wall",
      "The {==bed==}{>>@luis: which?<<}{++ by the wall++} drains.\n",
    ],
    ["as a paragraph after the one named", "First one.\n\nLast.\n", "First", "\n\nNew one.", "First one.\n\n{++New one.++}\n\nLast.\n"],
    [
      "as a section, its own blank lines kept",
      "First.\n\nLast.\n",
      "Last",
      "\n\n## Tools\n\nA spade.\n",
      "First.\n\nLast.\n\n{++## Tools\n\nA spade.++}\n",
    ],
    ["as a paragraph after a whole list", "- one\n- two\n\nEnd.\n", "one", "\n\nThen.", "- one\n- two\n\n{++Then.++}\n\nEnd.\n"],
    ["as a paragraph after a whole loose list", "- one\n\n- two\n\nEnd.\n", "one", "\n\nThen.", "- one\n\n- two\n\n{++Then.++}\n\nEnd.\n"],
    ["after a span of two paragraphs", "First.\n\nSecond.\n\nEnd.\n", "First.\n\nSecond.", "\n\nThird.", "First.\n\nSecond.\n\n{++Third.++}\n\nEnd.\n"],
    ["before a heading right under the paragraph", "First.\n# Next\nOther.\n", "First", "\n\nThen.", "First.\n\n{++Then.++}\n\n# Next\nOther.\n"],
    ["as a paragraph after a code block", "```\nrun it\n```\n\nEnd.\n", "run", "\n\nThen.", "```\nrun it\n```\n\n{++Then.++}\n\nEnd.\n"],
    ["after a comment set off by a space", "The {==bed==} {>>@luis: which?<<} drains.\n", "bed", " here", "The {==bed==} {>>@luis: which?<<}{++ here++} drains.\n"],
    ["under a heading with text right below it", "# Bed\nText.\n", "Bed", "\n\nIntro.", "# Bed\n\n{++Intro.++}\n\nText.\n"],
    ["after a code span, when its words are named", "Use `tool` here.\n", "tool", " twice", "Use `tool`{++ twice++} here.\n"],
    ["on a line after a span that ends its line", "- grit\n- loam\n", "grit\n", "\n- sand", "- {==grit==}{>>@claude: ~acm1~SUGGEST: grit\\n- sand<<}\n- loam\n"],
    ["as a section that ends in a code block", "One.\n\n{==a==}{>>@luis: hm<<}\n", "One", "\n\nRun:\n```\nx\n```", "One.\n\n{++Run:\n```\nx\n```\n++}\n\n{==a==}{>>@luis: hm<<}\n"],
    ["as a code block alone", "One.\n\nTwo.\n", "One", "\n\n```\nx\n```", "One.\n\n{++\n```\nx\n```\n++}\n\nTwo.\n"],
    ["as a list that opens with a code block", "One.\n\nTwo.\n", "One", "\n\n- ~~~\n  x\n  ~~~", "One.\n\n{++\n- ~~~\n  x\n  ~~~\n++}\n\nTwo.\n"],
    ["after a code span that shows markup", "Use `{==demo==}` here.\n", "demo", " again", "Use `{==demo==}`{++ again++} here.\n"],
    ["after a code span that shows a commented span", "Use `{==demo==}{>>@a: hm<<}` here.\n", "demo", " again", "Use `{==demo==}{>>@a: hm<<}`{++ again++} here.\n"],
    ["in a file with Windows line endings", "One.\r\n\r\nTwo.\r\n", "One", "\n\nNew.", "One.\r\n\r\n{++New.++}\r\n\r\nTwo.\r\n"],
  ])("%s", (_, doc, span, text, expected) => {
    const out = add(doc, span, text);
    expect(out).toBe(expected);
    expect(writeProblems(doc, out)).toEqual([]);
  });

  test("a list item: accepting adds the line, rejecting leaves the list as it was", () => {
    const doc = "- compost\n- grit\n- loam\n";
    const out = add(doc, "grit", "\n- sand");
    expect(writeProblems(doc, out)).toEqual([]);
    expect(resolveSuggestion(out, "sand", "accept")).toBe("- compost\n- grit\n- sand\n- loam\n");
    expect(resolveSuggestion(out, "sand", "reject")).toBe(doc);
  });

  test("a list item after a commented one joins its thread, so the comment stays", () => {
    const doc = "- {==grit==}{>>@luis: and sand?<<}\n- loam\n";
    const out = add(doc, "grit", "\n- sand");
    expect(threadsSummary(out).map((t) => [t.count, t.applicable])).toEqual([[2, true]]);
    expect(resolveSuggestion(out, "sand", "accept")).toBe("- {==grit\n- sand==}{>>@luis: and sand?<<}\n- loam\n");
  });

  test("in a group, it is applied with the group's other edits", () => {
    const doc = "I went the shop.\n";
    const out = add(doc, "went", " to", "typos");
    expect(out).toBe("I {==went==}{>>@claude: SUGGEST[g:typos]: went to<<} the shop.\n");
  });

  test("a grouped code block on a commented paragraph can be accepted, and the comment stays", () => {
    const out = add("{==One.==}{>>@luis: note<<}\n\nNext.\n", "One.", "\n\nRun:\n```\nx\n```", "g");
    const accepted = resolveSuggestion(out, "Run", "accept");
    expect(accepted).toContain("```\nx\n```\n{>>@luis: note<<}");
    expect(threadsSummary(accepted)).toHaveLength(1);
    const reworded = resolveSuggestion(reword(out, "Run", "One.\n\nRun:\n```\ny\n```"), "Run", "accept");
    expect(reworded).toContain("```\ny\n```\n{>>@luis: note<<}");
  });

  test("a grouped block after a list goes on its last item alone", () => {
    const doc = "- one\n\n- two\n\nEnd.\n";
    const out = add(doc, "one", "\n\nThen.", "g");
    expect(out).toContain("- one\n\n- {==two==}");
    expect(resolveSuggestion(out, "Then", "accept")).toBe("- one\n\n- two\n\nThen.\n\nEnd.\n");
  });

  test("a grouped block under a heading stays apart from the text below it", () => {
    const doc = "# Bed\nText.\n";
    const out = add(doc, "Bed", "\n\nIntro.", "g");
    expect(resolveSuggestion(out, "Intro", "accept")).toBe("# Bed\n\nIntro.\n\nText.\n");
    expect(resolveSuggestion(out, "Intro", "reject")).toBe(doc);
  });

  test.each([
    ["a span in a code block", "```\nrun it\n```\n", "run", " x", "inside a code block"],
    ["a code block with no end above a comment", "One.\n\n{==a==}{>>@luis: hm<<}\n", "One", "\n\nRun:\n```\nx", "never closes it"],
    ["a block after an unclosed code block", "```\nrun", "run", "\n\nThen.", "inside a code block"],
    ["an example of markup in a code block", "```\n{==demo==}\n```\n", "demo", " x", "inside a code block"],
    ["a span that ends an unclosed code block", "```\nrun", "run", " x", "inside a code block"],
    ["a span that is not there", "One.\n", "Two", " x", "occurs 0 times"],
    ["a span that is there twice", "One, One.\n", "One", " x", "occurs 2 times"],
    ["a span only in a comment", "A {==b==}{>>@luis: grit<<}.\n", "grit", " x", "occurs 0 times"],
    ["a span only in a pending suggestion", "A {++grit++}.\n", "grit", " x", "occurs 0 times"],
    ["the middle of a commented span", "A {==wet bed==}{>>@luis: hm<<}.\n", "wet", " x", "would break the comment"],
    ["a line that ends in a pending suggestion", "- grit{++ y++}\n- loam\n", "grit", "\n- x", "has markup or code in it"],
    ["line breaks further in", "One.\n", "One", " a\nb", "has line breaks in it"],
    ["markup in the text", "One.\n", "One", " {++x++}", "CriticMarkup delimiters"],
    ["no text", "One.\n", "One", "\n\n", "no text to add"],
  ])("refuses %s", (_, doc, span, text, message) => {
    expect(() => additionEdit(doc, span, "claude", text)).toThrow(message);
  });

  test("warns when it runs into the word before or after it", () => {
    const warn = (doc: string, span: string, text: string, group?: string) => gluedAdditionWarning(doc, span, text, additionEdit(doc, span, "claude", text, group));
    expect(warn("The bed drains.", "bed", "by")).toContain("the word before it");
    expect(warn("The bed drains.", "bed ", "often")).toContain("the word after it");
    expect(warn("The bed drains.", "bed", "by", "g")).toContain("the word before it");
    expect(warn("The {==bed==}{>>@luis: hm<<} drains.", "bed", "by")).toContain("the word before it");
    expect(warn("The bed drains.", "bed", " often")).toBeNull();
  });
});

describe("rewording a pending suggestion", () => {
  test("an added block with a reply on it may become several paragraphs, and keeps the reply", () => {
    const doc = "One.\n\n{++Two.++}{>>@luis: more detail<<}\n";
    expect(reword(doc, "Two", "## Two\n\nMore.")).toBe("One.\n\n{++## Two\n\nMore.++}{>>@luis: more detail<<}\n");
  });

  test("changes the card in place, keeping its group and the thread", () => {
    const doc = "A {==wet==}{>>@claude: SUGGEST[g:x]: sodden<<}{>>@luis: too strong<<} bed.";
    expect(reword(doc, "sodden", "damp")).toBe("A {==wet==}{>>@claude: SUGGEST[g:x]: damp<<}{>>@luis: too strong<<} bed.");
    expect(rewordEdits(doc, "sodden", "claude", "damp").lastWord).toBe("luis");
  });

  test("moves the card below an edit request made since, which it then answers", () => {
    const doc = "A {==wet==}{>>@claude: SUGGEST: sodden<<}{>>@luis: please suggest an edit<<} bed.";
    const out = reword(doc, "sodden", "damp");
    expect(out).toBe("A {==wet==}{>>@luis: please suggest an edit<<}{>>@claude: SUGGEST: damp<<} bed.");
    expect(threadsSummary(out, new Set(), "luis").map((t) => [t.editRequested, t.awaitingAgent])).toEqual([[false, false]]);
  });

  test.each([
    ["an inline addition", "The bed{++ often++} drains.", "often", " slowly", "The bed{++ slowly++} drains."],
    ["the new side of a replacement", "The {~~bed~>plot~~} drains.", "plot", "border", "The {~~bed~>border~~} drains."],
    ["a section on its own lines", "One.\n\n{++Two.++}\n", "Two", "## Two\n\nMore.", "One.\n\n{++## Two\n\nMore.++}\n"],
    ["a block that starts with an indent", "One.\n\n{++Two.++}\n", "Two", "    code\n", "One.\n\n{++    code++}\n"],
  ])("%s", (_, doc, phrase, wording, expected) => {
    expect(reword(doc, phrase, wording)).toBe(expected);
  });

  test.each([
    ["someone else's", "A {==wet==}{>>@luis: SUGGEST: sodden<<}.", "sodden", "damp", "@luis's, not @claude's"],
    ["a deletion", "A {--wet--} bed.", "wet", "damp", "no wording to change"],
    ["to nothing", "A{++ wet++} bed.", "wet", " ", "acm reject"],
    ["to two paragraphs in a sentence", "A{++ wet++} bed.", "wet", "a\n\nb", "can't go in this suggestion"],
  ])("refuses to reword %s", (_, doc, phrase, wording, message) => {
    expect(() => rewordEdits(doc, phrase, "claude", wording)).toThrow(message);
  });
});

test("spaces around the author's name do not make a card someone else's", () => {
  const doc = "A {==wet==}{>>@claude: SUGGEST: damp<<}.";
  expect(rewordEdits(doc, "damp", " claude ", "moist").edits[0].insert).toBe("{>>@claude: SUGGEST: moist<<}");
  expect(rewordEdits(doc, "damp", " claude ", "moist").lastWord).toBeNull();
});

test("a reworded section that ends in a code block keeps it closed", () => {
  const out = applyRangedEdits("One.\n\n{++Old++}\n\n{==a==}{>>@luis: hm<<}\n", rewordEdits("One.\n\n{++Old++}\n\n{==a==}{>>@luis: hm<<}\n", "Old", "claude", "Run:\n```\nx\n```").edits);
  expect(out).toBe("One.\n\n{++Run:\n```\nx\n```\n++}\n\n{==a==}{>>@luis: hm<<}\n");
});

test("a backtick that would pair with one further on is refused", () => {
  const doc = "A{++ old++} {==wet==}{>>@luis: hm<<} `tail`.";
  expect(() => reword(doc, "old", " `")).toThrow("inside a code block");
  expect(reword(doc, "old", " `new`")).toBe("A{++ `new`++} {==wet==}{>>@luis: hm<<} `tail`.");
});

describe("withdrawing or accepting inline markup", () => {
  const DOC = "The bed{++ often++} drains {--very --}slowly by the {~~wall~>fence~~}.";
  test.each([
    ["often", "reject", "The bed drains {--very --}slowly by the {~~wall~>fence~~}."],
    ["very", "accept", "The bed{++ often++} drains slowly by the {~~wall~>fence~~}."],
    ["fence", "reject", "The bed{++ often++} drains {--very --}slowly by the wall."],
  ] as const)("%s, %s", (phrase, mode, expected) => {
    expect(resolveSuggestion(DOC, phrase, mode)).toBe(expected);
  });

  test("the #id of a comment on an addition names the addition", () => {
    const doc = "The bed{++ often++}{>>@luis: is that so?<<} drains.";
    expect(resolveSuggestion(doc, `#${threadsSummary(doc)[0].id}`, "reject")).toBe("The bed{>>@luis: is that so?<<} drains.");
  });

  test("an example in a code span is never decided, by its words or by an #id", () => {
    const doc = "Write `{++demo++}{>>@luis: note<<}` for an addition.";
    expect(() => resolveSuggestion(doc, "demo", "reject")).toThrow("matched 0 suggestions");
    expect(() => resolveSuggestion(doc, `#${threadsSummary(doc)[0].id}`, "reject")).toThrow("matched 0 suggestions");
  });

  test("an example card in a code span is refused too", () => {
    expect(() => resolveSuggestion("Write `{==wet==}{>>@claude: SUGGEST: damp<<}`.", "damp", "accept")).toThrow("matched 0 suggestions");
  });

  test("accepting words that would join the marker of the comment around them is refused", () => {
    const doc = "A {=={~~wet~>pair {~~}==}{>>@luis: note<<} bed.";
    expect(() => resolveSuggestion(doc, "pair", "accept")).toThrow("break");
    expect(resolveSuggestion(doc, "pair", "reject")).toBe("A {==wet==}{>>@luis: note<<} bed.");
  });

  test("accepting a card that quotes the request it answers takes the request out", () => {
    const request = "{>>@luis: please suggest an edit<<}";
    const doc = addSuggestion("A wet.", "wet", "claude", `\`${request}\``).replace("==}", `==}${request}`);
    expect(resolveSuggestion(doc, "`{>>@luis", "accept")).toBe(`A \`${request}\`.`);
  });

  test("accepting text that opens a code block over a comment is refused", () => {
    const doc = "One.\n\n{++```\nx++}\n\n{==a==}{>>@luis: hm<<}\n";
    expect(() => resolveSuggestion(doc, "x", "accept")).toThrow("inside a code block");
  });

  test("accepting a card whose code block would swallow the reply it keeps is refused", () => {
    const doc = "A {==bed==}{>>@claude: ~acm1~SUGGEST: bed\\n\\n```\\nx<<}{>>@luis: hm<<}\n";
    expect(() => resolveSuggestion(doc, "x", "accept")).toThrow("inside a code block");
  });

  test("a card that proposes its own span as an example in code can be accepted", () => {
    const doc = addSuggestion("A wet.", "wet", "claude", "`{==wet==}`");
    expect(resolveSuggestion(doc, "wet", "accept")).toBe("A `{==wet==}`.");
  });

  test("a card that quotes the reply after it can be accepted, and the reply stays", () => {
    const doc = addSuggestion("A wet.", "wet", "claude", "`{>>@luis: note<<}`").replace("<<}.", "<<}{>>@luis: note<<}.");
    expect(resolveSuggestion(doc, "`{>>@luis", "accept")).toContain("`{>>@luis: note<<}`");
  });

  test("a phrase in both a card and an inline addition is refused", () => {
    const doc = "A {==wet==}{>>@claude: SUGGEST: damp<<} bed{++ and damp++}.";
    expect(() => resolveSuggestion(doc, "damp", "reject")).toThrow("matched 2 suggestions");
  });
});

describe("a direct change", () => {
  test("swaps a picture's path and keeps the comment on the picture", () => {
    const doc = "{==![Bed](old.png)==}{>>@luis: use the new one<<}\n";
    expect(direct(doc, "old.png", "new.png")).toBe("{==![Bed](new.png)==}{>>@luis: use the new one<<}\n");
  });

  test.each([
    ["text in a pending suggestion", "A {++wet++} bed.", "wet", "dry", "occurs 0 times"],
    ["all of a commented span, with nothing", "A {==wet==}{>>@luis: hm<<} bed.", "wet", "", "resolve its thread first"],
    ["so that a comment swaps places with its quoted twin", "Use `start {>>@luis: note<<}` and {>>@luis: note<<} tail`.", "start", "start`", "inside a code block"],
    ["when it is all that separates two threads", "{>>@luis: one<<} gap {>>@claude: two<<}", " gap ", "", "keeps a comment apart"],
    ["when it is all that separates a comment from a suggestion", "The bed{++ often++} gap {>>@luis: note<<} drains.", " gap ", "", "keeps a comment apart"],
    ["when it is all that separates a note from a highlight", "{==wet==} gap {>>@luis: note<<}", "gap", "", "keeps a comment apart"],
    ["when what it names is only a gap", "A {==wet==}  {>>@claude: SUGGEST: damp<<} bed.", "  ", " very ", "is blank"],
    ["so that it closes the commented span early", "A {==wet=tail more==}{>>@luis: hm<<}", "tail", "=}", "break"],
    ["so that a comment below ends up in a code block", "Fence\n\nA {==wet==}{>>@luis: hm<<} bed.", "Fence", "```", "inside a code block"],
    ["so that it joins the comment's marker", "A {==wet==}{>>@luis: hm<<} bed.", "wet", "pair {", "break"],
    ["with markup", "A wet bed.", "wet", "{++dry++}", "CriticMarkup delimiters"],
  ])("refuses to change %s", (_, doc, span, text, message) => {
    expect(() => directEdit(doc, span, text)).toThrow(message);
  });
});
