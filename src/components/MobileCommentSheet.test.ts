import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import MobileCommentSheet, {
  mobileReviewEntryLabel,
  seenToggleLabel,
} from "./MobileCommentSheet";
import { groupCards, scanTokens } from "../lib/criticmarkup";
import type { SidebarCard } from "../lib/types";

describe("mobile review state labels", () => {
  test("the seen toggle describes the action it will perform", () => {
    expect(seenToggleLabel(false)).toBe("Mark done");
    expect(seenToggleLabel(true)).toBe("Mark unseen");
  });

  test("the entry button still exposes seen comments allowed by the filter", () => {
    expect(mobileReviewEntryLabel(2, 1)).toBe("1 open");
    expect(mobileReviewEntryLabel(1, 0)).toBe("1 shown");
    expect(mobileReviewEntryLabel(0, 0)).toBeNull();
  });

  test("native suggestions do not expose the comment-thread Resolve action", () => {
    const active: SidebarCard = {
      kind: "suggestion",
      id: "insert-1",
      from: 0,
      to: 12,
      standalone: false,
      suggestion: {
        id: "insert-1",
        type: "insert",
        from: 0,
        to: 12,
        raw: "{++added++}",
        inner: "added",
      },
      comments: [],
    };
    const noop = () => {};
    const editNoop = () => true;

    const html = renderToStaticMarkup(
      createElement(MobileCommentSheet, {
        active,
        groups: [],
        onGroupEdit: noop,
        onGroupResolveNotes: noop,
        onReplyToGroup: noop,
        groupMember: () => null,
        isThere: () => true,
        documentPath: "/docs/draft.md",
        activeSeen: false,
        unseenCount: 0,
        resolvedCount: 0,
        onShowResolved: noop,
        author: "You",
        richPreview: true,
        nextOpen: null,
        onClose: noop,
        onGoTo: noop,
        onReply: noop,
        onReplyAndSeen: noop,
        onResolveThread: noop,
        onEditComment: editNoop,
        onEditSuggestion: editNoop,
        onSuggestEdit: noop,
        onToggleSeen: noop,
        onApplySuggestion: noop,
        onApplyAndResolveSuggestion: noop,
        onRejectSuggestionEdit: noop,
        onPutAwayDeletion: () => {},
        applicableSuggestionIds: new Set<string>(),
        onAcceptSuggestion: noop,
        onRejectSuggestion: noop,
      }),
    );

    expect(html).not.toContain(">Resolve</button>");
    expect(html).toContain("Accept");
    expect(html).toContain("Reject");
    expect(html).toContain("Edit suggestion");
  });

  test("rich standalone additions stay in the document instead of duplicating raw Markdown", () => {
    const inner = "## Proposed section\n\n- **First** proposed item";
    const active: SidebarCard = {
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
    };
    const noop = () => {};
    const editNoop = () => true;
    const html = renderToStaticMarkup(
      createElement(MobileCommentSheet, {
        active,
        groups: [],
        onGroupEdit: noop,
        onGroupResolveNotes: noop,
        onReplyToGroup: noop,
        groupMember: () => null,
        isThere: () => true,
        documentPath: "/docs/draft.md",
        activeSeen: false,
        unseenCount: 1,
        resolvedCount: 0,
        onShowResolved: noop,
        author: "You",
        richPreview: true,
        nextOpen: null,
        onClose: noop,
        onGoTo: noop,
        onReply: noop,
        onReplyAndSeen: noop,
        onResolveThread: noop,
        onEditComment: editNoop,
        onEditSuggestion: editNoop,
        onSuggestEdit: noop,
        onToggleSeen: noop,
        onApplySuggestion: noop,
        onApplyAndResolveSuggestion: noop,
        onRejectSuggestionEdit: noop,
        onPutAwayDeletion: () => {},
        applicableSuggestionIds: new Set<string>(),
        onAcceptSuggestion: noop,
        onRejectSuggestion: noop,
      }),
    );

    expect(html).toContain("Proposed section");
    expect(html).toContain("Rendered in document");
    expect(html).toContain("disabled:bg-transparent");
    expect(html).not.toContain("**First** proposed item");
  });

  test("raw mode keeps standalone addition source inspectable in the sheet", () => {
    const inner = "## Proposed section\n\n- **First** proposed item";
    const active: SidebarCard = {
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
    };
    const noop = () => {};
    const editNoop = () => true;
    const html = renderToStaticMarkup(
      createElement(MobileCommentSheet, {
        active,
        groups: [],
        onGroupEdit: noop,
        onGroupResolveNotes: noop,
        onReplyToGroup: noop,
        groupMember: () => null,
        isThere: () => true,
        documentPath: "/docs/draft.md",
        activeSeen: false,
        unseenCount: 1,
        resolvedCount: 0,
        onShowResolved: noop,
        author: "You",
        richPreview: false,
        nextOpen: null,
        onClose: noop,
        onGoTo: noop,
        onReply: noop,
        onReplyAndSeen: noop,
        onResolveThread: noop,
        onEditComment: editNoop,
        onEditSuggestion: editNoop,
        onSuggestEdit: noop,
        onToggleSeen: noop,
        onApplySuggestion: noop,
        onApplyAndResolveSuggestion: noop,
        onRejectSuggestionEdit: noop,
        onPutAwayDeletion: () => {},
        applicableSuggestionIds: new Set<string>(),
        onAcceptSuggestion: noop,
        onRejectSuggestion: noop,
      }),
    );

    expect(html).toContain("**First** proposed item");
    expect(html).not.toContain("Rendered in document");
  });

  test("a suggestion offers Mark done once the person has commented on it, and Mark unseen after", () => {
    const sheet = (text: string, activeSeen = false) => {
      const noop = () => {};
      return renderToStaticMarkup(
        createElement(MobileCommentSheet, {
          active: groupCards(scanTokens(text), text)[0],
          groups: [],
          onGroupEdit: noop,
          onGroupResolveNotes: noop,
          onReplyToGroup: noop,
          groupMember: () => null,
          isThere: () => true,
          documentPath: "/docs/draft.md",
          activeSeen,
          unseenCount: 0,
          resolvedCount: 0,
          onShowResolved: noop,
          author: "Sam",
          richPreview: true,
          nextOpen: null,
          onClose: noop,
          onGoTo: noop,
          onReply: noop,
          onReplyAndSeen: noop,
          onResolveThread: noop,
          onEditComment: () => true,
          onEditSuggestion: () => true,
          onSuggestEdit: noop,
          onToggleSeen: noop,
          onApplySuggestion: noop,
          onApplyAndResolveSuggestion: noop,
          onRejectSuggestionEdit: noop,
          onPutAwayDeletion: () => {},
          applicableSuggestionIds: new Set<string>(),
          onAcceptSuggestion: noop,
          onRejectSuggestion: noop,
        }),
      );
    };

    expect(sheet("{++at dawn++}{>>@claude: earlier?<<}")).not.toContain("Mark done");
    const replied = "{++at dawn++}{>>@claude: earlier?<<}{>>@Sam: yes<<}";
    expect(sheet(replied)).toContain("Mark done");
    expect(sheet(replied, true)).toContain("Mark unseen");
    expect(sheet(replied, true)).toContain("Accept");
  });
});
