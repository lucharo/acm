import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import CommentSidebar, { GroupPanel, groupCountLabel, groupPanelPlacement } from "./CommentSidebar";
import { useDocDerived } from "../hooks/useDocDerived";
import type { GroupNoteMember } from "../lib/commentGroups";
import { groupCards, scanTokens } from "../lib/criticmarkup";
import type { SuggestionGroupMember } from "../lib/criticmarkup";
import type { SidebarCard } from "../lib/types";

function renderSidebar(
  cards: SidebarCard[],
  richPreview = true,
  seenIds = new Set<string>(),
  showSeen = false,
  extra: Record<string, unknown> = {},
): string {
  return renderToStaticMarkup(sidebarElement(cards, { richPreview, seenIds, showSeen, ...extra }));
}

function sidebarElement(cards: SidebarCard[], extra: Record<string, unknown>) {
  const noop = () => {};
  return createElement(CommentSidebar as never, {
    view: null,
    cards,
    richPreview: true,
    activeId: null,
    seenIds: new Set<string>(),
    showSeen: false,
    unseenCount: 0,
    author: "Sam",
    onToggleSeen: noop,
    repositionKey: 0,
    replyTarget: null,
    onResolveThread: noop,
    onDeleteComment: noop,
    onReply: noop,
    onReplyAndSeen: noop,
    onSuggestEdit: noop,
    onAskAgent: noop,
    onApplySuggestion: noop,
    onApplyAndResolveSuggestion: noop,
    onRejectSuggestionEdit: noop,
    applicableSuggestionIds: new Set<string>(),
    groupOf: new Map(),
    groupTalkOf: new Map(),
    groupNotesOf: new Map(),
    groupMembersOf: new Map(),
    onGroupEdit: noop,
    onGroupApplyAndResolve: noop,
    onLocate: noop,
    onAcceptSuggestion: noop,
    onRejectSuggestion: noop,
    onFocusThread: noop,
    composerOpen: false,
    composerDraft: "",
    composerAnchored: false,
    onComposerDraftChange: noop,
    onPostComment: noop,
    onPostCommentSeen: noop,
    onCancelComposer: noop,
    ...extra,
  } as never);
}

describe("comment composer rail", () => {
  test("shows the multiline composer in an otherwise empty rail", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(CommentSidebar as never, {
        view: null,
        cards: [],
        activeId: null,
        seenIds: new Set<string>(),
        showSeen: false,
        unseenCount: 0,
        onToggleSeen: noop,
        repositionKey: 0,
        replyTarget: null,
        onResolveThread: noop,
        onDeleteComment: noop,
        onReply: noop,
        onReplyAndSeen: noop,
        onSuggestEdit: noop,
        onAskAgent: noop,
        onApplySuggestion: noop,
        onApplyAndResolveSuggestion: noop,
        onRejectSuggestionEdit: noop,
        applicableSuggestionIds: new Set<string>(),
        groupOf: new Map(),
        groupTalkOf: new Map(),
        groupNotesOf: new Map(),
        groupMembersOf: new Map(),
        onGroupEdit: noop,
        onGroupApplyAndResolve: noop,
        onLocate: noop,
        onAcceptSuggestion: noop,
        onRejectSuggestion: noop,
        onFocusThread: noop,
        composerOpen: true,
        composerKind: "comment",
        composerDraft: "first line\n\nsecond line",
        composerAnchored: true,
        onComposerDraftChange: noop,
        onPostComment: noop,
        onPostCommentSeen: noop,
        onCancelComposer: noop,
      } as never),
    );

    expect(html).toContain('aria-label="Comment on selection"');
    expect(html).toContain("first line\n\nsecond line");
    expect(html).not.toContain("No unseen comments.");
  });

  test("renders the selected-text suggestion composer instead of a canned marker", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(CommentSidebar as never, {
        view: null,
        cards: [],
        richPreview: true,
        activeId: null,
        seenIds: new Set<string>(),
        showSeen: false,
        unseenCount: 0,
        onToggleSeen: noop,
        repositionKey: 0,
        replyTarget: null,
        onResolveThread: noop,
        onDeleteComment: noop,
        onEditComment: noop,
        onEditSuggestion: noop,
        onReply: noop,
        onReplyAndSeen: noop,
        onSuggestEdit: noop,
        onAskAgent: noop,
        onApplySuggestion: noop,
        onApplyAndResolveSuggestion: noop,
        onRejectSuggestionEdit: noop,
        applicableSuggestionIds: new Set<string>(),
        groupOf: new Map(),
        groupTalkOf: new Map(),
        groupNotesOf: new Map(),
        groupMembersOf: new Map(),
        onGroupEdit: noop,
        onGroupApplyAndResolve: noop,
        onLocate: noop,
        onAcceptSuggestion: noop,
        onRejectSuggestion: noop,
        onFocusThread: noop,
        composerOpen: true,
        composerKind: "suggestion",
        composerDraft: "clearer wording",
        composerAnchored: true,
        onComposerDraftChange: noop,
        onPostComment: noop,
        onPostCommentSeen: noop,
        onCancelComposer: noop,
      } as never),
    );

    expect(html).toContain('aria-label="Suggested replacement"');
    expect(html).toContain("Create suggestion");
    expect(html).not.toContain("suggest edit");
  });
});

describe("standalone addition rail cards", () => {
  test("keeps the full rich proposal in the document and renders a compact decision card", () => {
    const inner = "## Proposed section\n\n- First proposed item\n- *Formatted proposed item*";
    const html = renderSidebar([
      {
        kind: "suggestion",
        id: "addition-1",
        from: 0,
        to: inner.length + 6,
        standalone: true,
        suggestion: {
          id: "addition-1",
          type: "insert",
          from: 0,
          to: inner.length + 6,
          raw: `{++${inner}++}`,
          inner,
        },
        comments: [],
      } as SidebarCard,
    ]);

    expect(html).toContain("Proposed section");
    expect(html).toContain("Rendered in document");
    expect(html).toContain('aria-label="Accept suggestion"');
    expect(html).toContain('aria-label="Reject suggestion"');
    expect(html).not.toContain("First proposed item");
    expect(html).not.toContain("## Proposed section");
  });

  test("keeps an inline insertion's wording in its rail card", () => {
    const html = renderSidebar([
      {
        kind: "suggestion",
        id: "inline-1",
        from: 7,
        to: 24,
        standalone: false,
        suggestion: {
          id: "inline-1",
          type: "insert",
          from: 7,
          to: 24,
          raw: "{++new wording++}",
          inner: "new wording",
        },
        comments: [],
      } as SidebarCard,
    ]);

    expect(html).toContain("new wording");
    expect(html).not.toContain("Rendered in document");
  });

  test("shows the complete addition in the rail while raw source mode is active", () => {
    const inner = "## Proposed section\n\n- First proposed item";
    const html = renderSidebar([
      {
        kind: "suggestion",
        id: "addition-raw",
        from: 0,
        to: inner.length + 6,
        standalone: true,
        suggestion: {
          id: "addition-raw",
          type: "insert",
          from: 0,
          to: inner.length + 6,
          raw: `{++${inner}++}`,
          inner,
        },
        comments: [],
      } as SidebarCard,
    ], false);

    expect(html).toContain("## Proposed section");
    expect(html).toContain("First proposed item");
    expect(html).not.toContain("Rendered in document");
  });
});

describe("review-item edit affordances", () => {
  test("offers Edit for comments and editable native suggestions, but not deletions", () => {
    const commentHtml = renderSidebar([
      {
        kind: "comment",
        id: "comment-1",
        from: 0,
        to: 20,
        comments: [
          {
            id: "comment-1",
            type: "comment",
            from: 0,
            to: 20,
            raw: "{>>@claude: note<<}",
            author: "claude",
            body: "note",
          },
        ],
      },
    ]);
    const insertionHtml = renderSidebar([
      {
        kind: "suggestion",
        id: "insert-1",
        from: 0,
        to: 11,
        standalone: false,
        suggestion: {
          id: "insert-1",
          type: "insert",
          from: 0,
          to: 11,
          raw: "{++draft++}",
          inner: "draft",
        },
        comments: [],
      },
    ]);
    const deletionHtml = renderSidebar([
      {
        kind: "suggestion",
        id: "delete-1",
        from: 0,
        to: 15,
        standalone: false,
        suggestion: {
          id: "delete-1",
          type: "delete",
          from: 0,
          to: 15,
          raw: "{--remove me--}",
          inner: "remove me",
        },
        comments: [],
      },
    ]);

    expect(commentHtml).toContain('aria-label="Edit comment"');
    expect(commentHtml).toContain("focus-visible:opacity-100");
    expect(insertionHtml).toContain('aria-label="Edit suggestion"');
    expect(deletionHtml).not.toContain('aria-label="Edit suggestion"');
  });
});

describe("seen comment presentation", () => {
  test("recedes a seen thread without reducing the contrast of its contents", () => {
    const html = renderSidebar(
      [
        {
          kind: "comment",
          id: "comment-seen",
          from: 0,
          to: 20,
          comments: [
            {
              id: "comment-seen",
              type: "comment",
              from: 0,
              to: 20,
              raw: "{>>@claude: reviewed<<}",
              author: "claude",
              body: "reviewed",
            },
          ],
        },
      ],
      true,
      new Set(["comment-seen"]),
      true,
    );

    expect(html).not.toContain("opacity:0.45");
    expect(html).toContain("background-color:var(--bg)");
    expect(html).toContain("outline:1px solid var(--line)");
  });
});

function suggestionCard(authors: string[], type: "insert" | "delete" | "substitute" = "insert"): SidebarCard {
  const markup = { insert: "{++at dawn++}", delete: "{--at dawn--}", substitute: "{~~at dawn~>early~~}" }[type];
  const text = markup + authors.map((author) => `{>>@${author}: too vague?<<}`).join("");
  return groupCards(scanTokens(text), text)[0];
}

describe("a suggestion's seen control", () => {
  test("appears once the person has commented on it, whatever kind of change it is", () => {
    for (const type of ["insert", "delete", "substitute"] as const) {
      expect(renderSidebar([suggestionCard([], type)])).not.toContain('aria-label="Mark seen"');
      expect(renderSidebar([suggestionCard(["claude"], type)])).not.toContain('aria-label="Mark seen"');
      expect(renderSidebar([suggestionCard(["claude", "Sam"], type)])).toContain('aria-label="Mark seen"');
    }
  });

  test("a seen suggestion is hidden, or shown with Mark unseen and its Accept and Reject", () => {
    const card = suggestionCard(["Sam"]);

    expect(renderSidebar([card], true, new Set([card.id]))).toContain("No unseen comments.");
    const shown = renderSidebar([card], true, new Set([card.id]), true);
    expect(shown).toContain('aria-label="Mark unseen" aria-pressed="true"');
    expect(shown).toContain('aria-label="Accept suggestion"');
    expect(shown).toContain('aria-label="Reject suggestion"');
  });

  describe("its reply box", () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = globals.IS_REACT_ACT_ENVIRONMENT;
    let renderer: ReactTestRenderer | undefined;
    beforeAll(() => { globals.IS_REACT_ACT_ENVIRONMENT = true; });
    afterAll(() => { globals.IS_REACT_ACT_ENVIRONMENT = saved; });
    afterEach(() => { act(() => renderer?.unmount()); });

    test("replies and marks it seen by button and by Mod-Shift-Enter; plain Enter only replies", () => {
      const calls: [string, string][] = [];
      const card = suggestionCard([]);
      act(() => {
        renderer = create(sidebarElement([card], {
          onReply: (_: SidebarCard, text: string) => calls.push(["reply", text]),
          onReplyAndSeen: (_: SidebarCard, text: string) => calls.push(["reply and seen", text]),
        }));
      });
      const root = renderer!.root;
      const event = { stopPropagation() {}, preventDefault() {} };
      const key = (mod: boolean) => ({ ...event, key: "Enter", ctrlKey: mod, shiftKey: mod, metaKey: false });
      const write = (text: string) => {
        act(() => root.findAllByType("button").find((b) => b.props.children === "Reply")!.props.onClick(event));
        act(() => root.findByType("textarea").props.onChange({ target: { value: text } }));
      };

      write("one");
      act(() => root.findByProps({ title: "Reply and mark this suggestion seen" }).props.onClick(event));
      write("two");
      act(() => root.findByType("textarea").props.onKeyDown(key(true)));
      write("three");
      act(() => root.findByType("textarea").props.onKeyDown(key(false)));

      expect(calls).toEqual([["reply and seen", "one"], ["reply and seen", "two"], ["reply", "three"]]);
    });
  });
});

function commentCard(id: string, body: string, author = "claude"): SidebarCard {
  const raw = `{>>@${author}: ${body}<<}`;
  return {
    kind: "comment",
    id,
    from: 0,
    to: raw.length,
    comments: [{ id, type: "comment", from: 0, to: raw.length, raw, author, body }],
  };
}

describe("comment body links (#68)", () => {
  test("renders bare and Markdown URLs as new-tab links and lets long strings wrap", () => {
    const html = renderSidebar([
      commentCard("c1", "Source (https://x.com/k/status/1). See [the thread](https://example.com/t)."),
    ]);

    expect(html).toContain(
      '<a href="https://x.com/k/status/1" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).toContain('<a href="https://example.com/t" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain(">the thread</a>");
    expect(html).toContain("[overflow-wrap:anywhere]");
  });
});

describe("review groups with notes (#77) and the group panel (#67)", () => {
  const notes: GroupNoteMember[] = [1, 2, 3].map((n) => ({
    commentId: `note-${n}`,
    threadId: `note-${n}`,
    threadFrom: n * 100,
    threadTo: n * 100 + 40,
    anchorFrom: n * 100 + 3,
    anchorTo: n * 100 + 10,
    anchorText: `fact ${n}`,
    author: "claude",
    text: `Source ${n}.`,
  }));
  const edits: SuggestionGroupMember[] = [
    { commentId: "edit-1", from: 50, anchorFrom: 40, anchorTo: 43, anchorText: "teh", replacement: "the", isDelete: false },
  ];

  test("counts edits and notes in the chip label", () => {
    expect([
      groupCountLabel({ edits: 14, notes: 0 }),
      groupCountLabel({ edits: 0, notes: 1 }),
      groupCountLabel({ edits: 2, notes: 3 }),
    ]).toEqual(["14 edits", "1 note", "2 edits · 3 notes"]);
  });

  test("the panel lists edits and notes in document order with Apply all and Resolve all", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(GroupPanel, {
        group: { id: "facts", edits: 1, notes: 3 },
        members: edits,
        notes,
        open: true,
        onOpen: noop,
        onGroupEdit: noop,
        onGroupApplyAndResolve: noop,
        onGroupResolveNotes: noop,
        onLocate: noop,
      }),
    );
    const order = ["teh", "Source 1.", "Source 2.", "Source 3."].map((t) => html.indexOf(t));

    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(html).toContain("Apply all 1");
    expect(html).toContain("Resolve all 3 notes");
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("overflow-y-auto");
  });
});

describe("group panel beside its card, with ticked rows (#25)", () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const STUBBED = ["window", "IS_REACT_ACT_ENVIRONMENT", "IS_REACT_NATIVE_TEST_ENVIRONMENT"];
  const saved = new Map<string, unknown>();
  let renderer: ReactTestRenderer | undefined;

  beforeAll(() => {
    for (const key of STUBBED) saved.set(key, globals[key]);
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    globals.IS_REACT_NATIVE_TEST_ENVIRONMENT = true; // silences the renderer's web deprecation notice
  });

  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    delete globals.window;
  });

  const edits: SuggestionGroupMember[] = [1, 2, 3].map((n) => ({
    commentId: `edit-${n}`,
    from: n * 100,
    anchorFrom: n * 100 - 20,
    anchorTo: n * 100 - 10,
    anchorText: `old ${n}`,
    replacement: `new ${n}`,
    isDelete: false,
  }));
  const notes: GroupNoteMember[] = [1, 2].map((n) => ({
    commentId: `note-${n}`,
    threadId: `note-${n}`,
    threadFrom: 1000 + n * 100,
    threadTo: 1000 + n * 100 + 40,
    anchorFrom: 1000 + n * 100 + 3,
    anchorTo: 1000 + n * 100 + 10,
    anchorText: `fact ${n}`,
    author: "claude",
    text: `Source ${n}.`,
  }));
  type Call = [string, ...unknown[]];

  function surfaceProps(calls: Call[]) {
    return {
      group: { id: "g", edits: 3, notes: 2 },
      members: edits,
      notes,
      open: true,
      onOpen: (open: boolean) => calls.push(["open", open]),
      onGroupEdit: (id: string, mode: string, unticked?: ReadonlySet<string>) =>
        calls.push(["edit", id, mode, unticked && [...unticked]]),
      onGroupApplyAndResolve: (id: string, unticked?: ReadonlySet<string>) =>
        calls.push(["apply-resolve", id, unticked && [...unticked]]),
      onGroupResolveNotes: (id: string, unticked?: ReadonlySet<string>) =>
        calls.push(["resolve-notes", id, unticked && [...unticked]]),
      onLocate: () => calls.push(["locate"]),
    };
  }
  const event = { stopPropagation() {}, preventDefault() {} };
  const text = (node: ReactTestInstance): string =>
    node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
  const button = (label: string) => {
    const found = renderer!.root.findAll((n) => n.type === "button" && text(n) === label);
    expect(found).toHaveLength(1);
    return found[0];
  };
  const checkbox = (id: string) => renderer!.root.find((n) => n.type === "input" && n.props.value === id);

  test("places the panel under the group link, or above it when the window is short below", () => {
    const viewport = { width: 1280, height: 800 };

    expect([
      groupPanelPlacement({ top: 200, bottom: 220, right: 1250 }, viewport),
      groupPanelPlacement({ top: 700, bottom: 720, right: 1250 }, viewport),
      groupPanelPlacement({ top: 250, bottom: 270, right: 1250 }, { width: 1280, height: 500 }),
      groupPanelPlacement({ top: -300, bottom: -280, right: 1250 }, viewport),
      groupPanelPlacement({ top: 200, bottom: 220, right: 200 }, viewport),
      groupPanelPlacement({ top: 200, bottom: 220, right: 350 }, { width: 360, height: 800 }),
    ]).toEqual([
      { top: 226, right: 30, width: 400, maxHeight: 558 },
      { bottom: 106, right: 30, width: 400, maxHeight: 678 },
      { top: 16, right: 30, width: 400, maxHeight: 468 },
      { top: 16, right: 30, width: 400, maxHeight: 768 },
      { top: 226, right: 864, width: 400, maxHeight: 558 },
      { top: 226, right: 16, width: 328, maxHeight: 558 },
    ]);
  });

  test("the panel opens at its card's group link instead of the window corner", () => {
    globals.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
    const anchor = { current: { getBoundingClientRect: () => ({ top: 200, bottom: 220, right: 1250 }) } };

    act(() => {
      renderer = create(
        createElement(GroupPanel, {
          ...surfaceProps([]),
          anchor: anchor as never,
        }),
      );
    });
    const dialog = renderer!.root.findByProps({ role: "dialog" });

    expect(dialog.props.style).toEqual({ top: 226, right: 30, width: 400, maxHeight: 558 });
    expect(dialog.props.className).not.toContain("top-16");
  });

  test("every row has a checkbox, ticked unless unticked, and the buttons count the ticked rows", () => {
    act(() => {
      renderer = create(createElement(GroupPanel, surfaceProps([])));
    });
    act(() => checkbox("edit-2").props.onChange(event));
    act(() => checkbox("note-1").props.onChange(event));
    const boxes = renderer!.root.findAll((n) => n.type === "input").map((n) => [n.props.value, n.props.checked]);

    expect(boxes).toEqual([
      ["edit-1", true],
      ["edit-2", false],
      ["edit-3", true],
      ["note-1", false],
      ["note-2", true],
    ]);
    for (const label of ["Apply 2 of 3", "Apply & resolve 2", "Reject 2", "Resolve 1 of 2 notes"]) button(label);
  });

  test("with every edit unticked the edit buttons are disabled", () => {
    act(() => {
      renderer = create(createElement(GroupPanel, surfaceProps([])));
    });
    for (const id of ["edit-1", "edit-2", "edit-3"]) act(() => checkbox(id).props.onChange(event));

    expect(["Apply 0 of 3", "Apply & resolve 0", "Reject 0"].map((label) => button(label).props.disabled)).toEqual([
      true,
      true,
      true,
    ]);
  });

  test("unticking rows hands every button the unticked set", () => {
    const calls: Call[] = [];
    act(() => {
      renderer = create(createElement(GroupPanel, surfaceProps(calls)));
    });

    act(() => checkbox("edit-2").props.onChange(event));
    act(() => checkbox("note-1").props.onChange(event));
    act(() => button("Apply 2 of 3").props.onClick(event));
    act(() => button("Apply & resolve 2").props.onClick(event));
    act(() => button("Reject 2").props.onClick(event));
    act(() => button("Resolve 1 of 2 notes").props.onClick(event));

    expect(calls).toEqual([
      ["edit", "g", "accept", ["edit-2", "note-1"]],
      ["apply-resolve", "g", ["edit-2", "note-1"]],
      ["edit", "g", "reject", ["edit-2", "note-1"]],
      ["resolve-notes", "g", ["edit-2", "note-1"]],
    ]);
  });

  test("with every row ticked the buttons decide the whole group", () => {
    const calls: Call[] = [];
    act(() => {
      renderer = create(createElement(GroupPanel, surfaceProps(calls)));
    });

    act(() => button("Apply all 3").props.onClick(event));
    act(() => button("Resolve all 2 notes").props.onClick(event));

    expect(calls).toEqual([
      ["edit", "g", "accept", undefined],
      ["resolve-notes", "g", undefined],
    ]);
  });

  test("Untick all then ticking one row applies just that row", () => {
    const calls: Call[] = [];
    act(() => {
      renderer = create(createElement(GroupPanel, surfaceProps(calls)));
    });

    act(() => button("Untick all").props.onClick(event));
    act(() => checkbox("edit-3").props.onChange(event));
    act(() => button("Apply 1 of 3").props.onClick(event));

    expect(calls).toEqual([["edit", "g", "accept", ["edit-1", "edit-2", "note-1", "note-2"]]]);
  });

  test("an unticked note travels with Apply all, so an edit in its thread cannot remove it", () => {
    const calls: Call[] = [];
    act(() => {
      renderer = create(createElement(GroupPanel, surfaceProps(calls)));
    });

    act(() => checkbox("note-1").props.onChange(event));
    act(() => button("Apply all 3").props.onClick(event));

    expect(calls).toEqual([["edit", "g", "accept", ["note-1"]]]);
  });
});

describe("a group as one card, with a line beside each edit (#97)", () => {
  const edit = (from: string, to: string, more = "") => `{==${from}==}{>>@claude: SUGGEST[g:one-name]: ${to}<<}${more}`;
  const DOC = [
    edit("The plot", "The garden", "{>>@claude: NOTE[g:one-name]: Four names for one place.<<}"),
    edit("The patch", "The garden", "{>>@claude: This one twice.<<}"),
    edit("The bed.", ""),
    "{==mint==}{>>@claude: By the drain?<<}",
  ].join(" is small.\n\n");

  function Rail({ doc, extra }: { doc: string; extra: Record<string, unknown> }) {
    const derived = useDocDerived(doc);
    return sidebarElement(derived.cards, { ...derived, ...extra });
  }
  const rail = (doc: string, extra: Record<string, unknown> = {}) => {
    const html = renderToStaticMarkup(createElement(Rail, { doc, extra }));
    return html.split("data-review-card=").slice(1).map((card) => ({
      id: card.match(/^"([^"]*)"/)![1],
      text: card.replace(/^"[^>]*>/, "").replace(/<[^>]+>|<div $/g, " ").replace(/\s+/g, " ").trim(),
    }));
  };

  test("says the reason once, on the group's card, and gives each edit one line", () => {
    const cards = rail(DOC);

    expect(cards.map((card) => card.text)).toEqual([
      expect.stringMatching(/^C One name 3 edits ▾ Four names for one place\. Apply all 3 Reject all Reply$/),
      "One name The garden",
      "One name The garden 1 reply",
      "One name Cut: The bed.",
      expect.stringContaining("By the drain?"),
    ]);
    expect(cards[0].id).toBe("group:one-name");
  });

  test("the edit being read is a full card of its own, without what is said about the group", () => {
    const first = groupCards(scanTokens(DOC), DOC)[0];
    const [group, active] = rail(DOC, { activeId: first.id });

    expect(group.text).toContain("Four names for one place.");
    expect(active.text).toContain("Suggested edit");
    expect(active.text).not.toContain("Four names");
  });

  test("a group of notes keeps a card that resolves them together", () => {
    const notes = ["one", "two"].map((n) => `{==fact ${n}==}{>>@claude: NOTE[g:facts]: Source ${n}.<<}`).join(" and ");

    expect(rail(notes).map((card) => card.text)).toEqual([
      "Facts 2 notes ▾ Resolve all 2 notes Reply",
      "Facts Source one.",
      "Facts Source two.",
    ]);
  });

  test("is seen once all of it is, and hidden with its edits", () => {
    const cards = groupCards(scanTokens(DOC), DOC);
    const seenIds = new Set(cards.slice(0, 2).map((card) => card.id));

    expect(rail(DOC, { seenIds }).map((card) => card.id)).toEqual(["group:one-name", cards[2].id, cards[3].id]);
    seenIds.add(cards[2].id);
    expect(rail(DOC, { seenIds }).map((card) => card.id)).toEqual([cards[3].id]);
  });
});

describe("status pill arrows (#43)", () => {
  test("shows previous/next arrows around the open count when cards are in the rail", () => {
    const html = renderSidebar([commentCard("c1", "first"), commentCard("c2", "second")], true, new Set(), false, {
      unseenCount: 2,
    });

    expect(html).toContain('aria-label="Previous card (↑)"');
    expect(html).toContain("2 open");
    expect(html).toContain('aria-label="Next card (↓)"');
  });

  test("an empty rail shows the caught-up pill without arrows", () => {
    const html = renderSidebar([]);

    expect(html).toContain("all caught up");
    expect(html).not.toContain("Next card");
  });
});

describe("Ask agent (#76)", () => {
  test("offers Ask agent next to Suggest edit on a comment thread, and says it waits for Send", () => {
    const html = renderSidebar([commentCard("c1", "wordy")], true, new Set(), false, {
      anchoredCardIds: new Set(["c1"]),
      agentAvailable: true,
    });

    expect(html).toContain("Suggest edit");
    expect(html).toMatch(/<button type="button" title="Adds a reply reading “please suggest an edit” to this thread and marks it seen; it goes to the agent when you press Send, which answers with a SUGGEST"[^>]*>Ask agent to edit<\/button>/);
  });

  test("with Notify agent on each comment on, the tooltip says the agent is woken", () => {
    const html = renderSidebar([commentCard("c1", "wordy")], true, new Set(), false, {
      anchoredCardIds: new Set(["c1"]),
      agentAvailable: true,
      notifyEachComment: true,
    });

    expect(html).toMatch(/<button type="button" title="Adds a reply reading “please suggest an edit” to this thread and marks it seen; the listening agent is woken and answers with a SUGGEST"[^>]*>Ask agent to edit<\/button>/);
  });

  test("with no agent listening, Ask agent to edit is disabled and says how to start one (#31)", () => {
    const html = renderSidebar([commentCard("c1", "wordy")], true, new Set(), false, {
      anchoredCardIds: new Set(["c1"]),
      agentAvailable: false,
    });

    expect(html).toMatch(/<button type="button" disabled="" title="No agent is listening: start one with acm edit &lt;file.md&gt; --notify. To leave a request for later, reply: please suggest an edit"[^>]*>Ask agent to edit<\/button>/);
  });

  test("a point comment with no highlighted span does not offer Ask agent", () => {
    const html = renderSidebar([commentCard("c1", "wordy")], true, new Set(), false, {
      anchoredCardIds: new Set(),
    });

    expect(html).not.toContain("Ask agent");
  });

  test("shows the pending request instead of the button once asked", () => {
    const raw = "{>>@claude: wordy<<}{>>@You: please suggest an edit<<}";
    const html = renderSidebar([
      {
        kind: "comment",
        id: "c1",
        from: 0,
        to: raw.length,
        comments: [
          { id: "c1", type: "comment", from: 0, to: 20, raw: "", author: "claude", body: "wordy" },
          { id: "c2", type: "comment", from: 20, to: raw.length, raw: "", author: "You", body: "please suggest an edit" },
        ],
      },
    ], true, new Set(), false, { anchoredCardIds: new Set(["c1"]) });

    expect(html).toContain("Edit requested");
    expect(html).not.toContain(">Ask agent to edit</button>");
  });
});

describe("long threads at rest (#79)", () => {
  function thread(bodies: string[]): SidebarCard {
    const comments = bodies.map((body, index) => {
      const raw = `{>>@claude: ${body}<<}`;
      return { id: `t${index}`, type: "comment" as const, from: index, to: index + raw.length, raw, author: "claude", body };
    });
    return { kind: "comment", id: "t0", from: 0, to: 10, comments };
  }

  test("a thread of more than three comments shows its first and last and counts the rest", () => {
    const html = renderSidebar([thread(["first", "second", "third", "fourth", "last"])]);

    expect(["first", "second", "third", "fourth", "last"].filter((body) => html.includes(`>${body}<`))).toEqual([
      "first",
      "last",
    ]);
    expect(html).toContain("3 more replies");
  });

  test("a thread of three comments shows them all", () => {
    const html = renderSidebar([thread(["first", "second", "last"])]);

    expect(html).not.toContain("more repl");
    expect(html).toContain(">second<");
  });
});

describe("suggested edits shown word by word (#32)", () => {
  const marked = (html: string, tag: "del" | "ins") =>
    [...html.matchAll(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "g"))].map((m) => m[1]);
  const suggestCard = (body: string): SidebarCard => ({
    kind: "comment",
    id: "s-1",
    from: 0,
    to: 40,
    comments: [{ id: "s-1", type: "comment", from: 0, to: 40, raw: `{>>@claude: ${body}<<}`, author: "claude", body }],
  });

  test("a group panel row marks only the changed words, under a Replace summary", () => {
    const html = renderToStaticMarkup(
      createElement(GroupPanel, {
        group: { id: "g", edits: 2, notes: 0 },
        members: [
          { commentId: "e-1", from: 100, anchorFrom: 80, anchorTo: 92, anchorText: "it was great", replacement: "it is great", isDelete: false },
          { commentId: "e-2", from: 200, anchorFrom: 180, anchorTo: 190, anchorText: "cut this", replacement: "", isDelete: true },
        ],
        notes: [],
        mode: "panel",
        onMode: () => {},
        onGroupEdit: () => {},
        onGroupApplyAndResolve: () => {},
        onGroupResolveNotes: () => {},
        onLocate: () => {},
        unticked: new Set<string>(),
        onToggle: () => {},
        onToggleAll: () => {},
      } as never),
    );

    expect(marked(html, "del")).toEqual(["was ", "cut this"]);
    expect(marked(html, "ins")).toEqual(["is "]);
    expect(html).toContain("Replace: <q>it was great</q> with <q>it is great</q>");
    expect(html).toContain("Delete: <q>cut this</q>");
  });

  test("a suggestion card compares its anchored text with the proposal", () => {
    const html = renderSidebar([suggestCard("SUGGEST: it is great")], true, new Set(), false, {
      applicableSuggestionIds: new Set(["s-1"]),
      suggestionAnchorTextById: new Map([["s-1", "it was great"]]),
    });

    expect(marked(html, "del")).toEqual(["was "]);
    expect(marked(html, "ins")).toEqual(["is "]);
    expect(html).toContain("Replace: <q>it was great</q> with <q>it is great</q>");
  });

  test("a suggestion with no anchored text still shows just the proposal", () => {
    const html = renderSidebar([suggestCard("SUGGEST: it is great")]);

    expect(marked(html, "del")).toEqual([]);
    expect(html).toContain(">it is great</p>");
  });
});

describe("visual-line connector alignment and vertical clipping", () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const STUBBED = ["window", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT", "IS_REACT_NATIVE_TEST_ENVIRONMENT"];
  const saved = new Map<string, unknown>();
  let renderer: ReactTestRenderer | undefined;

  beforeAll(() => {
    for (const key of STUBBED) saved.set(key, globals[key]);
    globals.IS_REACT_ACT_ENVIRONMENT = true;
    globals.IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  });

  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    delete globals.window;
    delete globals.ResizeObserver;
  });

  test("anchors an active wrapped-line highlight to its visual line rather than the paragraph top", () => {
    globals.window = { addEventListener() {}, removeEventListener() {} };
    globals.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };

    const card: SidebarCard = {
      kind: "comment",
      id: "c1",
      from: 210,
      to: 240,
      comments: [
        { id: "c1", type: "comment", from: 210, to: 240, raw: "{>>@alice: note<<}", author: "alice", body: "note" },
      ],
    };

    // Sidebar container sits at x=1538, y=59; contentDOM sits at x=808..1528, y=83 (10px left of container).
    // Logical paragraph starts at lineBlockAt.top = 260 (screen y = 343),
    // while the highlighted phrase sits on visual line 4 at screen y = 424..442 (midpoint = 433 => column y = 374).
    const fakeView = {
      state: {
        doc: { length: 500 },
        selection: { main: { from: 0, to: 0 } },
        field: () => undefined,
      },
      dom: { querySelector: () => null },
      scrollDOM: {
        scrollTop: 0,
        addEventListener() {},
        removeEventListener() {},
      },
      contentDOM: {
        getBoundingClientRect: () => ({ left: 808, right: 1528, top: 83, bottom: 922, width: 720, height: 839 }),
      },
      documentPadding: { top: 0, bottom: 0 },
      lineBlockAt: (pos: number) =>
        pos === 500 ? { top: 800, bottom: 839, height: 39 } : { top: 260, bottom: 400, height: 140 },
      coordsAtPos: (pos: number) =>
        pos === 190 ? { left: 848, right: 980, top: 424, bottom: 442 } : null,
      domAtPos: () => ({ node: {}, offset: 0 }),
      requestMeasure: ({ read, write }: { read: (v: unknown) => unknown; write: (d: unknown) => void }) => {
        write(read(fakeView));
      },
    };

    const noop = () => {};
    act(() => {
      renderer = create(
        createElement(CommentSidebar as never, {
          view: fakeView,
          cards: [card],
          richPreview: true,
          activeId: "c1",
          seenIds: new Set<string>(),
          showSeen: false,
          unseenCount: 1,
          onToggleSeen: noop,
          repositionKey: 0,
          replyTarget: null,
          onResolveThread: noop,
          onDeleteComment: noop,
          onEditComment: () => true,
          onEditSuggestion: () => true,
          onReply: noop,
          onReplyAndSeen: noop,
          onSuggestEdit: noop,
          onAskAgent: noop,
          onApplySuggestion: noop,
          onApplyAndResolveSuggestion: noop,
          onRejectSuggestionEdit: noop,
          applicableSuggestionIds: new Set<string>(),
          anchorRangeByCardId: new Map([["c1", { from: 190, to: 207 }]]),
          groupOf: new Map(),
          groupTalkOf: new Map(),
          groupNotesOf: new Map(),
          groupMembersOf: new Map(),
          onGroupResolveNotes: noop,
          onGroupEdit: noop,
          onGroupApplyAndResolve: noop,
          onLocate: noop,
          onAcceptSuggestion: noop,
          onRejectSuggestion: noop,
          onFocusThread: noop,
          composerOpen: false,
          composerKind: "comment",
          composerDraft: "",
          composerAnchored: false,
          onComposerDraftChange: noop,
          onPostComment: noop,
          onPostCommentSeen: noop,
          onCancelComposer: noop,
        } as never),
        {
          createNodeMock: (el) => {
            const props = el.props as { className?: string };
            if (el.type === "div" && props.className === "relative h-full w-full") {
              return {
                getBoundingClientRect: () => ({ left: 1538, right: 1858, top: 59, bottom: 950, width: 320, height: 891 }),
                addEventListener() {},
                removeEventListener() {},
              };
            }
            return {
              style: {},
              offsetHeight: 120,
              addEventListener() {},
              removeEventListener() {},
            };
          },
        },
      );
    });

    const svg = renderer!.root.find((n) => n.type === "svg" && n.props.style?.overflow === "visible");
    const circle = svg.findByType("circle");
    const path = svg.findByType("path");

    // Visual line 4 midpoint: (424 + 442) / 2 - 59 = 374 (NOT paragraph top 284 + 7 = 291)
    expect(circle.props.cy).toBe(374);
    expect(path.props.d).toContain("L 10 374");
    // Connector wrapper clips vertically (never spills onto header) while staying horizontally visible
    expect(svg.parent?.props.style).toEqual({ overflowX: "visible", overflowY: "clip" });
  });
});
