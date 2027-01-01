import { describe, expect, test } from "bun:test";

import { mentionAt, mentionPeople, mentionSegments } from "./mentions";

const people = mentionPeople(["claude", "Ada Lovelace", "claude", null, "Sam", "Zoë"], ["codex"], "Sam");
/** The names offered for text with the caret at `|`, or null for no list. */
const offered = (text: string) => {
  const caret = text.indexOf("|");
  return mentionAt(text.replace("|", ""), caret, people)?.matches.map((p) => p.name) ?? null;
};

describe("mentionPeople", () => {
  test("lists listening agents, then each author once, without the person typing", () => {
    expect(people).toEqual([
      { name: "codex", listening: true },
      { name: "claude", listening: false },
      { name: "Ada Lovelace", listening: false },
      { name: "Zoë", listening: false },
    ]);
  });
});

describe("mentionAt", () => {
  test("a bare @ offers everyone, and typing narrows it by any word of a name", () => {
    expect(offered("heya @|")).toEqual(["codex", "claude", "Ada Lovelace", "Zoë"]);
    expect(offered("@C|")).toEqual(["codex", "claude"]);
    expect(offered("(@love|)")).toEqual(["Ada Lovelace"]);
    expect(offered("@ada l|")).toEqual(["Ada Lovelace"]);
    expect(offered("line\n@zoë|")).toEqual(["Zoë"]);
  });

  test("an address, an @ inside a word, a caret inside a word and an unknown name open nothing", () => {
    expect(["me@|", "me@c|", "a.b-@c|", "@c|laude", "@nobody|", "no at sign|", "|@claude"].map(offered)).toEqual([
      null, null, null, null, null, null, null,
    ]);
  });

  test("a finished name is not taken for the start of a longer one", () => {
    const pair = mentionPeople(["claude", "claude review"], [], "Sam");
    expect(mentionAt("@claude ", 8, pair)).toBeNull();
    expect(mentionAt("@claude r", 9, pair)?.matches.map((p) => p.name)).toEqual(["claude review"]);
  });
});

describe("mentionSegments", () => {
  const named = (text: string) =>
    mentionSegments(text, ["claude", "claude review", "Zoë"]).map((s) => (s.name ? `[${s.text}]` : s.text)).join("");

  test("a name that holds another name is one mark, and the text comes back whole", () => {
    const parts = mentionSegments("@Sam @work, hi @work", ["Sam @work", "work"]);
    expect(parts.map((p) => p.name)).toEqual(["Sam @work", null, "work"]);
    expect(parts.map((p) => p.text).join("")).toBe("@Sam @work, hi @work");
  });

  test("marks known names only where a name starts and ends, the longest first", () => {
    expect(named("@claude, ask @Zoë. (@claude review) @claude's")).toBe("[@claude], ask [@Zoë]. ([@claude review]) [@claude]'s");
    expect(named("me@claude @claude-review @claudes @nobody @claude - ok")).toBe(
      "me@claude @claude-review @claudes @nobody [@claude] - ok",
    );
  });
});
